"""Exercise the real prepared plan with controlled read-only API responses."""

import copy
import json
from argparse import Namespace
from datetime import UTC, datetime
from uuid import UUID

import pytest
import yaml

from scripts import k8s_production as production
from scripts import verify_k8s_production_acceptance as acceptance
from tests.k8s.test_production_foundation import site_inputs as site_inputs


def uid(number):
    return str(UUID(int=number))


def metadata(name, namespace, number, owner=None):
    value = {"name": name, "namespace": namespace, "uid": uid(number)}
    if owner:
        value["ownerReferences"] = [
            {
                "kind": owner["kind"],
                "name": owner["metadata"]["name"],
                "uid": owner["metadata"]["uid"],
                "controller": True,
            }
        ]
    return value


def container_status(spec, key, completed):
    return [
        {
            "name": item["name"],
            "imageID": "containerd://" + item["image"],
            "ready": not completed,
            "state": {"terminated": {"exitCode": 0}} if completed else {"running": {}},
        }
        for item in spec[key]
    ]


@pytest.fixture
def release(site_inputs):
    site, inputs, plan, write = site_inputs
    site["ha"] = {"management": 2, "gateway": 2}
    write("site.json", json.dumps(site))
    preflight = production.prepare(inputs, plan)
    scope = {
        "context": site["context"],
        "namespace": site["namespace"],
        "cluster_uid": uid(1),
        "namespace_uid": uid(2),
        "claim_uid": uid(3),
        "approval": "fixture-approval",
        "dependency_scope": "fixture-infrastructure",
        "operations": ["observe"],
        "output": "input/evidence",
        "level": "PRODUCTION_SHAPED",
        "release_revision": site["revision"],
        "runtime_digest": site["image"].split("@")[1],
        "tools_digest": "sha256:" + "b" * 64,
        "site_digest": acceptance.digest((inputs / "site.json").read_bytes()),
        "plan_digest": acceptance.plan_digest(acceptance.plan_files(plan)),
    }
    write("qualification.json", json.dumps(scope))
    args = Namespace(
        input=inputs,
        plan=plan,
        context=site["context"],
        output=inputs / "evidence",
        job_uid=uid(4),
        observed_schema=preflight["migration"]["expected_schema"],
    )
    return args, site, scope, write


