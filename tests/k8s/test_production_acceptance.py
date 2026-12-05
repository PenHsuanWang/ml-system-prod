"""Exercise the real prepared plan with controlled read-only API responses."""

import copy
import json
import os
from argparse import Namespace
from datetime import UTC, datetime
from uuid import UUID

import pytest
import yaml

from scripts import k8s_production as production
from scripts import verify_k8s_production_acceptance as acceptance
from tests.k8s.test_production_foundation import enroll_sources, web_candidate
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
        for item in spec.get(key, [])
    ]


@pytest.fixture
def release(site_inputs, request):
    site, inputs, plan, write = site_inputs
    profile = getattr(request, "param", {"management": 2, "gateway": 2})
    if profile in ("frontend", "backend-web"):
        bundle, _ = web_candidate(site_inputs)
        if profile == "frontend":
            backend = plan
            plan = plan.parent / "final"
            preflight = production.prepare(inputs, plan, backend_plan=backend, contracts=bundle)
        else:
            preflight = json.loads((plan / "preflight.json").read_bytes())
    else:
        if profile == "source":
            enroll_sources(site_inputs)
        else:
            site["ha"] = profile
        # The API serializes these allowed input spellings in canonical units.
        site["resources"]["init"]["limits"].update(cpu="1000m", memory="1024Mi")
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
        "operations": ["export-observation"] if profile == "backend-web" else ["observe"],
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
        for_contract_export=profile == "backend-web",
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
            if doc["kind"] != "Secret" or doc["metadata"]["name"].startswith("ml-site-"):
                objects[doc["kind"], doc["metadata"]["name"]] = doc
    objects["configmap", "ml-runtime"] = objects["ConfigMap", "ml-runtime"]
    objects["networkpolicies",] = {
        "items": [obj for key, obj in objects.items() if key[0] == "NetworkPolicy"]
    }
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
        if name in {"ml-management", "ml-gateway", "ml-frontend"}:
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
        if key[0].lower() == "secret":
            assert len(key) == 2 and key[1].startswith("ml-site-")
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
    assert "PodDisruptionBudget/ml-gateway" in observed["support_declarations_matched"]
    assert "ServiceAccount/ml-gateway" in observed["support_declarations_matched"]
    serialized = json.dumps(observed)
    for private in ("registry.example.test", "private-node", "sql.example", "fixture-approval"):
        assert private not in serialized
    assert (args.output.stat().st_mode & 0o777) == 0o700
    with pytest.raises(FileExistsError):
        acceptance.observe(args)


def test_observer_accepts_api_serialization_of_rendered_workloads(release, live):
    args, _, _, _ = release
    objects, _ = live
    for key, obj in objects.items():
        if key[0] == "deployment":
            specs = [obj["spec"]["template"]["spec"]]
        elif key[0] == "pods" and key[-1].startswith("app.kubernetes.io/name="):
            specs = [pod["spec"] for pod in obj["items"]]
        else:
            continue
        for spec in specs:
            for container in spec["initContainers"]:
                if container.get("args") == []:
                    del container["args"]
                container["resources"]["limits"].update(cpu="1", memory="1Gi")
    acceptance.observe(args)
    assert (args.output / "observation.json").is_file()


@pytest.mark.parametrize("kind", ["PodDisruptionBudget", "ServiceAccount"])
def test_observer_rejects_unapproved_support_declarations(release, live, kind):
    args, _, _, _ = release
    objects, _ = live
    obj = objects[kind, "ml-gateway"]
    if kind == "PodDisruptionBudget":
        obj["spec"]["minAvailable"] = 0
    else:
        obj["automountServiceAccountToken"] = True
    with pytest.raises(production.PreflightError, match="policies_and_config"):
        acceptance.observe(args)


@pytest.mark.parametrize(
    "field", ["storage", "schema", "workloads", "pods", "uid", "node", "service", "support"]
)
def test_collector_rejects_incomplete_or_inconsistent_receipts(release, live, field):
    args, _, _, _ = release
    acceptance.observe(args)
    receipt = acceptance.private_json(args.output / "observation.json")
    files = acceptance.plan_files(args.plan)
    workloads = acceptance.prepared_workloads(files)
    acceptance.validate_collector(receipt, workloads, files)
    workload = receipt["workloads"]["ml-gateway"]
    if field == "storage":
        receipt["storage"] = "NOT_RUN"
    elif field == "schema":
        receipt["migration"]["schema"] = "wrong"
    elif field == "workloads":
        del receipt["workloads"]["ml-control"]
    elif field == "pods":
        workload["pods"] = []
    elif field == "uid":
        workload["pods"][0]["uid"] = workload["pods"][1]["uid"]
    elif field == "node":
        workload["pods"][0]["node_digest"] = "unverified"
    elif field == "service":
        receipt["services"]["ml-gateway"]["ready_pod_uids"] = [uid(1)]
    else:
        receipt["support_declarations_matched"] = []
    with pytest.raises(production.PreflightError, match="[Cc]ollector"):
        acceptance.validate_collector(receipt, workloads, files)


