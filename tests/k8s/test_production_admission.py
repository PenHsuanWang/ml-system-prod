"""Server-side Native Serving admission; opt in with a disposable API server."""

import copy
import json
import os
import subprocess
import time
from types import SimpleNamespace
from urllib.parse import urlencode
from uuid import uuid4

import pytest
from yaml import safe_dump_all

from scripts.k8s_serving_admission import serving_admission
from src.infrastructure.deployment.kubernetes_serving import KubernetesServingExecutor
from tests.ml import test_serving_runtime

serving_deployment = test_serving_runtime.deployment


@pytest.fixture
def admission_server():
    config = os.environ.get("ML_TEST_ADMISSION_KUBECONFIG")
    context = os.environ.get("ML_TEST_ADMISSION_CONTEXT")
    if not config or not context:
        pytest.skip("requires an explicitly enrolled disposable admission test API server")
    endpoint = "admission-fixture-" + uuid4().hex[:12]
    unrelated = endpoint + "-other"
    username = f"system:serviceaccount:{endpoint}:ml-control"

    def request(*args, data=None, controller=False, namespace=endpoint):
        command = ["kubectl", "--kubeconfig", config, "--context", context, "-n", namespace]
        if controller:
            command.append("--as=" + username)
        return subprocess.run(
            command + list(args), input=data, capture_output=True, text=True, timeout=30
        )

    for ns in (endpoint, unrelated):
        result = request("create", "namespace", ns, namespace=ns)
        assert result.returncode == 0, result.stderr
        role = {
            "apiVersion": "rbac.authorization.k8s.io/v1",
            "kind": "Role",
            "metadata": {"name": "test-serving-controller", "namespace": ns},
            "rules": [
                {
                    "apiGroups": ["apps"],
                    "resources": ["deployments"],
                    "verbs": ["create", "get", "delete"],
                },
                {
                    "apiGroups": [""],
                    "resources": ["services", "configmaps"],
                    "verbs": ["create", "get", "delete", "update", "patch"],
                },
                {"apiGroups": [""], "resources": ["pods"], "verbs": ["list"]},
            ],
        }
        binding = {
            "apiVersion": "rbac.authorization.k8s.io/v1",
            "kind": "RoleBinding",
            "metadata": {"name": "test-serving-controller", "namespace": ns},
            "roleRef": {
                "apiGroup": "rbac.authorization.k8s.io",
                "kind": "Role",
                "name": "test-serving-controller",
            },
            # Test admission outside the approved namespace with separate fixture RBAC.
            "subjects": [{"kind": "User", "name": username}],
        }
        result = request("create", "-f", "-", data=safe_dump_all([role, binding]), namespace=ns)
        assert result.returncode == 0, result.stderr
    image = "registry.example.test/ml/runtime@sha256:" + "b" * 64
    enrollment = list(
        serving_admission(endpoint, ["registry.example.test/ml/runtime@sha256:" + "a" * 64, image])
    )
    result = request("create", "-f", "-", data=safe_dump_all(enrollment))
    assert result.returncode == 0, result.stderr
    return request, endpoint, unrelated, enrollment


def _verify_installed_policy(request, enrollment):
    deadline = time.monotonic() + 15
    for item in enrollment:
        while True:
            result = request("get", item["kind"], item["metadata"]["name"], "-o", "json")
            assert result.returncode == 0, result.stderr
            installed = json.loads(result.stdout)
            if item["kind"] == "ValidatingAdmissionPolicyBinding":
                assert installed["spec"]["validationActions"] == ["Deny"]
                assert installed["spec"]["policyName"] == item["spec"]["policyName"]
                break
            diagnostics = installed.get("status", {}).get("typeChecking")
            if diagnostics is not None:
                assert not diagnostics.get("expressionWarnings"), diagnostics
                break
            assert time.monotonic() < deadline, installed.get("status")
            time.sleep(0.25)