@pytest.fixture
def live(release, monkeypatch):
    args, site, scope, _ = release
    namespace = site["namespace"]
    storage = site["storage"]
    bound = {
        "capacity": {"storage": storage["capacity"]},
        "accessModes": ["ReadWriteMany"],
        "phase": "Bound",
    }
    objects = {
        ("namespace", "kube-system"): {
            "metadata": {"name": "kube-system", "uid": uid(1)},
            "status": {"phase": "Active"},
        },
        ("namespace", namespace): {
            "metadata": {
                "name": namespace,
                "uid": uid(2),
                "labels": {acceptance.DISPOSABLE: "disposable"},
            },
            "status": {"phase": "Active"},
        },
        ("pvc", "ml-runtime"): {
            "metadata": {"uid": uid(3)},
            "status": bound,
            "spec": {
                "storageClassName": storage["class"],
                "accessModes": bound["accessModes"],
                "resources": {"requests": bound["capacity"]},
                "volumeName": "test-volume",
            },
        },
        ("storageclass", storage["class"]): {
            "provisioner": storage["driver"],
            "volumeBindingMode": storage["binding"],
            "reclaimPolicy": "Retain",
        },
        ("pv", "test-volume"): {
            "metadata": {},
            "status": {"phase": "Bound"},
            "spec": {
                "storageClassName": storage["class"],
                "persistentVolumeReclaimPolicy": "Retain",
                "claimRef": {"name": "ml-runtime", "namespace": namespace, "uid": uid(3)},
                "accessModes": bound["accessModes"],
                "csi": {"driver": storage["driver"]},
            },
        },
    }
    job = yaml.safe_load((args.plan / "migration.yaml").read_bytes())
    job["metadata"]["uid"] = args.job_uid
    job["status"] = {"conditions": [{"type": "Complete", "status": "True"}], "succeeded": 1}
    objects["job", job["metadata"]["name"]] = job
    template = job["spec"]["template"]
    pod = {
        "metadata": metadata("migration", namespace, 5, job),
        "spec": template["spec"],
        "status": {"phase": "Succeeded"},
    }
    pod["metadata"]["annotations"] = template["metadata"]["annotations"]
    pod["status"]["containerStatuses"] = container_status(pod["spec"], "containers", True)
    pod["status"]["initContainerStatuses"] = container_status(pod["spec"], "initContainers", True)
    objects["pods", "-l", f"batch.kubernetes.io/controller-uid={args.job_uid}"] = {"items": [pod]}
    for stage in ("common", "admission"):
        for doc in yaml.safe_load_all((args.plan / f"{stage}.yaml").read_bytes()):
            if doc["kind"] != "Secret":
                objects[doc["kind"], doc["metadata"]["name"]] = doc
    objects["configmap", "ml-runtime"] = objects["ConfigMap", "ml-runtime"]
    for index, deployment in enumerate(
        yaml.safe_load_all((args.plan / "workloads.yaml").read_bytes()), start=1
    ):
        name = deployment["metadata"]["name"]
        deployment["metadata"].update(generation=1, uid=uid(index * 10))
        count = deployment["spec"]["replicas"]
        deployment["status"] = dict.fromkeys(
            ("replicas", "updatedReplicas", "readyReplicas", "availableReplicas"), count
        )
        deployment["status"]["observedGeneration"] = 1
        objects["deployment", name] = deployment
        rs = {
            "kind": "ReplicaSet",
            "metadata": metadata(name + "-rs", namespace, index * 10 + 1, deployment),
        }
        pods = []
        for replica in range(count):
            spec = copy.deepcopy(deployment["spec"]["template"]["spec"])
            spec["nodeName"] = f"private-node-{replica}"
            pods.append(
                {
                    "metadata": metadata(
                        f"{name}-{replica}", namespace, index * 10 + replica + 2, rs
                    ),
                    "spec": spec,
                    "status": {
                        "phase": "Running",
                        "conditions": [{"type": "Ready", "status": "True"}],
                        "containerStatuses": container_status(spec, "containers", False),
                        "initContainerStatuses": container_status(spec, "initContainers", True),
                    },
                }
            )
        selector = f"{production.APP_NAME}={name}"
        objects["replicasets", "-l", selector] = {"items": [rs]}
        objects["pods", "-l", selector] = {"items": pods}
        if name in {"ml-management", "ml-gateway"}:
            service = objects["Service", name]
            service["metadata"]["uid"] = uid(index * 10 + 6)
            objects["service", name] = service
            endpoints = [
                {"targetRef": {"kind": "Pod", **item["metadata"]}, "conditions": {"ready": True}}
                for item in pods
            ]
            objects["endpointslices", "-l", f"kubernetes.io/service-name={name}"] = {
                "items": [
                    {
                        "metadata": metadata("slice", namespace, index * 10 + 7, service),
                        "ports": [{"port": service["spec"]["ports"][0]["port"]}],
                        "endpoints": endpoints,
                    }
                ]
            }
    calls = []

    def kubectl(*argv):
        assert argv[-2:] == ("-o", "json")
        assert argv[0].startswith("--context")
        position = argv.index("get")
        assert args.context in argv[:position] or f"--context={args.context}" in argv[:position]
        key = argv[position + 1 : -2]
        calls.append(key)
        assert key[0].lower() != "secret"
        return json.dumps(objects[key])

    monkeypatch.setattr(production, "kubectl", kubectl)
    return objects, calls


def test_real_render_observation_has_only_safe_read_requests_and_evidence(release, live):
    args, _, _, _ = release
    acceptance.observe(args)
    observed = acceptance.private_json(args.output / "observation.json")
    assert observed["storage"] == "BOUND_CSI_CONTRACT_MATCHED"
    assert observed["migration"]["job_uid"] == args.job_uid
    assert len(observed["workloads"]["ml-control"]["pods"]) == 1
    assert len(observed["services"]["ml-gateway"]["ready_pod_uids"]) == 2
    assert len({p["node_digest"] for p in observed["workloads"]["ml-gateway"]["pods"]}) == 2
    serialized = json.dumps(observed)
    for private in ("registry.example.test", "private-node", "sql.example", "fixture-approval"):
        assert private not in serialized
    assert (args.output.stat().st_mode & 0o777) == 0o700
    with pytest.raises(FileExistsError):
        acceptance.observe(args)


@pytest.mark.parametrize(
    "field,value",
    [
        ("context", "wrong-context"),
        ("release_revision", "c" * 40),
        ("operations", ["apply"]),
        ("plan_digest", "invalid"),
        ("site_digest", "invalid"),
        ("output", "somewhere/else"),
    ],
)
def test_enrollment_rejects_wrong_scope_before_api_calls(release, live, field, value):
    args, _, scope, write = release
    _, calls = live
    scope[field] = value
    write("qualification.json", json.dumps(scope))
    with pytest.raises(production.PreflightError):
        acceptance.observe(args)
    assert not calls and not args.output.exists()