def test_resource_quantity_matches_api_decimal_and_binary_scaling():
    approved = {"limits": {"cpu": "1000000m", "ephemeral-storage": "1024Gi", "memory": "1024Mi"}}
    observed = {"limits": {"cpu": "1k", "ephemeral-storage": "1Ti", "memory": "1Gi"}}
    assert acceptance.resources_match(observed, approved)
    observed["limits"]["cpu"] = "1M"
    assert not acceptance.resources_match(observed, approved)


@pytest.mark.parametrize("location", ["template", "pod"])
@pytest.mark.parametrize(
    "field",
    [
        "args",
        "missing_args",
        "command",
        "env",
        "envFrom",
        "volumeMounts",
        "volumes",
        "serviceAccountName",
        "resources",
        "image",
        "securityContext",
    ],
)
def test_observer_rejects_actual_workload_mutations(release, live, location, field):
    args, _, _, _ = release
    objects, _ = live
    if location == "template":
        spec = objects["deployment", "ml-gateway"]["spec"]["template"]["spec"]
    else:
        spec = objects["pods", "-l", "app.kubernetes.io/name=ml-gateway"]["items"][0]["spec"]
    container = spec["initContainers"][0]
    if field == "securityContext":
        spec["containers"][0][field]["privileged"] = True
    elif field == "missing_args":
        del spec["containers"][0]["args"]
    elif field == "volumes":
        spec[field].append({"name": "unexpected", "secret": {"secretName": "unexpected"}})
    elif field == "serviceAccountName":
        spec[field] = "unexpected"
    elif field == "resources":
        container[field]["limits"]["memory"] = "1025Mi"
    elif field == "image":
        container[field] = "unexpected.invalid/ml/app:tag"
    else:
        container[field] = [] if field != "args" else ["unexpected"]
    with pytest.raises(production.PreflightError, match="workload_readiness"):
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


def initial_report(identity):
    return {
        "schema_version": acceptance.SCHEMA,
        **identity,
        "scenarios": [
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
        ],
    }


def test_review_validates_criteria_and_rejects_unverified_pass(release, live):
    args, _, _, _ = release
    acceptance.observe(args)
    _, _, identity, files = acceptance.enrolled(args.input, args.plan, args.context)
    report = initial_report(identity)
    rows = report["scenarios"]
    path = args.output / "qualification-report.json"
    acceptance.write_report(path, report)
    assert acceptance.review(args.output, identity, files)["production_accepted"] is False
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
        acceptance.review(args.output, identity, files)
    rows[3]["artifacts"].append(
        {
            "file": artifact.name,
            "digest": acceptance.digest(artifact.read_bytes()),
            "provenance": "read_only_collector",
        }
    )
    path.write_text(json.dumps(report))
    assert acceptance.review(args.output, identity, files)["criteria"]["D-AC04"] == "PASSED"
    rows[3]["started_at"] = rows[3]["ended_at"]
    path.write_text(json.dumps(report))
    with pytest.raises(production.PreflightError, match="observation interval"):
        acceptance.review(args.output, identity, files)
    rows[3]["started_at"] = observation["started_at"]
    for edit in ({"target_digest": "different"}, {"scenarios": rows[:-1] + [rows[0]]}):
        path.write_text(json.dumps({**report, **edit}))
        with pytest.raises(production.PreflightError):
            acceptance.review(args.output, identity, files)
    path.write_text(json.dumps(report))
    artifact.write_text("{}")
    with pytest.raises(production.PreflightError, match="artifact digest"):
        acceptance.review(args.output, identity, files)