def test_real_apiserver_enforces_native_serving_envelope(admission_server, serving_deployment):
    request, namespace, unrelated, enrollment = admission_server
    resources = {}
    deleted = set()

    def api_request(method, path, *, body=None, params=None):
        resource = path.rsplit("/", 1)[-1]
        if params:
            path += "?" + urlencode(params)
        verb = {"GET": "get", "POST": "create", "DELETE": "delete"}[method]
        options = ("-f", "-") if body is not None else ()
        data = json.dumps(body) if body is not None else None
        result = request(verb, "--raw", path, *options, data=data, controller=True)
        if method == "GET" and "Error from server (NotFound)" in result.stderr:
            return None
        assert result.returncode == 0, result.stderr
        if method == "POST":
            resources[resource] = copy.deepcopy(body)
        if method == "DELETE":
            deleted.add(path.split("/")[-2])
        return json.loads(result.stdout)

    executor = KubernetesServingExecutor(
        SimpleNamespace(request=api_request), namespace, "registry.example.test/ml/runtime"
    )

    def create(resource, **kwargs):
        return request(
            "create",
            "--dry-run=server",
            "-f",
            "-",
            data=json.dumps(resource),
            controller=True,
            **kwargs,
        )

    # Policy publication, RBAC, and admission caches converge independently.
    broad = {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "unrelated"}}
    deadline = time.monotonic() + 15
    while True:
        result = create(broad)
        if result.returncode and "generated Serving identity" in result.stderr:
            break
        assert time.monotonic() < deadline, result.stderr
        time.sleep(0.25)

    executor.prepare(serving_deployment)
    assert set(resources) == {"deployments", "configmaps", "services"}
    submitted = resources.copy()
    resources.clear()
    executor.prepare(serving_deployment)
    assert not resources  # Existing server-defaulted objects match the immutable request.
    resources.update(submitted)
    _verify_installed_policy(request, enrollment)

    def rejected(result, message="approved Native Serving envelope"):
        assert result.returncode != 0
        assert message in result.stderr, result.stderr

    changed = copy.deepcopy(resources["configmaps"])
    changed["metadata"]["namespace"] = unrelated
    rejected(create(changed, namespace=unrelated), "generated Serving identity")
    deployment = resources["deployments"]
    native = api_request("GET", executor.path("deployments", deployment["metadata"]["name"]))
    for kind in ("configmaps", "services"):
        resource = resources[kind]
        [owner] = resource["metadata"]["ownerReferences"]
        assert owner["uid"] == native["metadata"]["uid"]

        for overrides in (
            {"apiVersion": "v1"},
            {"kind": "ReplicaSet"},
            {"name": "ml-management"},
            {"uid": "not-a-kubernetes-uid"},
            {"uid": "00000000-0000-0000-0000-000000000000"},
            {"controller": False},
            {"blockOwnerDeletion": True},
        ):
            changed = copy.deepcopy(resource)
            changed["metadata"]["ownerReferences"][0].update(overrides)
            rejected(create(changed), "Unexpected generated Serving metadata")

        for field in ("controller", "blockOwnerDeletion", "uid"):
            changed = copy.deepcopy(resource)
            del changed["metadata"]["ownerReferences"][0][field]
            expected = "Unexpected generated Serving metadata"
            if field == "uid":
                # Kubernetes may reject the missing required field before admission.
                result = create(changed)
                assert result.returncode != 0, result.stdout
                assert expected in result.stderr or (
                    "metadata.ownerReferences.uid:" in result.stderr
                    and ("must not be empty" in result.stderr or "Required value" in result.stderr)
                ), result.stderr
            else:
                rejected(create(changed), expected)

        changed = copy.deepcopy(resource)
        del changed["metadata"]["ownerReferences"]
        rejected(create(changed), "Unexpected generated Serving metadata")

        changed = copy.deepcopy(resource)
        changed["metadata"]["ownerReferences"].append(
            {**owner, "name": "ml-management", "uid": str(uuid4()), "controller": False}
        )
        rejected(create(changed), "Unexpected generated Serving metadata")

    changed = copy.deepcopy(deployment)
    changed["metadata"]["ownerReferences"] = [owner]
    rejected(create(changed), "Unexpected generated Serving metadata")

    for corruption in (
        {"serviceAccountName": "default"},
        {"hostNetwork": True},
        {"hostPID": True},
        {"hostIPC": True},
        {"automountServiceAccountToken": True},
    ):
        changed = copy.deepcopy(deployment)
        changed["spec"]["template"]["spec"].update(corruption)
        rejected(create(changed))

    for mutation in (
        "extra-container",
        "secret-source",
        "command",
        "privileged",
        "hostpath",
        "token",
        "image",
        "mutable-image",
        "resource-budget",
    ):
        changed = copy.deepcopy(deployment)
        pod = changed["spec"]["template"]["spec"]
        container = pod["containers"][0]
        if mutation == "extra-container":
            pod["containers"].append({**container, "name": "extra", "ports": []})
        elif mutation == "secret-source":
            container["envFrom"] = [{"secretRef": {"name": "other-role"}}]
        elif mutation == "command":
            container["command"] = ["python", "-c", "print(1)"]
        elif mutation == "privileged":
            container["securityContext"]["privileged"] = True
            container["securityContext"]["allowPrivilegeEscalation"] = True
        elif mutation == "hostpath":
            pod["volumes"][0] = {"name": "runtime", "hostPath": {"path": "/tmp"}}
        elif mutation == "token":
            pod["volumes"][0] = {
                "name": "runtime",
                "projected": {"sources": [{"serviceAccountToken": {"path": "token"}}]},
            }
        elif mutation in {"image", "mutable-image"}:
            for item in pod["containers"] + pod["initContainers"]:
                item["image"] = (
                    "different.example.test/ml/runtime@sha256:" + "b" * 64
                    if mutation == "image"
                    else "registry.example.test/ml/runtime:mutable"
                )
        elif mutation == "resource-budget":
            container["resources"]["requests"]["cpu"] = "25m"
        result = create(changed)
        if mutation == "privileged" and "disallowed by cluster policy" in result.stderr:
            assert result.returncode != 0  # Some API servers independently disable privileged Pods.
        else:
            rejected(result)

    static = copy.deepcopy(deployment)
    static["metadata"] = {"name": "ml-management", "namespace": namespace}
    result = request("create", "-f", "-", data=json.dumps(static))
    assert result.returncode == 0, result.stderr
    rejected(
        request(
            "delete",
            "deployment",
            "ml-management",
            "--dry-run=server",
            "--wait=false",
            controller=True,
        ),
        "generated Serving identity",
    )

    service = copy.deepcopy(resources["services"])
    service["spec"]["type"] = "NodePort"
    rejected(create(service))
    changed = copy.deepcopy(resources["configmaps"])
    changed["immutable"] = False
    rejected(create(changed))

    # Actual requests against stored objects exercise oldObject.
    result = request("create", "-f", "-", data=json.dumps(broad))
    assert result.returncode == 0, result.stderr
    name = resources["configmaps"]["metadata"]["name"]
    rejected(
        request(
            "delete", "configmap", "unrelated", "--dry-run=server", "--wait=false", controller=True
        ),
        "generated Serving identity",
    )
    rejected(
        request(
            "annotate", "configmap", name, "fixture=extra", "--dry-run=server", controller=True
        ),
        "Serving resources are immutable",
    )
    for kind in ("configmap", "service"):
        result = request("delete", kind, name, "--dry-run=server", "--wait=false", controller=True)
        assert result.returncode == 0, result.stderr

    # Let normal Foreground garbage collection finish the adapter's UID-fenced cleanup.
    deadline = time.monotonic() + 15
    while not executor.retire(serving_deployment):
        assert time.monotonic() < deadline, "Kubernetes Serving cleanup did not complete"
        time.sleep(0.25)
    assert "deployments" in deleted