@pytest.mark.parametrize(
    "mismatch,phase",
    [
        ("cluster", "target_enrollment"),
        ("namespace", "target_enrollment"),
        ("claim", "target_enrollment"),
        ("migration", "migration"),
        ("policy", "policies_and_config"),
        ("ownership", "workload_readiness"),
        ("image", "workload_readiness"),
        ("endpoint", "service_routing"),
    ],
)
def test_nonzero_sanitized_failure_receipt(release, live, mismatch, phase):
    args, site, _, _ = release
    objects, calls = live
    if mismatch == "cluster":
        objects["namespace", "kube-system"]["metadata"]["uid"] = uid(999)
    elif mismatch == "namespace":
        objects["namespace", site["namespace"]]["metadata"]["labels"].clear()
    elif mismatch == "claim":
        objects["pvc", "ml-runtime"]["metadata"]["uid"] = uid(999)
    elif mismatch == "migration":
        args.observed_schema = "private-unexpected-schema"
    elif mismatch == "policy":
        objects["NetworkPolicy", "production-default-deny"]["spec"]["egress"] = [{}]
    elif mismatch in {"ownership", "image"}:
        pod = objects["pods", "-l", "app.kubernetes.io/name=ml-control"]["items"][0]
        if mismatch == "ownership":
            pod["metadata"]["ownerReferences"][0]["uid"] = uid(999)
        else:
            pod["status"]["containerStatuses"][0]["imageID"] = "private-unexpected-image"
    else:
        objects["endpointslices", "-l", "kubernetes.io/service-name=ml-gateway"]["items"][0][
            "endpoints"
        ][0]["targetRef"]["uid"] = uid(999)
    with pytest.raises(production.PreflightError, match=phase):
        acceptance.observe(args)
    evidence = acceptance.private_json(args.output / "failure.json")
    assert evidence["phase"] == phase and evidence["exit_status"] == 1
    assert "private-unexpected" not in json.dumps(evidence)
    assert not (args.output / "observation.json").exists()
    if phase == "target_enrollment":
        assert {call[0] for call in calls} <= {"namespace", "pvc"}


def test_review_validates_criteria_and_rejects_unverified_pass(release, live):
    args, _, _, _ = release
    acceptance.observe(args)
    _, _, identity, _ = acceptance.enrolled(args.input, args.plan, args.context)
    rows = [
        {
            "id": key,
            "status": "BLOCKED",
            "procedure": "See runbook",
            "expected": "Observed result",
            "observed": "Unavailable",
            "prerequisites": "Approved cluster",
            "started_at": None,
            "ended_at": None,
            "owner": "test-operator",
            "reviewer": None,
            "restoration": "NOT_RUN",
            "limitations": "Synthetic fixture",
            "artifacts": [],
        }
        for key in sorted(acceptance.CRITERIA)
    ]
    report = {"schema_version": acceptance.SCHEMA, **identity, "scenarios": rows}
    path = args.output / "qualification-report.json"
    acceptance.write_report(path, report)
    assert acceptance.review(args.output, identity)["production_accepted"] is False
    artifact = args.output / "observation.json"
    observation = acceptance.private_json(artifact)
    rows[3].update(
        status="PASSED",
        reviewer="second-operator",
        started_at=observation["started_at"],
        ended_at=datetime.now(UTC).isoformat(),
        restoration="READ_ONLY",
    )
    path.write_text(json.dumps(report))
    with pytest.raises(production.PreflightError, match="real evidence"):
        acceptance.review(args.output, identity)
    rows[3]["artifacts"].append(
        {
            "file": artifact.name,
            "digest": acceptance.digest(artifact.read_bytes()),
            "provenance": "read_only_collector",
        }
    )
    path.write_text(json.dumps(report))
    assert acceptance.review(args.output, identity)["criteria"]["D-AC04"] == "PASSED"
    rows[3]["started_at"] = rows[3]["ended_at"]
    path.write_text(json.dumps(report))
    with pytest.raises(production.PreflightError, match="observation interval"):
        acceptance.review(args.output, identity)
    rows[3]["started_at"] = observation["started_at"]
    for edit in ({"target_digest": "different"}, {"scenarios": rows[:-1] + [rows[0]]}):
        path.write_text(json.dumps({**report, **edit}))
        with pytest.raises(production.PreflightError):
            acceptance.review(args.output, identity)
    path.write_text(json.dumps(report))
    artifact.write_text("{}")
    with pytest.raises(production.PreflightError, match="artifact digest"):
        acceptance.review(args.output, identity)


def test_policy_defaults_do_not_admit_narrowed_match_constraints():
    declared = next(
        production.serving_admission("fixture", ["registry.example.test/app@sha256:" + "a" * 64])
    )
    live = copy.deepcopy(declared)
    constraints = live["spec"]["matchConstraints"]
    constraints.update(matchPolicy="Equivalent", namespaceSelector={}, objectSelector={})
    assert acceptance.policy_matches(live, declared)
    constraints["objectSelector"] = {"matchLabels": {"applied": "only-sometimes"}}
    assert not acceptance.policy_matches(live, declared)