@pytest.mark.parametrize(
    "release",
    [{}, {"management": 2}, {"gateway": 2}, {"management": 2, "gateway": 2}],
    indirect=True,
)
@pytest.mark.parametrize("criterion", ["D-AC31", "D-AC32"])
def test_ha_review_requires_every_enabled_role_and_restoration(release, criterion):
    args, site, _, _ = release
    enabled = sorted(site["ha"])
    _, _, identity, files = acceptance.enrolled(args.input, args.plan, args.context)
    report = initial_report(identity)
    row = next(row for row in report["scenarios"] if row["id"] == criterion)
    args.output.mkdir(mode=0o700)
    report_path = args.output / "qualification-report.json"
    acceptance.write_report(report_path, report)

    def review_status():
        report_path.write_text(json.dumps(report))
        return acceptance.review(args.output, identity, files)["criteria"][criterion]

    assert review_status() == "BLOCKED"
    row["status"] = "NOT_RUN"
    assert review_status() == "NOT_RUN"
    row.update(status="NOT_APPLICABLE", limitations="HA is omitted in the qualification plan")
    if not enabled:
        assert review_status() == "NOT_APPLICABLE"
        row["limitations"] = " "
        with pytest.raises(production.PreflightError, match="documented HA omissions"):
            review_status()
        return
    with pytest.raises(production.PreflightError, match="documented HA omissions"):
        review_status()

    observed_at = datetime.now(UTC).isoformat()
    row.update(
        status="PASSED",
        started_at=observed_at,
        ended_at=observed_at,
        reviewer="second-operator",
        restoration="READ_ONLY",
    )
    artifact_path = args.output / "ha.json"
    evidence = {
        "schema_version": acceptance.SCHEMA,
        **identity,
        "criterion": criterion,
        "status": "PASSED",
        "provenance": "operator_observed",
        "observed_at": observed_at,
        "observations": ["Captured the applicable synthetic HA case"],
    }
    acceptance.write_report(artifact_path, evidence)

    def attach(roles):
        evidence["ha_roles"] = roles
        artifact_path.write_text(json.dumps(evidence))
        row["artifacts"] = [
            {
                "file": artifact_path.name,
                "digest": acceptance.digest(artifact_path.read_bytes()),
                "provenance": "operator_observed",
            }
        ]

    attach(enabled)
    if criterion == "D-AC32" or "management" in enabled:
        with pytest.raises(production.PreflightError, match="verified restoration"):
            review_status()
        row["restoration"] = "VERIFIED"
    assert review_status() == "PASSED"
    attach(["other-role"])
    with pytest.raises(production.PreflightError, match="enrolled role scope"):
        review_status()
    if len(enabled) == 2:
        attach(enabled[:1])
        with pytest.raises(production.PreflightError, match="every enabled HA role"):
            review_status()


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


@pytest.mark.parametrize("release", ["frontend"], indirect=True)
def test_enrolled_frontend_observation_matches_running_image_and_ready_service(release, live):
    args, site, _, _ = release
    objects, calls = live
    acceptance.observe(args)
    observed = acceptance.private_json(args.output / "observation.json")
    assert ("networkpolicies",) in calls
    assert observed["network_inventory_matched"] is True
    assert observed["workloads"]["ml-frontend"]["image_digest"] == "sha256:" + "c" * 64
    assert observed["services"]["ml-frontend"]["port"] == 8080
    files = acceptance.plan_files(args.plan)
    workloads = acceptance.prepared_workloads(files)
    acceptance.validate_collector(observed, workloads, files)
    observed["workloads"]["ml-frontend"]["image_digest"] = "sha256:" + "e" * 64
    with pytest.raises(production.PreflightError, match="frontend image identity"):
        acceptance.validate_collector(observed, workloads, files)
    wrong = objects["pods", "-l", f"{production.APP_NAME}=ml-frontend"]["items"][0]
    wrong["status"]["containerStatuses"][0]["imageID"] = "sha256:" + "e" * 64
    with pytest.raises(production.PreflightError, match="container image"):
        acceptance.workload_evidence(
            lambda *key: objects[key],
            files,
            {"namespace": site["namespace"], "runtime_digest": "sha256:" + "a" * 64},
        )


@pytest.mark.parametrize(
    ("release", "bad"),
    [
        ("source", "secret"),
        ("frontend", "networkpolicy"),
    ],
    indirect=["release"],
)
def test_enrolled_release_observer_rejects_live_policy_or_secret_drift(release, live, bad):
    args, _, _, _ = release
    objects, _ = live
    if bad == "secret":
        changed = next(obj for key, obj in objects.items() if key[0] == "Secret")
        changed["data"] = {"policy.json": "unsafe"}
    else:
        objects["networkpolicies",]["items"].append(
            {"metadata": {"name": "unexpected-additive-allow"}}
        )
    with pytest.raises(production.PreflightError, match="policies_and_config"):
        acceptance.observe(args)
    receipt = acceptance.private_json(args.output / "failure.json")
    assert receipt["phase"] == "policies_and_config"
    assert "unsafe" not in json.dumps(receipt)


