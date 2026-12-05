"""Observe an enrolled Production release and review disposable qualification evidence."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
from datetime import UTC, datetime
from pathlib import Path

import yaml

from bootstrap.deployment_entrypoint import _pairs
from scripts import k8s_production as production
from scripts.export_openapi import _active_ci_run_id
from scripts.k8s_foundation import private_write
from src.infrastructure.deployment.kubernetes_serving import _contains

SCHEMA = "production-qualification-v1"
PLAN_FILES = production.PLAN_FILES
UID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
DIGEST = r"sha256:[a-f0-9]{64}"
REVISION = r"[a-f0-9]{40}"
REFERENCE = r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}"
DISPOSABLE = "ml-system/production-qualification"
LEVELS = {"PRODUCTION_SHAPED", "TARGET_SITE"}
STATUSES = {"PASSED", "FAILED", "BLOCKED", "NOT_RUN", "NOT_APPLICABLE"}
CRITERIA = {f"D-AC{number:02d}" for number in range(1, 37)}
HA_CRITERIA = {"D-AC31", "D-AC32"}
HA_ROLES = {"management", "gateway"}
SERVICE_PORTS = {"ml-management": 8000, "ml-gateway": 8001}
IDENTITY_KEYS = {
    "level",
    "release_revision",
    "runtime_digest",
    "tools_digest",
    "plan_digest",
    "target_digest",
}
require = production.require


def matches(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def private_json(path, limit=65536):
    return json.loads(production.read_site_file(path, limit), object_pairs_hook=_pairs)


plan_files = production.plan_files
plan_digest = production.plan_digest


def enrolled(input_dir, plan_dir, context, *, for_contract_export=False):
    input_dir = production.checked_directory(input_dir, existing=True)
    site_bytes = production.read_site_file(input_dir / "site.json", 65536)
    site = json.loads(site_bytes, object_pairs_hook=_pairs)
    production.validate_target(site)
    production.validate_storage(site["storage"])
    scope = private_json(input_dir / "qualification.json")
    production.object_keys(
        scope,
        IDENTITY_KEYS - {"target_digest"}
        | {
            "context",
            "namespace",
            "cluster_uid",
            "namespace_uid",
            "claim_uid",
            "approval",
            "dependency_scope",
            "site_digest",
            "operations",
            "output",
        },
        "qualification enrollment",
    )
    require(
        context == scope["context"] == site["context"]
        and scope["namespace"] == site["namespace"]
        and scope["operations"] == (["export-observation"] if for_contract_export else ["observe"])
        and scope["level"] in LEVELS
        and all(
            matches(scope[key], UID) and scope[key] != "00000000-0000-0000-0000-000000000000"
            for key in ("cluster_uid", "namespace_uid", "claim_uid")
        )
        and all(matches(scope[key], REFERENCE) for key in ("approval", "dependency_scope"))
        and matches(scope["output"], rf"{REFERENCE}(?:/{REFERENCE}){{0,3}}"),
        "Explicit observation enrollment for the selected operation is required",
    )
    files = plan_files(plan_dir)
    plan = json.loads(files["preflight.json"], object_pairs_hook=_pairs)
    require(
        matches(scope["release_revision"], REVISION)
        and scope["release_revision"] == site["revision"] == plan["migration"]["source_revision"]
        and matches(site["image"], production.IMAGE)
        and site["image"] == plan["migration"]["image"]
        and scope["runtime_digest"] == site["image"].rsplit("@", 1)[1]
        and matches(scope["tools_digest"], DIGEST)
        and scope["tools_digest"] != "sha256:" + "0" * 64
        and scope["plan_digest"] == plan_digest(files)
        and scope["site_digest"] == digest(site_bytes)
        and plan["offline"] == "PASSED"
        and plan["context"] == context
        and plan["namespace"] == site["namespace"],
        "Prepared bundle and enrolled release identity differ",
    )
    if for_contract_export:
        require(
            "frontend" in plan.get("enrollment", {}) and "frontend" not in plan,
            "Contract export requires the enrolled Web site's backend-only plan",
        )
    # Bind the report to the exact operator enrollment, without publishing it.
    identity = {key: scope[key] for key in IDENTITY_KEYS - {"target_digest"}}
    identity["target_digest"] = digest(canonical(scope))
    return site, scope, identity, files


def kubernetes_reader(context, namespace):
    def get(*args):
        return json.loads(
            production.kubectl("--context", context, "-n", namespace, "get", *args, "-o", "json")
        )

    return get


def check_target(get, scope, *, for_contract_export=False):
    for name, key in (("kube-system", "cluster_uid"), (scope["namespace"], "namespace_uid")):
        ns = get("namespace", name)
        meta = ns["metadata"]
        require(
            meta["name"] == name
            and meta["uid"] == scope[key]
            and not meta.get("deletionTimestamp")
            and ns["status"]["phase"] == "Active"
            and (
                key == "cluster_uid"
                or for_contract_export
                or meta.get("labels", {}).get(DISPOSABLE) == "disposable"
            ),
            "The enrolled cluster or namespace does not match",
        )
    claim = get("pvc", "ml-runtime")
    require(claim["metadata"]["uid"] == scope["claim_uid"], "The enrolled claim UID does not match")


def owned_by(obj, owner, kind):
    parents = [ref for ref in obj["metadata"].get("ownerReferences", []) if ref.get("controller")]
    return len(parents) == 1 and all(
        parents[0].get(key) == value
        for key, value in {
            "kind": kind,
            "name": owner["metadata"]["name"],
            "uid": owner["metadata"]["uid"],
        }.items()
    )


def canonical_quantity(value, resource):
    """Return the API spelling of an approved Production resource quantity."""
    amount = production.amount(value, resource)
    if resource == "cpu":
        units = ((10**12, "G"), (10**9, "M"), (10**6, "k"), (1000, ""), (1, "m"))
    else:
        units = ((2**60, "Ei"), (2**50, "Pi"), (2**40, "Ti"), (2**30, "Gi"), (2**20, "Mi"))
    for scale, suffix in units:
        if amount % scale == 0:
            return f"{amount // scale}{suffix}"
    return value


def resources_match(actual, expected):
    return (
        isinstance(actual, dict)
        and actual.keys() == expected.keys()
        and all(
            isinstance(actual[section], dict)
            and actual[section].keys() == quantities.keys()
            and all(
                actual[section][name] in (value, canonical_quantity(value, name))
                for name, value in quantities.items()
            )
            for section, quantities in expected.items()
        )
    )


def pod_contract(actual, expected):
    containers = ("containers", "initContainers")
    require(
        _contains(actual, {key: value for key, value in expected.items() if key not in containers}),
        "Observed Pod contract differs from the prepared release",
    )
    # Pod defaults may add fields, but must never add these security-sensitive capabilities.
    for key in (
        "hostNetwork",
        "hostPID",
        "hostIPC",
        "shareProcessNamespace",
        "ephemeralContainers",
    ):
        require(not actual.get(key), "Observed Pod has an unapproved execution capability")
    for key in containers:
        require(
            isinstance(actual.get(key, []), list)
            and len(actual.get(key, [])) == len(expected.get(key, [])),
            "Observed container inventory differs from the prepared release",
        )
        for running, approved in zip(actual.get(key, []), expected.get(key, []), strict=True):
            # The API omits empty args and canonicalizes resource quantities.
            require(
                _contains(
                    running,
                    {
                        field: value
                        for field, value in approved.items()
                        if field not in {"args", "resources"}
                    },
                )
                and resources_match(running.get("resources"), approved["resources"])
                and not running.get("securityContext", {}).get("privileged")
                and not running.get("securityContext", {}).get("capabilities", {}).get("add")
                and all(
                    _contains(running.get(field, []), approved.get(field, []))
                    for field in ("env", "envFrom", "volumeMounts", "command", "args")
                ),
                "Observed container has an unapproved execution capability",
            )


def prepared_workloads(files):
    docs = list(yaml.safe_load_all(files["workloads.yaml"]))
    plan = json.loads(files["preflight.json"], object_pairs_hook=_pairs)
    web = plan.get("frontend")
    inventory = production.WORKLOADS | ({"ml-frontend"} if web is not None else set())
    require(
        len(docs) == len(inventory)
        and {doc["metadata"]["name"] for doc in docs} == inventory
        and all(doc["kind"] == "Deployment" for doc in docs),
        "Prepared workload inventory is incomplete",
    )
    if web is not None:
        common = list(yaml.safe_load_all(files["common.yaml"]))
        expected = {"common": [], "workloads": []}
        production.add_frontend(expected, plan["namespace"], plan["enrollment"]["frontend"], web)
        require(
            [doc for doc in docs if doc["metadata"]["name"] == "ml-frontend"]
            == expected["workloads"]
            and [doc for doc in common if doc["metadata"]["name"] == "ml-frontend"]
            == expected["common"],
            "Prepared frontend declarations differ from the approved Web release",
        )
    return {doc["metadata"]["name"]: doc["spec"] for doc in docs}


def service_ports(workloads):
    return SERVICE_PORTS | ({"ml-frontend": 8080} if "ml-frontend" in workloads else {})


def workload_evidence(get, files, scope):
    results = {}
    plan = json.loads(files["preflight.json"], object_pairs_hook=_pairs)
    for name, spec in prepared_workloads(files).items():
        image_digest = (
            plan["frontend"]["image"].rsplit("@", 1)[1]
            if name == "ml-frontend"
            else scope["runtime_digest"]
        )
        deployment = get("deployment", name)
        status = deployment["status"]
        count = spec["replicas"]
        # Both the template's Pod spec and the scheduled Pod use pod_contract.
        deployment_fields = {
            **spec,
            "template": {key: value for key, value in spec["template"].items() if key != "spec"},
        }
        require(
            matches(deployment["metadata"].get("uid"), UID)
            and deployment["metadata"].get("namespace") == scope["namespace"]
            and deployment["metadata"].get("name") == name
            and not deployment["metadata"].get("deletionTimestamp")
            and status.get("observedGeneration") == deployment["metadata"]["generation"]
            and all(
                status.get(key) == count
                for key in ("replicas", "readyReplicas", "availableReplicas", "updatedReplicas")
            )
            and _contains(deployment["spec"], deployment_fields),
            "An expected release Deployment is not current and ready",
        )
        pod_spec = spec["template"]["spec"]
        pod_contract(deployment["spec"]["template"]["spec"], pod_spec)
        label = f"{production.APP_NAME}={name}"
        pods = get("pods", "-l", label)["items"]
        owners = {
            item["metadata"]["uid"]: item
            for item in get("replicasets", "-l", label)["items"]
            if owned_by(item, deployment, "Deployment")
        }
        require(len(pods) == count, "The observed release Pod inventory differs")
        ready = []
        for pod in pods:
            meta, pod_status = pod["metadata"], pod["status"]
            require(
                matches(meta.get("uid"), UID)
                and meta.get("namespace") == scope["namespace"]
                and not meta.get("deletionTimestamp")
                and pod_status.get("phase") == "Running"
                and any(
                    c["type"] == "Ready" and c["status"] == "True"
                    for c in pod_status.get("conditions", [])
                )
                and any(owned_by(pod, owner, "ReplicaSet") for owner in owners.values()),
                "An expected release Pod is not ready or has an unexpected owner",
            )
            pod_contract(pod["spec"], pod_spec)
            for key, state, flag in (
                ("containers", "containerStatuses", "running"),
                ("initContainers", "initContainerStatuses", "terminated"),
            ):
                observed = {c["name"]: c for c in pod_status.get(state, [])}
                require(
                    observed.keys() == {c["name"] for c in pod_spec.get(key, [])},
                    "Container evidence is incomplete",
                )
                for declared in pod_spec.get(key, []):
                    item = observed[declared["name"]]
                    require(
                        declared["image"].rsplit("@", 1)[-1] == image_digest
                        and item.get("imageID", "").rsplit("@", 1)[-1] == image_digest
                        and flag in item.get("state", {})
                        and (
                            item.get("ready") is True
                            if flag == "running"
                            else item["state"][flag].get("exitCode") == 0
                        ),
                        "Release container image or execution evidence differs",
                    )
            require(bool(pod["spec"].get("nodeName")), "Observed Pod placement is missing")
            ready.append(
                {"uid": meta["uid"], "node_digest": digest(pod["spec"]["nodeName"].encode())}
            )
        require(
            len({item["uid"] for item in ready}) == count, "Observed Pods have duplicate identities"
        )
        results[name] = {
            "uid": deployment["metadata"]["uid"],
            "service_account": pod_spec["serviceAccountName"],
            "pods": sorted(ready, key=lambda item: item["uid"]),
        }
        if name == "ml-frontend":
            results[name]["image_digest"] = image_digest
    return results


def service_evidence(get, common, workloads):
    checks = {}
    expected_services = {doc["metadata"]["name"]: doc for doc in common if doc["kind"] == "Service"}
    for name, port in service_ports(workloads).items():
        service = get("service", name)
        spec = service["spec"]
        require(
            _contains(spec, expected_services[name]["spec"])
            and spec["selector"] == {production.APP_NAME: name},
            "Production Service boundary differs",
        )
        require(
            spec.get("type", "ClusterIP") == "ClusterIP"
            and spec.get("clusterIP") != "None"
            and len(spec["ports"]) == len(expected_services[name]["spec"]["ports"])
            and all(p.get("nodePort", 0) == 0 for p in spec["ports"])
            and all(
                not spec.get(field)
                for field in (
                    "externalIPs",
                    "externalName",
                    "loadBalancerIP",
                    "loadBalancerClass",
                    "loadBalancerSourceRanges",
                    "healthCheckNodePort",
                )
            )
            and "allocateLoadBalancerNodePorts" not in spec
            and spec.get("externalTrafficPolicy", "Cluster") == "Cluster"
            and not service.get("status", {}).get("loadBalancer", {}).get("ingress"),
            "Production Service has unapproved external exposure",
        )
        expected = {item["uid"] for item in workloads[name]["pods"]}
        found = set()
        slices = get("endpointslices", "-l", f"kubernetes.io/service-name={name}")["items"]
        for entry in slices:
            require(owned_by(entry, service, "Service"), "EndpointSlice owner differs")
            require(
                len(entry["ports"]) == 1 and entry["ports"][0].get("port") == port,
                "EndpointSlice port differs",
            )
            for endpoint in entry["endpoints"]:
                ref = endpoint.get("targetRef", {})
                require(
                    ref.get("kind") == "Pod"
                    and ref.get("namespace") == service["metadata"]["namespace"]
                    and ref.get("uid") in expected
                    and endpoint.get("conditions", {}).get("ready") is True
                    and not endpoint["conditions"].get("terminating"),
                    "The Service has an unexpected or nonready endpoint",
                )
                found.add(ref["uid"])
        require(found == expected, "Service EndpointSlices do not cover the ready release Pods")
        checks[name] = {"port": port, "ready_pod_uids": sorted(found)}
    return checks


def policy_matches(live, declared):
    kind = declared["kind"]
    if kind == "NetworkPolicy":
        # Kubernetes omits empty NetworkPolicy rule lists in API responses.
        omit_empty = {"ingress", "egress"}
        return {
            key: value for key, value in live["spec"].items() if key not in omit_empty or value
        } == {
            key: value for key, value in declared["spec"].items() if key not in omit_empty or value
        }
    if kind == "ValidatingAdmissionPolicyBinding":
        return live["spec"] == declared["spec"]
    if kind == "PodDisruptionBudget":
        spec = dict(live["spec"])
        if spec.get("unhealthyPodEvictionPolicy") == "IfHealthyBudget":
            del spec["unhealthyPodEvictionPolicy"]
        return spec == declared["spec"]
    if kind == "Secret":
        return (
            live.get("immutable") is True
            and live.get("type") == "Opaque"
            and live.get("data") == declared["data"]
        )
    if kind == "ConfigMap":
        return live.get("data") == declared["data"] and not live.get("binaryData")
    if kind == "ServiceAccount":
        return live.get("automountServiceAccountToken") is False and not any(
            live.get(key) for key in ("secrets", "imagePullSecrets")
        )
    if kind == "ValidatingAdmissionPolicy":
        expected = declared["spec"]
        observed = live["spec"]
        constraints = observed["matchConstraints"]
        return (
            observed.keys() == expected.keys()
            and {
                key: value
                for key, value in constraints.items()
                if key != "matchPolicy"
                and not (key in {"namespaceSelector", "objectSelector"} and value == {})
            }
            == expected["matchConstraints"]
            and constraints.get("matchPolicy", "Equivalent") == "Equivalent"
            and _contains(observed, expected)
        )
    return _contains(live, declared)


def supporting_declarations(common):
    enrolled_source = any(
        doc["kind"] == "Secret" and doc["metadata"]["name"].startswith("ml-site-") for doc in common
    )
    return [
        doc
        for doc in common
        if doc["kind"] in {"ServiceAccount", "PodDisruptionBudget"}
        or (
            enrolled_source
            and doc["kind"] == "ConfigMap"
            and doc["metadata"]["name"] == "ml-foundation-files"
        )
        or (doc["kind"] == "Secret" and doc["metadata"]["name"].startswith("ml-site-"))
    ]


def declaration_names(documents):
    return sorted(f"{doc['kind']}/{doc['metadata']['name']}" for doc in documents)


def observe(args):
    for_contract_export = getattr(args, "for_contract_export", False)
    ci_run_id = _active_ci_run_id() if for_contract_export else None
    require(
        not for_contract_export or ci_run_id is not None,
        "Contract export observation requires a trusted CI execution",
    )
    site, scope, identity, files = enrolled(
        args.input, args.plan, args.context, for_contract_export=for_contract_export
    )
    output = production.checked_directory(args.output, existing=False)
    require(
        output.relative_to(production.PRIVATE_ROOT).as_posix() == scope["output"],
        "Use the enrolled evidence directory",
    )
    production.checked_directory(output.parent, existing=True)
    output.mkdir(mode=0o700)
    started = datetime.now(UTC).isoformat()
    phase = "target_enrollment"
    try:
        get = kubernetes_reader(args.context, site["namespace"])
        check_target(get, scope, for_contract_export=for_contract_export)
        phase = "storage_enrollment"
        storage = production.live_preflight(site, args.context, claim_uid=scope["claim_uid"])
        phase = "migration"
        migration = production.verify_prepared_migration(
            json.loads(files["preflight.json"], object_pairs_hook=_pairs),
            yaml.safe_load(files["migration.yaml"]),
            args.context,
            args.job_uid,
            args.observed_schema,
        )
        phase = "policies_and_config"
        common = list(yaml.safe_load_all(files["common.yaml"]))
        policies = [
            doc for doc in common if doc["kind"] in {"NetworkPolicy", "Role", "RoleBinding"}
        ]
        preflight = json.loads(files["preflight.json"], object_pairs_hook=_pairs)
        enrolled_site = bool(preflight.get("enrollment"))
        if enrolled_site:
            observed_policies = get("networkpolicies")["items"]
            expected_names = {
                doc["metadata"]["name"] for doc in policies if doc["kind"] == "NetworkPolicy"
            }
            require(
                len(observed_policies) == len(expected_names)
                and {item["metadata"]["name"] for item in observed_policies} == expected_names,
                "Additional or missing NetworkPolicies change the additive allow rules",
            )
        policies.extend(yaml.safe_load_all(files["admission.yaml"]))
        supporting = supporting_declarations(common)
        for doc in policies + supporting:
            live = get(doc["kind"], doc["metadata"]["name"])
            require(
                live["metadata"]["name"] == doc["metadata"]["name"]
                and live["metadata"].get("namespace") == doc["metadata"].get("namespace")
                and not live["metadata"].get("deletionTimestamp")
                and policy_matches(live, doc),
                "An enrolled policy or support declaration differs from the live object",
            )
        config = next(
            d["data"]
            for d in common
            if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "ml-runtime"
        )
        require(
            config["ML_CODE_REVISION"] == scope["release_revision"]
            and config["ML_IMAGE_DIGEST"] == scope["runtime_digest"]
            and config["ML_SERVING_BACKEND"] == "kubernetes"
            and config["ML_TRAINING_BACKEND"] == "pod"
            and config == get("configmap", "ml-runtime")["data"],
            "Observed runtime configuration differs from the enrolled native release",
        )
        phase = "workload_readiness"
        workloads = workload_evidence(get, files, scope)
        phase = "service_routing"
        services = service_evidence(get, common, workloads)
        phase = "target_recheck"
        check_target(get, scope, for_contract_export=for_contract_export)
    except Exception as error:
        write_report(
            output / "failure.json",
            {
                "schema_version": SCHEMA,
                **identity,
                "phase": phase,
                "status": "FAILED",
                "category": "observation_rejected"
                if isinstance(error, production.PreflightError)
                else "unexpected_observation_failure",
                "started_at": started,
                "ended_at": datetime.now(UTC).isoformat(),
                "exit_status": 1,
            },
        )
        raise production.PreflightError(
            f"Observation failed in {phase}; see private failure.json"
        ) from None
    write_report(
        output / "observation.json",
        {
            "schema_version": SCHEMA,
            **identity,
            "started_at": started,
            "ended_at": datetime.now(UTC).isoformat(),
            "storage": storage,
            "migration": {key: migration[key] for key in ("job_uid", "pod_uid", "schema")},
            "schema_provenance": "operator_read_only_sql",
            "tools_digest_provenance": "operator_enrolled",
            "workloads": workloads,
            "services": services,
            "policy_declarations_matched": len(policies),
            "support_declarations_matched": declaration_names(supporting),
            **({"network_inventory_matched": True} if enrolled_site else {}),
            **(
                {
                    "purpose": "k8s-contract-export",
                    "ci_run_id": ci_run_id,
                    "exporter_image": preflight["enrollment"]["frontend"]["exporter_image"],
                }
                if for_contract_export
                else {}
            ),
        },
    )


def write_report(path, value):
    private_write(path, json.dumps(value, indent=2, sort_keys=True) + "\n")


def as_time(value):
    require(
        isinstance(value, str) and len(value) <= 40, "Supply a bounded UTC observation timestamp"
    )
    result = datetime.fromisoformat(value)
    require(result.utcoffset() == UTC.utcoffset(result), "Evidence timestamps must be UTC")
    return result


def validate_collector(artifact, workloads, files):
    """Check the release-bound receipt. Effective enforcement requires separate evidence."""
    common = list(yaml.safe_load_all(files["common.yaml"]))
    plan = json.loads(files["preflight.json"], object_pairs_hook=_pairs)
    require(
        artifact.get("storage") == "BOUND_CSI_CONTRACT_MATCHED"
        and as_time(artifact.get("started_at")) <= as_time(artifact.get("ended_at"))
        and artifact.get("schema_provenance") == "operator_read_only_sql"
        and artifact.get("tools_digest_provenance") == "operator_enrolled"
        and type(artifact.get("policy_declarations_matched")) is int
        and artifact["policy_declarations_matched"]
        == len(list(yaml.safe_load_all(files["admission.yaml"])))
        + sum(doc["kind"] in {"NetworkPolicy", "Role", "RoleBinding"} for doc in common)
        and (not plan.get("enrollment") or artifact.get("network_inventory_matched") is True)
        and artifact.get("support_declarations_matched")
        == declaration_names(supporting_declarations(common)),
        "Collector receipt is missing validated storage, provenance or declaration evidence",
    )
    migration = production.object_keys(
        artifact.get("migration"), {"job_uid", "pod_uid", "schema"}, "collector migration evidence"
    )
    require(
        migration["schema"] == plan["migration"]["expected_schema"],
        "Collector migration schema differs from the prepared head",
    )
    identities = [migration["job_uid"], migration["pod_uid"]]
    observed = production.object_keys(
        artifact.get("workloads"), workloads.keys(), "collector workload inventory"
    )
    service_pods = {}
    for name, expected in workloads.items():
        keys = {"uid", "service_account", "pods"}
        if name == "ml-frontend":
            keys.add("image_digest")
        item = production.object_keys(observed[name], keys, "collector workload evidence")
        if name == "ml-frontend":
            require(
                item["image_digest"] == plan["frontend"]["image"].rsplit("@", 1)[1],
                "Collector frontend image identity differs from the approved release",
            )
        require(
            item["service_account"] == expected["template"]["spec"]["serviceAccountName"]
            and isinstance(item["pods"], list)
            and len(item["pods"]) == expected["replicas"],
            "Collector workload identity or replica count differs from the prepared release",
        )
        identities.append(item["uid"])
        for pod in item["pods"]:
            production.object_keys(pod, {"uid", "node_digest"}, "collector Pod evidence")
            require(
                matches(pod["node_digest"], DIGEST), "Collector Pod placement evidence is invalid"
            )
            identities.append(pod["uid"])
        if name in service_ports(workloads):
            service_pods[name] = [pod["uid"] for pod in item["pods"]]
    require(
        all(
            matches(uid, UID) and uid != "00000000-0000-0000-0000-000000000000"
            for uid in identities
        )
        and len(identities) == len(set(identities)),
        "Collector runtime UIDs are invalid or repeated",
    )
    services = production.object_keys(
        artifact.get("services"), service_ports(workloads).keys(), "collector Service inventory"
    )
    for name, port in service_ports(workloads).items():
        service = production.object_keys(
            services[name], {"port", "ready_pod_uids"}, "collector Service evidence"
        )
        require(
            service["port"] == port
            and isinstance(service["ready_pod_uids"], list)
            and all(matches(uid, UID) for uid in service["ready_pod_uids"])
            and sorted(service["ready_pod_uids"]) == sorted(service_pods[name]),
            "Collector Service routing does not match the observed ready Pods",
        )


def review(directory, identity, files):
    """Check the private evidence inventory. Operator review remains external."""
    workloads = prepared_workloads(files)
    replicas = {role: workloads[f"ml-{role}"]["replicas"] for role in HA_ROLES}
    require(
        all(type(count) is int and count in (1, 2) for count in replicas.values()),
        "Invalid replica count in prepared HA workload",
    )
    enabled_ha = {role for role, count in replicas.items() if count == 2}
    directory = production.checked_directory(directory, existing=True)
    report = private_json(directory / "qualification-report.json", 256 * 1024)
    production.object_keys(
        report, {"schema_version", *IDENTITY_KEYS, "scenarios"}, "qualification report"
    )
    require(
        report["schema_version"] == SCHEMA
        and all(report[key] == identity[key] for key in IDENTITY_KEYS),
        "Evidence scope differs from the enrolled target and release",
    )
    scenarios = report["scenarios"]
    require(
        isinstance(scenarios, list) and len(scenarios) == len(CRITERIA),
        "Qualification report must account for each criterion once",
    )
    seen = {}
    for row in scenarios:
        production.object_keys(
            row,
            {
                "id",
                "status",
                "procedure",
                "expected",
                "observed",
                "prerequisites",
                "started_at",
                "ended_at",
                "owner",
                "reviewer",
                "restoration",
                "limitations",
                "artifacts",
            },
            "scenario evidence",
        )
        key, status = row["id"], row["status"]
        require(
            key in CRITERIA and key not in seen and status in STATUSES,
            "Invalid or repeated acceptance criterion",
        )
        for field in (
            "procedure",
            "expected",
            "observed",
            "prerequisites",
            "restoration",
            "limitations",
        ):
            require(
                isinstance(row[field], str) and 0 < len(row[field]) <= 1024,
                "Scenario account must be explicit and bounded",
            )
        require(matches(row["owner"], REFERENCE), "Record the responsible operator category")
        if status == "NOT_APPLICABLE":
            require(
                key in HA_CRITERIA and not enabled_ha and bool(row["limitations"].strip()),
                "Only documented HA omissions in a singleton plan can be marked out of scope",
            )
        executed = status in {"PASSED", "FAILED"}
        if executed:
            require(
                as_time(row["started_at"]) <= as_time(row["ended_at"]) <= datetime.now(UTC),
                "Invalid evidence observation interval",
            )
        if status == "PASSED":
            require(
                matches(row["reviewer"], REFERENCE)
                and row["reviewer"] != row["owner"]
                and row["artifacts"],
                "A passing claim needs independent review and real evidence",
            )
            require(
                row["restoration"] in {"VERIFIED", "READ_ONLY"},
                "A passing claim needs verified restoration or read-only scope",
            )
            if key in {
                "D-AC12",
                "D-AC23",
                "D-AC24",
                "D-AC25",
                "D-AC26",
                "D-AC27",
                "D-AC28",
                "D-AC29",
                "D-AC30",
                "D-AC32",
                "D-AC34",
            } or (key == "D-AC31" and "management" in enabled_ha):
                require(
                    row["restoration"] == "VERIFIED",
                    "A mutating exercise needs verified restoration",
                )
        require(
            isinstance(row["artifacts"], list) and len(row["artifacts"]) <= 8,
            "Evidence references must be bounded",
        )
        names = set()
        observed_ha = set()
        for entry in row["artifacts"]:
            production.object_keys(entry, {"file", "digest", "provenance"}, "evidence reference")
            name = entry["file"]
            require(
                matches(name, r"[a-zA-Z0-9_-]{1,60}\.json")
                and name not in names
                and name != "qualification-report.json"
                and entry["provenance"] in {"operator_observed", "read_only_collector", "ci_run"},
                "Invalid evidence file or provenance",
            )
            payload = production.read_site_file(directory / name, 1024**2)
            artifact = json.loads(payload, object_pairs_hook=_pairs)
            require(
                entry["digest"] == digest(payload)
                and artifact.get("schema_version") == SCHEMA
                and all(artifact.get(field) == value for field, value in identity.items()),
                "Evidence artifact digest or scope differs",
            )
            if entry["provenance"] == "read_only_collector":
                require(
                    key in {"D-AC04", "D-AC05", "D-AC06"}
                    and name == "observation.json"
                    and status == "PASSED",
                    "Collector evidence only covers deployment and storage observations",
                )
                validate_collector(artifact, workloads, files)
                observed_at = artifact["ended_at"]
            else:
                observations = artifact.get("observations")
                require(
                    artifact.get("criterion") == key
                    and artifact.get("status") == status
                    and artifact.get("provenance") == entry["provenance"]
                    and isinstance(observations, list)
                    and 0 < len(observations) <= 32
                    and all(
                        isinstance(item, str) and 0 < len(item.strip()) <= 1024
                        for item in observations
                    ),
                    "Attach evidence from the actual criterion and run",
                )
                observed_at = artifact.get("observed_at")
                if key in HA_CRITERIA and status == "PASSED":
                    roles = artifact.get("ha_roles")
                    require(
                        isinstance(roles, list)
                        and 0 < len(roles) <= len(enabled_ha)
                        and all(isinstance(role, str) and role in enabled_ha for role in roles)
                        and len(set(roles)) == len(roles),
                        "HA artifacts must identify the enrolled role scope",
                    )
                    observed_ha.update(roles)
            if executed:
                require(
                    as_time(row["started_at"]) <= as_time(observed_at) <= as_time(row["ended_at"]),
                    "Evidence does not belong to the declared observation interval",
                )
            names.add(name)
        if key in HA_CRITERIA and status == "PASSED":
            require(
                enabled_ha and observed_ha == enabled_ha,
                "Evidence must cover every enabled HA role",
            )
        seen[key] = status
    return {
        "status": "EVIDENCE_INVENTORY_VALIDATED",
        "criteria": dict(sorted(seen.items())),
        "release_authorized": False,
        "production_accepted": False,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    fingerprint = commands.add_parser("fingerprint")
    fingerprint.add_argument("--plan", required=True, type=Path)
    fingerprint.add_argument("--input", required=True, type=Path)
    for mode in ("observe", "review"):
        command = commands.add_parser(mode)
        command.add_argument("--input", required=True, type=Path)
        command.add_argument("--plan", required=True, type=Path)
        command.add_argument("--context", required=True)
        command.add_argument("--output", required=True, type=Path)
        if mode == "observe":
            command.add_argument("--job-uid", required=True)
            command.add_argument("--observed-schema", required=True)
            command.add_argument(
                "--for-contract-export",
                action="store_true",
                help="Observe the exact approved backend for a Kubernetes contract export",
            )
    args = parser.parse_args()
    try:
        if args.mode == "fingerprint":
            directory = production.checked_directory(args.input, existing=True)
            print(
                json.dumps(
                    {
                        "plan_digest": plan_digest(plan_files(args.plan)),
                        "site_digest": digest(
                            production.read_site_file(directory / "site.json", 65536)
                        ),
                    }
                )
            )
        elif args.mode == "observe":
            observe(args)
            print("Production observation recorded")
        else:
            _, scope, identity, files = enrolled(args.input, args.plan, args.context)
            output = production.checked_directory(args.output, existing=True)
            require(
                output.relative_to(production.PRIVATE_ROOT).as_posix() == scope["output"],
                "Use the enrolled evidence directory",
            )
            print(json.dumps(review(output, identity, files), indent=2))
    except production.PreflightError as error:
        parser.exit(1, f"Production qualification: {error}\n")
    except (ValueError, OSError, TypeError, KeyError, AttributeError, yaml.YAMLError):
        parser.exit(1, "Production qualification: invalid private inputs or unavailable evidence\n")


if __name__ == "__main__":
    main()