@pytest.mark.parametrize("release", ["backend-web"], indirect=True)
def test_backend_observation_identifies_contract_export_plan_and_ready_pods(
    release, live, monkeypatch
):
    args, site, scope, _ = release
    objects, _ = live
    del objects["namespace", site["namespace"]]["metadata"]["labels"]
    with pytest.raises(production.PreflightError, match="selected operation"):
        acceptance.enrolled(args.input, args.plan, args.context)
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    with pytest.raises(production.PreflightError, match="trusted CI"):
        acceptance.observe(args)
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("GITHUB_RUN_ID", "123456")
    acceptance.observe(args)
    observed = acceptance.private_json(args.output / "observation.json")
    assert observed["purpose"] == "k8s-contract-export"
    assert observed["ci_run_id"] == "123456"
    assert observed["plan_digest"] == scope["plan_digest"]
    assert observed["release_revision"] == site["revision"]
    assert observed["exporter_image"] == site["enrollment"]["frontend"]["exporter_image"]
    for name in ("ml-management", "ml-gateway"):
        assert observed["services"][name]["ready_pod_uids"] == [
            pod["uid"] for pod in observed["workloads"][name]["pods"]
        ]


@pytest.mark.parametrize(
    ("name", "drift"),
    [
        ("ml-management", {"externalIPs": ["192.0.2.17"]}),
        ("ml-management", {"externalName": "synthetic.example.invalid"}),
        ("ml-gateway", {"healthCheckNodePort": 30017}),
        ("ml-gateway", {"type": "NodePort"}),
        ("ml-frontend", {"type": "LoadBalancer"}),
        ("ml-frontend", {"loadBalancerSourceRanges": ["198.51.100.0/24"]}),
        ("ml-frontend", {"clusterIP": "None"}),
        ("ml-frontend", {"allocateLoadBalancerNodePorts": False}),
    ],
)
@pytest.mark.parametrize("release", ["frontend"], indirect=True)
def test_enrolled_observer_rejects_service_exposure_drift(release, live, name, drift):
    args, _, _, _ = release
    objects, _ = live
    objects["service", name]["spec"].update(drift)
    with pytest.raises(production.PreflightError, match="service_routing"):
        acceptance.observe(args)


@pytest.mark.parametrize("release", ["frontend"], indirect=True)
def test_observer_accepts_service_defaults_and_rejects_port_and_status_drift(release, live):
    args, _, _, _ = release
    objects, _ = live
    services = [objects["service", name] for name in ("ml-management", "ml-gateway", "ml-frontend")]
    for service in services:
        service["spec"].update(
            clusterIP="192.0.2.4",
            clusterIPs=["192.0.2.4"],
            ipFamilies=["IPv4"],
            ipFamilyPolicy="SingleStack",
            sessionAffinity="None",
            internalTrafficPolicy="Cluster",
            externalTrafficPolicy="Cluster",
        )
        service["status"] = {"loadBalancer": {}}
    acceptance.observe(args)
    observed = acceptance.private_json(args.output / "observation.json")
    common = list(yaml.safe_load_all((args.plan / "common.yaml").read_bytes()))
    services[1]["spec"]["ports"][0]["nodePort"] = 30017

    def reader(*key):
        return objects[key]

    with pytest.raises(production.PreflightError, match="unapproved external exposure"):
        acceptance.service_evidence(reader, common, observed["workloads"])
    del services[1]["spec"]["ports"][0]["nodePort"]
    services[2]["status"]["loadBalancer"]["ingress"] = [{"ip": "192.0.2.8"}]
    with pytest.raises(production.PreflightError, match="unapproved external exposure"):
        acceptance.service_evidence(reader, common, observed["workloads"])


def test_acceptance_rejects_hard_linked_qualification_enrollment(release):
    args, _, _, _ = release
    os.link(args.input / "qualification.json", args.input / "qualification-copy")
    with pytest.raises(production.PreflightError, match="must not be hard-linked"):
        acceptance.enrolled(args.input, args.plan, args.context)
