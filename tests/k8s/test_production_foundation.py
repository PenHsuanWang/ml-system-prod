"""Production rendering, site boundaries and read-only operator preflight."""

import base64
import json
import os
import stat
import subprocess
from pathlib import Path

import certifi
import pytest
import yaml
from redis.asyncio import Redis

from scripts import k8s_production as production
from scripts import verify_k8s_production_acceptance as acceptance
from scripts.export_openapi import export_contracts
from src.domain.ingestion.models import ExtractionLimits
from src.domain.ml import Actor, Forbidden
from src.infrastructure.catalog.policy import DatabricksDiscoveryPolicy
from src.infrastructure.ingestion.adapters.databricks_contract import parse_connections
from src.infrastructure.ingestion.adapters.source_approval import DatabricksSourceApproval
from tests.ml import test_serving_runtime
from tests.ml.test_openapi_export import (
    _minimal_openapi,
    _mock_transport,
    _standard_routes,
    _write_kubernetes_observation,
    _write_provenance,
)

serving_deployment = test_serving_runtime.deployment


@pytest.fixture
def site_inputs(tmp_path, monkeypatch):
    root = tmp_path / "var"
    root.mkdir()
    monkeypatch.setattr(production, "PRIVATE_ROOT", root)
    inputs = root / "input"
    inputs.mkdir(mode=0o700)
    output = root / "output"
    site = json.loads(
        (production.ROOT / "deploy/k8s/examples/production-site.example.json").read_text()
    )
    site.update(
        namespace="release-fixture",
        context="approved-disposable-context",
        image="registry.example.test/ml/runtime@sha256:" + "a" * 64,
        revision=subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=production.ROOT, text=True
        ).strip(),
    )
    site["admission"]["images"] = [site["image"]]
    site["migration_execution"] = "syntheticattempt01"
    site["storage"].update({"class": "fixture-csi", "driver": "fixture.csi.example.test"})

    def write(name, value):
        path = inputs / name
        path.write_text(value)
        path.chmod(0o600)

    write("site.json", json.dumps(site))
    cert = Path(certifi.where()).read_text().split("-----BEGIN CERTIFICATE-----", 1)[1]
    cert = cert.split("-----END CERTIFICATE-----", 1)[0]
    write("mlflow-ca.crt", "-----BEGIN CERTIFICATE-----" + cert + "-----END CERTIFICATE-----\n")
    for role in production.ROLES:
        sql_user = "schema-owner" if role == "migrate" else "runtime-dml"
        values = {
            "ML_DATABASE_URL": f"postgresql+psycopg://{sql_user}:test@sql.example.test/ml",
            "ML_RABBITMQ_URL": "amqps://queue-user:test@broker.example.test/vhost",
            "ML_REDIS_URL": "rediss://worker:test@cache.example.test/0",
            "APP_IDENTITY_DATABASE_URL": f"postgresql+psycopg://identity-{role}:test@sql.example.test/ml",
            "APP_JWT_SECRET": "synthetic-fixture-" * 3,
        }
        private = {key: values[key] for key in production.REQUIRED[role]}
        if role in {"supervisor", "control"}:
            private["MLFLOW_TRACKING_TOKEN"] = "synthetic-writer"
        if role in {"control", "serving"}:
            private["ML_SERVING_MLFLOW_TOKEN"] = "synthetic-reader"
        write(role + ".json", json.dumps(private))

    return site, inputs, output, write


def test_actual_kustomize_production_preflight(site_inputs):
    site, inputs, output, _ = site_inputs
    status = production.prepare(inputs, output)
    assert status["offline"] == "PASSED"
    assert status["live_storage"] == status["admission_enforcement"] == "NOT_RUN"
    assert status["production_accepted"] is False
    assert status["migration"]["source_revision"] == site["revision"]
    assert status["migration"]["image"] == site["image"]
    assert status["migration"]["job"] in (output / "migration.yaml").read_text()
    documents = {
        (doc["kind"], doc["metadata"]["name"]): doc
        for phase in ("common", "migration", "workloads")
        for doc in yaml.safe_load_all((output / (phase + ".yaml")).read_text())
    }
    for path in output.iterdir():
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert stat.S_IMODE(output.stat().st_mode) == 0o700
    assert all(doc["metadata"]["namespace"] == site["namespace"] for doc in documents.values())
    assert not {"Namespace", "StorageClass", "PersistentVolumeClaim"} & {
        kind for kind, _ in documents
    }
    for name in production.ROLES:
        secret = documents["Secret", "ml-runtime-" + name]["data"]["runtime.json"]
        assert json.loads(base64.b64decode(secret)) == json.loads(
            (inputs / (name + ".json")).read_text()
        )
        assert documents["ServiceAccount", "ml-" + name]["automountServiceAccountToken"] is False
    config = documents["ConfigMap", "ml-runtime"]["data"]
    assert config["ML_SERVING_BACKEND"] == "kubernetes"
    assert config["ML_TRAINING_BACKEND"] == "pod"
    assert config["ML_TRACKING_URI"] == config["MLFLOW_TRACKING_URI"] == site["tracking_uri"]
    assert config["ML_SERVING_NAMESPACE"] == config["ML_TRAINING_NAMESPACE"] == site["namespace"]
    assert config["ML_RUNTIME_HOME_ROOT"] == "/tmp"
    assert "ML_EBM_QUALITY_POLICY_JSON" not in config
    assert not config.keys() & production.REQUIRED["management"]
    paths = {
        "management": {("raw-snapshots", False)},
        "relay": set(),
        "gateway": set(),
        "migrate": set(),
        "supervisor": {("datasets", True), ("executions", False)},
        "control": {("datasets", True), ("executions", False)},
        "ingestion-worker": {("raw-snapshots", False)},
        "dataset-build-worker": {
            ("raw-snapshots", True),
            ("datasets", False),
            ("executions/dataset-builder", False),
        },
    }
    for (kind, _), doc in documents.items():
        if kind not in {"Job", "Deployment"}:
            continue
        if kind == "Deployment":
            assert doc["spec"]["replicas"] == 1
            assert doc["spec"]["strategy"]["type"] == "Recreate"
        pod = doc["spec"]["template"]["spec"]
        assert pod["automountServiceAccountToken"] is False
        assert pod["securityContext"]["runAsNonRoot"]
        assert pod["securityContext"]["seccompProfile"] == {"type": "RuntimeDefault"}
        assert not pod.get("shareProcessNamespace")
        volumes = {volume["name"]: volume for volume in pod["volumes"]}
        for container in pod["initContainers"] + pod["containers"]:
            name = container["name"]
            init = name.startswith("prepare-")
            assert container["image"] == site["image"]
            assert container["resources"] == site["resources"]["init" if init else name]
            assert container["securityContext"] == {
                "allowPrivilegeEscalation": False,
                "readOnlyRootFilesystem": True,
                "capabilities": {"drop": ["ALL"]},
            }
            mounts = {mount["mountPath"]: mount for mount in container["volumeMounts"]}
            assert all(mount["name"] in volumes for mount in mounts.values())
            assert mounts["/run/private"].get("readOnly", False) is not init
            assert volumes[mounts["/run/private"]["name"]]["emptyDir"]["medium"] == "Memory"
            assert ("/projected/role" in mounts) is init
            assert ("/run/kubernetes" in mounts) == (name in {"control", "supervisor"})
            assert ("/app/var/artifacts" in mounts) == (name in {"control", "supervisor"})
            actual = set()
            for path, mount in mounts.items():
                if mount["name"] == "runtime":
                    assert path == "/app/var/" + mount["subPath"]
                    actual.add((mount["subPath"], mount.get("readOnly", False)))
                    assert volumes["runtime"]["persistentVolumeClaim"]["claimName"] == "ml-runtime"
            assert actual == (set() if init else paths[name])
    control, gateway = (
        documents["Deployment", "ml-" + role]["spec"]["template"]["spec"]
        for role in ("control", "gateway")
    )
    for pod, role in ((control, "control"), (gateway, "gateway")):
        assert [c["name"] for c in pod["containers"]] == [role]
        assert [c["name"] for c in pod["initContainers"]] == ["prepare-" + role]
        assert pod["serviceAccountName"] == "ml-" + role
    assert control["terminationGracePeriodSeconds"] == 360
    assert gateway["terminationGracePeriodSeconds"] == 45
    assert not any(v["name"].startswith("gateway-") for v in control["volumes"])
    assert {v["secret"]["secretName"] for v in gateway["volumes"] if "secret" in v} == {
        "ml-runtime-gateway"
    }
    assert not any("projected" in v or "persistentVolumeClaim" in v for v in gateway["volumes"])
    gateway_volumes = {v["name"]: v for v in gateway["volumes"]}
    assert gateway_volumes["gateway-tmp"]["emptyDir"] == {"sizeLimit": "256Mi"}
    assert gateway_volumes["gateway-private"]["emptyDir"] == {
        "sizeLimit": "2Mi",
        "medium": "Memory",
    }
    assert gateway["containers"][0]["args"] == [
        "uvicorn",
        "bootstrap.ml_gateway:create_app",
        "--factory",
        "--host",
        "0.0.0.0",
        "--port",
        "8001",
        "--limit-concurrency",
        "32",
        "--timeout-graceful-shutdown",
        "30",
    ]
    assert gateway["containers"][0]["readinessProbe"]["httpGet"] == {
        "path": "/health/ready",
        "port": 8001,
    }
    assert gateway["containers"][0]["livenessProbe"]["httpGet"] == {
        "path": "/health/live",
        "port": 8001,
    }
    control_env = {entry["name"]: entry for entry in control["containers"][0]["env"]}
    assert (
        control_env["ML_TRAINING_POD_UID"]["valueFrom"]["fieldRef"]["fieldPath"] == "metadata.uid"
    )
    assert (
        control_env["ML_TRAINING_POD_NAME"]["valueFrom"]["fieldRef"]["fieldPath"] == "metadata.name"
    )
    assert control_env["ML_TRAINING_CONTAINER"]["value"] == "control"
    assert {
        s["name"]
        for (kind, _), doc in documents.items()
        if kind == "RoleBinding"
        for s in doc["subjects"]
    } == {"ml-control", "ml-supervisor"}
    api_selector = documents["NetworkPolicy", "production-kubernetes-api"]["spec"]["podSelector"]
    assert api_selector == {
        "matchExpressions": [
            {
                "key": "app.kubernetes.io/name",
                "operator": "In",
                "values": ["ml-control", "ml-supervisor"],
            }
        ]
    }
    assert documents["Service", "ml-management"]["spec"]["ports"][0]["port"] == 8000
    service = documents["Service", "ml-gateway"]["spec"]
    assert service["ports"][0]["port"] == service["ports"][0]["targetPort"] == 8001
    assert service.get("type", "ClusterIP") == "ClusterIP"
    assert service["selector"] == {"app.kubernetes.io/name": "ml-gateway"}
    assert {
        name
        for (kind, name), doc in documents.items()
        if kind == "Deployment"
        and all(
            doc["spec"]["template"]["metadata"]["labels"].get(k) == v
            for k, v in service["selector"].items()
        )
    } == {"ml-gateway"}
    assert {"serving-controller-api", "training-supervisor-api"}.isdisjoint(
        name for kind, name in documents if kind == "NetworkPolicy"
    )
    assert len(list(yaml.safe_load_all((output / "migration.yaml").read_text()))) == 1
    assert all(
        doc["kind"] == "Deployment"
        for doc in yaml.safe_load_all((output / "workloads.yaml").read_text())
    )
    with pytest.raises(production.PreflightError, match="new private output"):
        production.prepare(inputs, output)


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        (("namespace", ""), "dedicated Production namespace"),
        (("namespace", "ml-k8s-storage-contracts"), "dedicated Production namespace"),
        (("context", "minikube"), "approved target context"),
        (("image", "example.test/runtime:latest"), "manifest digest"),
        (("revision", "a" * 40), "source commit is unavailable"),
        (("tracking_uri", "http://tracking.example.test:8443"), "private configuration"),
        (("context", "REPLACE_WITH_TARGET"), "Unresolved"),
        (("mongo_database", ""), "site configuration"),
    ],
)
def test_rejects_invalid_site_inputs(site_inputs, change, reason):
    site, inputs, output, write = site_inputs
    site[change[0]] = change[1]
    write("site.json", json.dumps(site))
    with pytest.raises(production.PreflightError, match=reason):
        production.prepare(inputs, output)
    assert not output.exists()


@pytest.mark.parametrize(
    "case", ["rwo", "missing-class", "no-ca", "unsafe-mode", "writer", "sql", "egress"]
)
def test_rejects_unqualified_contracts(site_inputs, case):
    site, inputs, output, write = site_inputs
    if case == "rwo":
        site["storage"]["mode"] = "ReadWriteOnce"
    elif case == "missing-class":
        site["storage"]["class"] = ""
    elif case == "no-ca":
        (inputs / "mlflow-ca.crt").unlink()
    elif case == "unsafe-mode":
        (inputs / "management.json").chmod(0o644)
    elif case == "writer":
        write("supervisor.json", json.dumps({"MLFLOW_TRACKING_TOKEN": "missing connections"}))
    elif case == "sql":
        write(
            "migrate.json",
            (inputs / "relay.json").read_text().split(', "ML_RABBITMQ_URL"')[0] + "}",
        )
    else:
        site["egress"]["sql"]["cidrs"] = ["0.0.0.0/0"]
    write("site.json", json.dumps(site))
    with pytest.raises((production.PreflightError, FileNotFoundError)):
        production.prepare(inputs, output)
    assert not output.exists()


def update_role(site_inputs, role, **settings):
    _, inputs, _, write = site_inputs
    name = role + ".json"
    config = json.loads((inputs / name).read_text())
    write(name, json.dumps({**config, **settings}))


def test_sql_authority_allows_distinct_principals_default_port_and_client_options(site_inputs):
    _, inputs, output, _ = site_inputs
    update_role(
        site_inputs,
        "migrate",
        ML_DATABASE_URL=(
            "postgresql+psycopg://schema-owner:fixture@SQL.EXAMPLE.TEST:5432/ml"
            "?sslmode=verify-full&connect_timeout=5&application_name=fixture-migrate"
        ),
    )
    assert production.prepare(inputs, output)["offline"] == "PASSED"


@pytest.mark.parametrize(
    ("destination", "reason"),
    [
        ("other.example.test/ml", "one approved application database endpoint"),
        ("sql.example.test:5433/ml", "one approved application database endpoint"),
        ("sql.example.test/other", "one approved application database endpoint"),
        ("sql.example.test,other.example.test/ml", "single PostgreSQL TCP endpoint"),
        ("sql.example.test/ml?host=other.example.test", "PostgreSQL destination overrides"),
        ("sql.example.test/ml?hostaddr=192.0.2.50", "PostgreSQL destination overrides"),
        ("sql.example.test/ml?port=5433", "PostgreSQL destination overrides"),
        ("sql.example.test/ml?dbname=other", "PostgreSQL destination overrides"),
        ("sql.example.test/ml?service=private-redirect", "PostgreSQL destination overrides"),
        ("sql.example.test/ml?user=runtime-dml", "PostgreSQL destination overrides"),
    ],
)
def test_sql_authority_rejects_unqualified_destinations(site_inputs, destination, reason):
    _, inputs, output, _ = site_inputs
    update_role(
        site_inputs,
        "migrate",
        ML_DATABASE_URL="postgresql+psycopg://schema-owner:fixture@" + destination,
    )
    with pytest.raises(production.PreflightError, match=reason):
        production.prepare(inputs, output)
    assert not output.exists()


def test_sql_authority_cli_never_displays_private_connection_values(
    site_inputs, monkeypatch, capsys
):
    _, inputs, output, _ = site_inputs
    update_role(
        site_inputs,
        "migrate",
        ML_DATABASE_URL="postgresql+psycopg://private-user:private-password@private-db.test/ml",
    )
    monkeypatch.setattr("sys.argv", ["preflight", "--input", str(inputs), "--output", str(output)])
    with pytest.raises(SystemExit) as error:
        production.main()
    assert error.value.code == 2
    result = capsys.readouterr()
    assert result.out == ""
    assert "one approved application database endpoint" in result.err
    assert "private-" not in result.err and "postgresql" not in result.err


@pytest.mark.parametrize("destination", ["other.example.test/vhost", "broker.example.test/other"])
def test_broker_authority_rejects_different_endpoint_or_vhost(site_inputs, destination):
    _, inputs, output, _ = site_inputs
    update_role(site_inputs, "relay", ML_RABBITMQ_URL="amqps://publisher:fixture@" + destination)
    with pytest.raises(
        production.PreflightError, match="same approved RabbitMQ endpoint and vhost"
    ):
        production.prepare(inputs, output)
    assert not output.exists()


def test_broker_authority_accepts_equivalent_vhost_and_separate_users(site_inputs):
    _, inputs, output, _ = site_inputs
    update_role(
        site_inputs, "relay", ML_RABBITMQ_URL="amqps://publisher:fixture@broker.example.test"
    )
    update_role(
        site_inputs,
        "supervisor",
        ML_RABBITMQ_URL="amqps://consumer:fixture@broker.example.test:5671/%2F?heartbeat=60",
    )
    assert production.prepare(inputs, output)["offline"] == "PASSED"


@pytest.mark.parametrize(
    ("endpoint", "effective_port"),
    [("/0", 6379), (":6379/0", 6379), (":6380/0", 6380), ("/0?port=6382", 6382)],
)
def test_redis_tls_policy_allows_effective_client_port(site_inputs, endpoint, effective_port):
    site, inputs, output, write = site_inputs
    url = "rediss://worker:fixture@cache.example.test" + endpoint
    update_role(site_inputs, "supervisor", ML_REDIS_URL=url)
    pool = Redis.from_url(url).connection_pool
    assert pool.connection_class(**pool.connection_kwargs).port == effective_port

    site["egress"]["redis"]["ports"] = [effective_port]
    write("site.json", json.dumps(site))
    assert production.prepare(inputs, output)["offline"] == "PASSED"
    policy = next(
        doc
        for doc in yaml.safe_load_all((output / "common.yaml").read_text())
        if doc["metadata"]["name"] == "production-supervisor"
    )
    redis_cidrs = site["egress"]["redis"]["cidrs"]
    (rule,) = [
        rule
        for rule in policy["spec"]["egress"]
        if [target["ipBlock"]["cidr"] for target in rule["to"] if "ipBlock" in target]
        == redis_cidrs
    ]
    assert rule["ports"] == [{"protocol": "TCP", "port": effective_port}]


def test_redis_tls_policy_rejects_6380_only_if_default_client_port_omitted(site_inputs):
    site, inputs, output, write = site_inputs
    site["egress"]["redis"]["ports"] = [6380]
    write("site.json", json.dumps(site))
    with pytest.raises(production.PreflightError, match="Egress omits a configured endpoint port"):
        production.prepare(inputs, output)
    assert not output.exists()


@pytest.mark.parametrize("case", ["adapter", "file_roots", "infrastructure"])
def test_preflight_rejects_misrendered_template(site_inputs, monkeypatch, case):
    _, inputs, output, _ = site_inputs
    rendered = list(yaml.safe_load_all(production.kubectl("kustomize", str(production.PROFILE))))
    if case in {"adapter", "file_roots"}:
        config = next(doc["data"] for doc in rendered if doc["metadata"]["name"] == "ml-runtime")
        if case == "file_roots":
            config["ML_INGESTION_FILE_ROOTS_JSON"] = '{"fixture":"/srv/unenrolled"}'
        else:
            config["ML_SERVING_BACKEND"] = "local"
        reason = "native release profile"
    else:
        rendered.append({"kind": "Deployment", "metadata": {"name": "postgres"}})
        reason = "Unexpected resource"
    monkeypatch.setattr(production, "kubectl", lambda *_: yaml.safe_dump_all(rendered))
    with pytest.raises(production.PreflightError, match=reason):
        production.prepare(inputs, output)
    assert not output.exists()


@pytest.mark.parametrize(
    ("case", "reason"),
    [
        ("missing-gateway", "Unexpected resource"),
        ("combined-pod", "Control must have an independent Pod template"),
        ("old-selector", "Service must select the independent Gateway"),
        ("wrong-port", "Service must select the independent Gateway"),
        ("control-account", "Gateway requires its dedicated ServiceAccount"),
        ("role-binding", "controller RoleBindings"),
        ("token", "Gateway volumes must contain only its role configuration"),
        ("pvc", "Gateway volumes must contain only its role configuration"),
        ("control-secret", "Gateway volumes must contain only its role configuration"),
        ("control-env", "Gateway environment must use its own runtime role"),
        ("missing-control-token", "Control must retain its projected Kubernetes API token"),
        ("missing-volume", "must mount only its role paths"),
    ],
)
def test_production_preflight_rejects_broken_separation(site_inputs, monkeypatch, case, reason):
    _, inputs, output, _ = site_inputs
    rendered = list(yaml.safe_load_all(production.kubectl("kustomize", str(production.PROFILE))))
    resources = {(doc["kind"], doc["metadata"]["name"]): doc for doc in rendered}
    gateway_deployment = resources["Deployment", "ml-gateway"]
    gateway = gateway_deployment["spec"]["template"]["spec"]
    control = resources["Deployment", "ml-control"]["spec"]["template"]["spec"]
    control_volumes = {volume["name"]: volume for volume in control["volumes"]}
    service = resources["Service", "ml-gateway"]["spec"]
    if case == "missing-gateway":
        rendered.remove(gateway_deployment)
    elif case == "combined-pod":
        control["containers"].append(gateway["containers"][0])
        control["volumes"].extend(v for v in gateway["volumes"] if v["name"].startswith("gateway-"))
    elif case == "old-selector":
        service["selector"]["app.kubernetes.io/name"] = "ml-control"
    elif case == "wrong-port":
        service["ports"][0]["targetPort"] = 8000
    elif case == "control-account":
        gateway["serviceAccountName"] = "ml-control"
    elif case == "role-binding":
        resources["RoleBinding", "ml-serving-controller"]["subjects"].append(
            {"kind": "ServiceAccount", "name": "ml-gateway"}
        )
    elif case == "token":
        gateway["volumes"].append(control_volumes["kubernetes-api"])
    elif case == "pvc":
        gateway["volumes"].append(control_volumes["runtime"])
    elif case == "control-secret":
        source = next(v for v in gateway["volumes"] if v["name"] == "gateway-source")
        source["secret"]["secretName"] = "ml-runtime-control"
    elif case == "control-env":
        gateway["containers"][0]["envFrom"].append({"secretRef": {"name": "ml-runtime-control"}})
    elif case == "missing-control-token":
        projected = control_volumes["kubernetes-api"]["projected"]
        projected["sources"] = [source for source in projected["sources"] if "configMap" in source]
    elif case == "missing-volume":
        gateway["containers"][0]["volumeMounts"][0]["name"] = "missing"
    monkeypatch.setattr(production, "kubectl", lambda *_: yaml.safe_dump_all(rendered))
    with pytest.raises(production.PreflightError, match=reason):
        production.prepare(inputs, output)
    assert not output.exists()


@pytest.mark.parametrize("invalid", [False, True])
def test_live_storage_inspection_is_read_only_and_checks_claim_uid(
    site_inputs, monkeypatch, invalid
):
    site, _, _, _ = site_inputs
    storage = site["storage"]
    replies = {
        "namespace": {"metadata": {}, "status": {"phase": "Active"}},
        "storageclass": {"provisioner": storage["driver"], "reclaimPolicy": "Retain"},
        "pvc": {
            "metadata": {"uid": "bound-pvc"},
            "spec": {
                "storageClassName": storage["class"],
                "accessModes": ["ReadWriteMany"],
                "volumeName": "synthetic-volume",
                "resources": {"requests": {"storage": "64Gi"}},
            },
            "status": {
                "phase": "Bound",
                "accessModes": ["ReadWriteMany"],
                "capacity": {"storage": "64Gi"},
            },
        },
        "pv": {
            "metadata": {},
            "spec": {
                "accessModes": ["ReadWriteMany"],
                "storageClassName": storage["class"],
                "persistentVolumeReclaimPolicy": "Retain",
                "csi": {"driver": storage["driver"]},
                "claimRef": {
                    "namespace": site["namespace"],
                    "name": "ml-runtime",
                    "uid": "another-pvc" if invalid else "bound-pvc",
                },
            },
            "status": {"phase": "Bound"},
        },
    }

    def read(*arguments):
        ctx, namespace, operation, kind, *_ = arguments
        assert ctx == "--context=" + site["context"]
        assert namespace == "--namespace=" + site["namespace"]
        assert operation == "get"
        return json.dumps(replies[kind])

    monkeypatch.setattr(production, "kubectl", read)
    with pytest.raises(production.PreflightError, match="does not match the approved target"):
        production.live_preflight(site, "different-context")
    if invalid:
        with pytest.raises(production.PreflightError, match="does not match the enrolled claim"):
            production.live_preflight(site, site["context"])
    else:
        assert production.live_preflight(site, site["context"]) == "BOUND_CSI_CONTRACT_MATCHED"


def test_fixed_serving_resources_are_an_explicit_profile_input(serving_deployment):
    from src.infrastructure.deployment.kubernetes_serving import KubernetesServingExecutor

    executor = KubernetesServingExecutor(None, "serving-fixture", "registry.example.test/app")
    template = executor.resources(serving_deployment)["deployments"]["spec"]["template"]["spec"]
    for container in template["initContainers"] + template["containers"]:
        assert container["resources"] == production.SERVING_RESOURCES
    assert all("persistentVolumeClaim" not in volume for volume in template["volumes"])


def test_ca_file_cannot_publish_private_keys_as_a_configmap(site_inputs):
    _, inputs, output, write = site_inputs
    write(
        "mlflow-ca.crt",
        (inputs / "mlflow-ca.crt").read_text()
        + "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----\n",
    )
    with pytest.raises(production.PreflightError, match="certificates only"):
        production.prepare(inputs, output)
    assert not output.exists()


def test_generated_role_secret_preserves_utf8_and_runtime_size_limit():
    value = {"MLFLOW_TRACKING_TOKEN": "é" * 8000}
    secret = production.role_secret("supervisor", value, "fixture")
    payload = base64.b64decode(secret["data"]["runtime.json"])
    assert json.loads(payload) == value
    assert len(payload) < 17_000
    with pytest.raises(production.PreflightError, match="runtime size limit"):
        production.role_secret("supervisor", {"MLFLOW_TRACKING_TOKEN": "é" * 32768}, "fixture")


def test_role_network_policy_enrolls_only_expected_paths(site_inputs):
    site, inputs, output, write = site_inputs
    production.prepare(inputs, output)
    policies = {
        doc["metadata"]["name"]: doc["spec"]
        for doc in yaml.safe_load_all((output / "common.yaml").read_text())
        if doc["kind"] == "NetworkPolicy"
    }
    roles = {
        "migrate": {"sql"},
        "management": {"sql"},
        "relay": {"sql", "rabbitmq"},
        "supervisor": {"sql", "rabbitmq", "redis", "mlflow"},
        "control": {"sql", "mlflow"},
        "gateway": {"sql"},
        "ingestion-worker": {"sql"},
        "dataset-build-worker": {"sql"},
        "serving": {"sql", "mlflow"},
    }
    assert set(policies) == {"production-" + r for r in roles} | {
        "production-default-deny",
        "production-kubernetes-api",
    }
    assert policies["production-default-deny"] == {
        "podSelector": {},
        "policyTypes": ["Ingress", "Egress"],
    }
    dependencies = {cfg["cidrs"][0]: key for key, cfg in site["egress"].items() if "cidrs" in cfg}
    for role, expected in roles.items():
        rules = policies["production-" + role]
        dns, *egress = rules["egress"]
        assert dns["ports"] == [{"protocol": p, "port": 53} for p in ("TCP", "UDP")]
        assert "namespaceSelector" in dns["to"][0] and "podSelector" in dns["to"][0]
        actual = {
            dependencies[peer["ipBlock"]["cidr"]]
            for rule in egress
            for peer in rule["to"]
            if "ipBlock" in peer
        }
        assert actual == expected
        if role in {"control", "gateway"}:
            assert egress[-1] == {
                "to": [
                    {
                        "podSelector": {
                            "matchLabels": {
                                "app.kubernetes.io/part-of": "ml-system",
                                "ml-system/stage": "serving",
                            }
                        }
                    }
                ],
                "ports": [{"protocol": "TCP", "port": 8001}],
            }
        if role in {"management", "gateway"}:
            assert rules["ingress"][0]["ports"] == [
                {"protocol": "TCP", "port": 8000 if role == "management" else 8001}
            ]
            assert rules["ingress"][0]["from"][0]["namespaceSelector"] == {
                "matchLabels": {"kubernetes.io/metadata.name": "example-ingress"}
            }
        elif role != "serving":
            assert rules["ingress"] == []
    assert policies["production-serving"]["ingress"] == [
        {
            "from": [
                {"podSelector": {"matchLabels": {"app.kubernetes.io/name": "ml-" + role}}}
                for role in ("control", "gateway")
            ],
            "ports": [{"protocol": "TCP", "port": 8001}],
        }
    ]


@pytest.mark.parametrize(
    "case,reason",
    [
        ("old-template", "cannot inherit shared"),
        ("missing-ingress", "Invalid site ingress"),
        ("wildcard-cidr", "Unrestricted network"),
        ("missing-dns", "Invalid site network"),
        ("all-pods", "explicit Pod labels"),
        ("optional-enabled-in-base", "native release profile"),
        ("unknown-role", "Invalid network egress"),
        ("bad-admission", "approved retained immutable"),
        ("bad-migration", "migration execution ID"),
    ],
)
def test_production_security_preflight_rejects_invalid_enrollment(
    site_inputs, monkeypatch, case, reason
):
    site, inputs, output, write = site_inputs
    if case == "old-template":
        rendered = list(
            yaml.safe_load_all(production.kubectl("kustomize", str(production.PROFILE)))
        )
        rendered.append({"kind": "NetworkPolicy", "metadata": {"name": "namespace-boundary"}})
        monkeypatch.setattr(production, "kubectl", lambda *_: yaml.safe_dump_all(rendered))
    elif case == "missing-ingress":
        del site["network"]["ingress"]["gateway"]
    elif case == "wildcard-cidr":
        site["egress"]["sql"]["cidrs"] = ["0.0.0.0/1", "128.0.0.0/1"]
    elif case == "missing-dns":
        del site["network"]["dns"]
    elif case == "all-pods":
        site["network"]["dns"]["pods"][0]["labels"] = {}
    elif case == "optional-enabled-in-base":
        rendered = list(
            yaml.safe_load_all(production.kubectl("kustomize", str(production.PROFILE)))
        )
        next(doc for doc in rendered if doc["metadata"]["name"] == "ml-runtime")["data"][
            "ML_DATABRICKS_ENABLED"
        ] = "true"
        monkeypatch.setattr(production, "kubectl", lambda *_: yaml.safe_dump_all(rendered))
    elif case == "unknown-role":
        site["egress"]["arbitrary"] = {"cidrs": ["192.0.2.19/32"], "ports": [443]}
    elif case == "bad-admission":
        site["admission"]["images"] = ["other.example.test/ml/runtime@sha256:" + "a" * 64]
    elif case == "bad-migration":
        site["migration_execution"] = "1"
    write("site.json", json.dumps(site))
    with pytest.raises(production.PreflightError, match=reason):
        production.prepare(inputs, output)
    assert not output.exists()


@pytest.mark.parametrize("enabled", [{"management"}, {"gateway"}, {"management", "gateway"}])
def test_selective_ha_is_independent_and_preserves_other_singletons(site_inputs, enabled):
    site, inputs, output, write = site_inputs
    site["ha"] = {role: 2 for role in enabled}
    write("site.json", json.dumps(site))
    production.prepare(inputs, output)
    workloads = list(yaml.safe_load_all((output / "workloads.yaml").read_text()))
    common = list(yaml.safe_load_all((output / "common.yaml").read_text()))
    budgets = {
        doc["metadata"]["name"]: doc["spec"]
        for doc in common
        if doc["kind"] == "PodDisruptionBudget"
    }
    assert budgets.keys() == {"ml-" + role for role in enabled}
    for resource in workloads:
        name, spec = resource["metadata"]["name"], resource["spec"]
        pod = spec["template"]["spec"]
        if name not in budgets:
            assert (spec["replicas"], spec["strategy"]) == (1, {"type": "Recreate"})
            assert "topologySpreadConstraints" not in pod
            continue
        assert spec["replicas"] == 2
        assert spec["strategy"] == {
            "type": "RollingUpdate",
            "rollingUpdate": {"maxUnavailable": 0, "maxSurge": 1},
        }
        assert spec["minReadySeconds"] == 10
        assert spec["progressDeadlineSeconds"] == 600
        assert budgets[name] == {
            "minAvailable": 1,
            "selector": {"matchLabels": {"app.kubernetes.io/name": name}},
        }
        assert pod["topologySpreadConstraints"] == [
            {
                "maxSkew": 1,
                "minDomains": 2,
                "topologyKey": "kubernetes.io/hostname",
                "whenUnsatisfiable": "DoNotSchedule",
                "nodeTaintsPolicy": "Honor",
                "labelSelector": budgets[name]["selector"],
            }
        ]
        if name == "ml-gateway":
            assert not any("projected" in v or "persistentVolumeClaim" in v for v in pod["volumes"])


@pytest.mark.parametrize(
    "ha", [{"control": 2}, {"supervisor": 2}, {"gateway": 3}, {"management": True}]
)
def test_preflight_rejects_invalid_replica_enrollment(site_inputs, ha):
    site, inputs, output, write = site_inputs
    site["ha"] = ha
    write("site.json", json.dumps(site))
    with pytest.raises(production.PreflightError, match="HA accepts one or two replicas"):
        production.prepare(inputs, output)


@pytest.mark.parametrize(
    "case",
    [
        "ok",
        "failed",
        "historical",
        "wrong-image",
        "wrong-command",
        "wrong-revision",
        "wrong-schema",
    ],
)
def test_release_migration_requires_exact_job_pod_image_and_schema(site_inputs, monkeypatch, case):
    site, inputs, output, _ = site_inputs
    plan = production.prepare(inputs, output)
    schema, name = plan["migration"]["expected_schema"], plan["migration"]["job"]
    image = plan["migration"]["image"]
    uid = "cb326d4a-e953-4c17-808e-0a0407a546aa"
    annotations = {"ml-system/release": site["revision"], "ml-system/schema": schema}
    job = {
        "metadata": {
            "namespace": site["namespace"],
            "uid": uid,
            "name": name,
            "annotations": annotations.copy(),
        },
        "status": {"succeeded": 1, "conditions": [{"type": "Complete", "status": "True"}]},
    }
    pod = {
        "metadata": {
            "namespace": site["namespace"],
            "uid": "pod-uid",
            "annotations": annotations.copy(),
            "ownerReferences": [{"uid": uid, "name": name, "kind": "Job", "controller": True}],
        },
        "spec": yaml.safe_load((output / "migration.yaml").read_text())["spec"]["template"]["spec"],
        "status": {
            "phase": "Succeeded",
            "initContainerStatuses": [
                {
                    "name": "prepare-migrate",
                    "imageID": image,
                    "state": {"terminated": {"exitCode": 0}},
                }
            ],
            "containerStatuses": [
                {"name": "migrate", "imageID": image, "state": {"terminated": {"exitCode": 0}}}
            ],
        },
    }
    if case == "failed":
        job["status"] = {"failed": 1, "conditions": [{"type": "Failed", "status": "True"}]}
    if case == "historical":
        job["metadata"]["uid"] = "old-uid"
    if case == "wrong-image":
        pod["status"]["containerStatuses"][0]["imageID"] = (
            image.rsplit("@", 1)[0] + "@sha256:" + "9" * 64
        )
    if case == "wrong-command":
        pod["spec"]["containers"][0]["args"] = ["python", "--version"]
    if case == "wrong-revision":
        job["metadata"]["annotations"]["ml-system/release"] = "f" * 40
    if case == "wrong-schema":
        schema = "old-schema"
    calls = []

    def read_only(*args):
        calls.append(args)
        assert args[:5] == ("--context", site["context"], "-n", site["namespace"], "get")
        return json.dumps(job if args[5] == "job" else {"items": [pod]})

    monkeypatch.setattr(production, "kubectl", read_only)
    if case == "ok":
        result = production.verify_migration(output, site["context"], uid, schema)
        assert result["job_uid"] == uid and result["schema"] == schema
        assert calls[0][5:7] == ("job", name)
        assert calls[1][5:8] == ("pods", "-l", f"batch.kubernetes.io/controller-uid={uid}")
    else:
        with pytest.raises(production.PreflightError):
            production.verify_migration(output, site["context"], uid, schema)


def test_new_migration_attempt_has_distinct_name_with_same_release_identity(site_inputs):
    site, inputs, output, write = site_inputs
    first = production.prepare(inputs, output)["migration"]
    site["migration_execution"] = "syntheticattempt02"
    write("site.json", json.dumps(site))
    second = production.prepare(inputs, output.with_name("second-output"))["migration"]
    assert first.pop("job") != second.pop("job")
    assert first == second


def site_documents(output, stage):
    return {
        doc["metadata"]["name"]: doc
        for doc in yaml.safe_load_all((output / (stage + ".yaml")).read_text())
    }


def enroll_sources(site_inputs, *, oauth=True, catalog=True):
    site, _, _, write = site_inputs
    template = {
        "connection_ref": "extraction",
        "table": ["synthetic", "fdc", "traces"],
        "delta_version": 128,
        "projection": [{"name": "signal", "type": "float"}],
        "predicates": [{"column": "signal", "operator": "ge", "value": 0}],
    }
    source_policy = {
        "contract": "databricks-access-v1",
        "grants": [
            {
                "tenant_id": "tenant-a",
                "manager_ids": ["source-manager"],
                "actor_ids": ["scientist"],
                "template": template,
                "table_scope": ["synthetic", "fdc"],
                "limits": ExtractionLimits().to_dict(),
            }
        ],
    }
    catalog_policy = {
        "contract": "databricks-discovery-v1",
        "grants": [
            {
                "tenant_id": "tenant-a",
                "actor_ids": ["discoverer"],
                "connection_ref": "discovery",
                "table_scope": ["synthetic", "fdc", "traces"],
                "columns": ["signal"],
            }
        ],
    }
    site["enrollment"] = {}
    for scope, alias, network, token, cidr, policy in (
        ("source", "extraction", "source", "DATABRICKS_TOKEN", "203.0.113.4/32", source_policy),
        (
            "catalog",
            "discovery",
            "discovery",
            "ML_DISCOVERY_DATABRICKS_TOKEN",
            "203.0.113.5/32",
            catalog_policy,
        ),
    ):
        if scope == "catalog" and not catalog:
            continue
        connection = {
            "server_hostname": "dbc-synthetic.cloud.databricks.com",
            "http_path": "/sql/1.0/warehouses/abcd",
        }
        if oauth:
            connection.update(
                client_id="client-" + alias,
                client_secret_file=f"/run/private/config/{scope}/oauth-secret",
            )
        else:
            connection["access_token_env"] = token
        site["enrollment"][scope] = {
            "connections": f"{scope}-connections.json",
            "policy": f"{scope}-policy.json",
            "credential": f"{scope}.secret",
            "approval": f"ticket-{scope}",
        }
        site["egress"][network] = {"cidrs": [cidr], "ports": [443]}
        write(f"{scope}-connections.json", json.dumps({alias: connection}))
        write(f"{scope}-policy.json", json.dumps(policy))
        write(f"{scope}.secret", f"synthetic-{alias}-credential\n")
    site["enrollment"]["ebm"] = {"policy": "quality.json", "approval": "quality-review-7"}
    write(
        "quality.json",
        json.dumps(
            {
                "policy_version": "synthetic-v2",
                "max_anchor_loss": 0.1,
                "minimum_lot_correlation": 0.8,
                "minimum_lots": 3,
            }
        ),
    )
    write("site.json", json.dumps(site))
    return template


@pytest.mark.parametrize(("oauth", "catalog"), [(True, True), (False, True), (True, False)])
def test_enrolled_sources_project_credentials_and_egress_by_role(site_inputs, oauth, catalog):
    site, inputs, output, _ = site_inputs
    template = enroll_sources(site_inputs, oauth=oauth, catalog=catalog)
    result = production.prepare(inputs, output)
    assert result["enrollment"]["ebm"]["policy_version"] == "synthetic-v2"
    common = list(yaml.safe_load_all((output / "common.yaml").read_text()))
    objects = {(doc["kind"], doc["metadata"]["name"]): doc for doc in common}
    secrets = {name: doc for (kind, name), doc in objects.items() if kind == "Secret"}
    pods = {
        key: doc["spec"]["template"]["spec"]
        for key, doc in site_documents(output, "workloads").items()
    }
    for name, pod in pods.items():
        role = name.removeprefix("ml-")
        carrier = {
            "management": {"site-source", "site-catalog"} if catalog else {"site-source"},
            "ingestion-worker": {"site-source"},
        }.get(role, set())
        volumes = {v["name"]: v["secret"] for v in pod["volumes"] if v["name"].startswith("site-")}
        assert volumes.keys() == carrier
        for volume, projected in volumes.items():
            secret = secrets[projected["secretName"]]
            assert secret["immutable"] is True
            assert projected["defaultMode"] == 0o440
            assert all(i["key"] != "access-token" for i in projected["items"])
            is_credential_role = role == "ingestion-worker" or volume == "site-catalog"
            assert (
                ("oauth-secret" if oauth else "access-token") in secret["data"]
                if (is_credential_role)
                else secret["data"].keys() == {"connections.json", "policy.json"}
            )
            assert {"name": volume, "mountPath": "/projected/" + volume, "readOnly": True} in (
                pod["initContainers"][0]["volumeMounts"]
            )
        app = pod["containers"][0]
        assert not any(m["name"].startswith("site-") for m in app["volumeMounts"])
        env = {e["name"]: e for e in app["env"]}
        assert ("DATABRICKS_TOKEN" in env) == (not oauth and role == "ingestion-worker")
        assert ("ML_DISCOVERY_DATABRICKS_TOKEN" in env) == (
            catalog and not oauth and role == "management"
        )
        if not oauth:
            for token in {"DATABRICKS_TOKEN", "ML_DISCOVERY_DATABRICKS_TOKEN"} & env.keys():
                ref = env[token]["valueFrom"]["secretKeyRef"]
                assert ref["key"] == "access-token" and ref["name"] in secrets
        assert ("ML_EBM_QUALITY_POLICY_JSON" in env) == (role == "management")
        assert "ML_DATABRICKS_SOURCES_FILE" not in env
        assert ("ML_DATABRICKS_REQUIRE_RUNTIME_CONTRACT" in env) == (
            role in {"management", "ingestion-worker"}
        )
        assert ("ML_DATABRICKS_ENABLED" in env) == (role in {"management", "ingestion-worker"})
        assert ("ML_CATALOG_ENABLED" in env) == (catalog and role == "management")
        net = objects["NetworkPolicy", "production-" + role]["spec"]["egress"]
        observed_cidrs = {
            peer["ipBlock"]["cidr"] for rule in net for peer in rule["to"] if "ipBlock" in peer
        }
        assert ("203.0.113.4/32" in observed_cidrs) == (role == "ingestion-worker")
        assert ("203.0.113.5/32" in observed_cidrs) == (catalog and role == "management")
    assert objects["ConfigMap", "ml-runtime"]["data"]["ML_INGESTION_FILE_ROOTS_JSON"] == "{}"
    selected = production.site_enrollment(inputs, site["enrollment"])
    source = selected["source"]
    policy = json.loads(source["files"]["policy.json"])
    source_approval = DatabricksSourceApproval(
        {"extraction": source["connection"]}, {}, lambda: policy
    )
    manager = Actor("tenant-a", "source-manager", frozenset())
    unlisted = Actor("tenant-a", "unlisted", frozenset())
    assert source_approval.connections(manager) == ["extraction"]
    assert source_approval.connections(unlisted) == []
    definition = source_approval.create(
        manager, "trace", "v1", template, ExtractionLimits(), ("scientist",)
    )
    assert json.loads(definition.configuration_json)["template"]["delta_version"] == 128
    source_approval.execution(definition, "scientist")
    with pytest.raises(Forbidden):
        source_approval.execution(definition, "unlisted")
    if catalog:
        connections = parse_connections(
            json.loads(selected["catalog"]["files"]["connections.json"])
        )
        policy = json.loads(selected["catalog"]["files"]["policy.json"])
        discovery = DatabricksDiscoveryPolicy(connections, lambda: policy)
        assert discovery.connections(Actor("tenant-a", "discoverer", frozenset())) == ["discovery"]
        assert discovery.connections(unlisted) == []


@pytest.mark.parametrize(
    "defect",
    [
        "missing-credential",
        "legacy-templates",
        "unknown-field",
        "duplicate-key",
        "escaped-reference",
        "symlink",
        "same-file",
        "references-other-connection",
        "shared-identity",
        "shared-credential",
        "invalid-policy",
        "missing-policy",
        "wide-egress",
        "additive-egress",
        "unexpected-port",
    ],
)
def test_site_enrollment_rejects_invalid_inputs_without_output(site_inputs, defect):
    site, inputs, output, write = site_inputs
    enroll_sources(site_inputs)
    if defect == "missing-credential":
        (inputs / "source.secret").unlink()
    elif defect == "legacy-templates":
        site["enrollment"]["source"]["templates"] = "legacy-templates.json"
        write("legacy-templates.json", "{}")
    elif defect == "unknown-field":
        site["enrollment"]["source"]["env"] = {}
    elif defect == "duplicate-key":
        write("source-policy.json", '{"contract":"databricks-access-v1","grants":[],"grants":[]}')
    elif defect == "escaped-reference":
        site["enrollment"]["source"]["credential"] = "../source.secret"
    elif defect == "symlink":
        (inputs / "source.secret").unlink()
        (inputs / "source.secret").symlink_to("catalog.secret")
    elif defect == "same-file":
        site["enrollment"]["catalog"]["credential"] = "source.secret"
    elif defect == "references-other-connection":
        path = inputs / "source-policy.json"
        write(path.name, path.read_text().replace('"extraction"', '"outside"'))
    elif defect == "shared-identity":
        path = inputs / "catalog-connections.json"
        write(path.name, path.read_text().replace("client-discovery", "client-extraction"))
    elif defect == "shared-credential":
        write("catalog.secret", (inputs / "source.secret").read_text())
    elif defect == "invalid-policy":
        write("quality.json", '{"policy_version":"ebm-unqualified-v1"}')
    elif defect == "missing-policy":
        (inputs / "quality.json").unlink()
    elif defect == "wide-egress":
        site["egress"]["source"]["cidrs"] = ["0.0.0.0/0"]
    elif defect == "additive-egress":
        site["egress"]["source"]["cidrs"] = ["0.0.0.0/1"]
        site["egress"]["sql"] = {"cidrs": ["128.0.0.0/1"], "ports": [443]}
        for role in production.ROLES:
            path = inputs / (role + ".json")
            write(path.name, path.read_text().replace("sql.example.test/", "sql.example.test:443/"))
    elif defect == "unexpected-port":
        site["egress"]["discovery"]["ports"].append(80)
    write("site.json", json.dumps(site))
    expected_error = "unrestricted HTTPS egress" if defect == "additive-egress" else None
    with pytest.raises((OSError, ValueError), match=expected_error):
        production.prepare(inputs, output)
    assert not output.exists()


def web_candidate(site_inputs, *, provenance=True, bundle_prefix="/mgmt"):
    site, inputs, backend, write = site_inputs
    site["enrollment"] = {
        "frontend": {
            "origin": "https://ml.example.test",
            "ingress": {"cidrs": ["198.51.100.15/32"]},
            "resources": site["resources"]["management"],
            "approval": "ingress-review-7",
            "exporter_image": "registry.example.test/ml/contract-export@sha256:" + "b" * 64,
        }
    }
    site["network"]["ingress"] = {}
    write("site.json", json.dumps(site))
    production.prepare(inputs, backend)
    mgmt_url = "http://loopback.test:18080/mgmt"
    gateway_url = "http://loopback.test:18080/gateway"
    evidence = _write_provenance(
        inputs / "evidence.json",
        mgmt_url=mgmt_url,
        pred_url=gateway_url,
        evidence_type="release-image-inspect",
        checked_out=site["revision"],
        mgmt_rev=site["revision"],
        pred_rev=site["revision"],
        mgmt_img=site["image"],
        mgmt_built_img=site["image"],
        pred_img=site["image"],
        pred_built_img=site["image"],
        image_type="registry_image_digest",
        evidence_source="oci-label-and-etc-revision",
        extra_service_fields={
            "oci_revision_label": site["revision"],
            "etc_source_revision": site["revision"],
        },
    )
    backend_digest = production.plan_digest(production.plan_files(backend))
    observation = _write_kubernetes_observation(
        inputs / "backend-observation.json",
        evidence,
        revision=site["revision"],
        image=site["image"],
        plan_digest=backend_digest,
        exporter_image=site["enrollment"]["frontend"]["exporter_image"],
    )
    mgmt_doc = _minimal_openapi("management")
    gateway_doc = _minimal_openapi("prediction-gateway")
    mgmt_doc["servers"] = [{"url": bundle_prefix}]
    gateway_doc["servers"] = [{"url": "/gateway"}]
    transport = _mock_transport(
        _standard_routes(
            mgmt_base=mgmt_url,
            pred_base=gateway_url,
            mgmt_openapi_url="/mgmt/openapi.json",
            pred_openapi_url="/gateway/openapi.json",
            mgmt_spec=mgmt_doc,
            pred_spec=gateway_doc,
        )
    )
    bundle = backend.parent / "contracts"
    export_contracts(
        management_url=mgmt_url,
        prediction_url=gateway_url,
        output_dir=bundle,
        profile="k8s-production" if provenance else "ci-loopback-dev",
        provenance_file=evidence,
        kubernetes_observation=observation if provenance else None,
        require_verified_provenance=provenance,
        trusted_ci_run_id="123456" if provenance else None,
        transport=transport,
    )
    approval = {
        "approval": "release-review-11",
        "backend_plan_digest": backend_digest,
        "contract_manifest_digest": production.sha256((bundle / "manifest.json").read_bytes()),
        "image": "registry.example.test/ml/web@sha256:" + "c" * 64,
        "exporter_image": site["enrollment"]["frontend"]["exporter_image"],
    }
    write("frontend-release.json", json.dumps(approval))
    return bundle, approval


@pytest.mark.parametrize("umask", [0o022, 0o077], ids=["umask-0022", "umask-0077"])
def test_frontend_release_derives_a_new_complete_plan(site_inputs, umask):
    _, inputs, backend, _ = site_inputs
    previous_umask = os.umask(umask)
    try:
        bundle, approval = web_candidate(site_inputs)
    finally:
        os.umask(previous_umask)
    assert stat.S_IMODE(bundle.stat().st_mode) == 0o700
    assert bundle.stat().st_uid == os.geteuid()
    assert {member.name for member in bundle.iterdir()} == production.BUNDLE_FILES
    for member in bundle.iterdir():
        info = member.stat()
        assert stat.S_IMODE(info.st_mode) == 0o600
        assert info.st_uid == os.geteuid() and info.st_nlink == 1
    old = production.plan_files(backend)
    assert "ml-frontend" not in acceptance.prepared_workloads(old)
    final = backend.parent / "frontend"
    result = production.prepare(inputs, final, backend_plan=backend, contracts=bundle)
    files = production.plan_files(final)
    assert old == production.plan_files(backend)
    assert files["migration.yaml"] == old["migration.yaml"]
    assert result["frontend"]["backend_plan_digest"] == approval["backend_plan_digest"]
    assert result["frontend"]["contract_observation_digest"] == production.sha256(
        (inputs / "backend-observation.json").read_bytes()
    )
    assert result["frontend"]["contract_manifest_digest"] == approval["contract_manifest_digest"]
    assert production.plan_digest(files) != production.plan_digest(old)
    workloads = acceptance.prepared_workloads(files)
    assert workloads.keys() == production.WORKLOADS | {"ml-frontend"}
    assert acceptance.service_ports(workloads)["ml-frontend"] == 8080
    for role, prefix in (("management", "/mgmt"), ("gateway", "/gateway")):
        pod = workloads["ml-" + role]["template"]["spec"]
        assert pod["containers"][0]["args"][-3:] == ["--root-path", prefix, "--no-proxy-headers"]
    web = workloads["ml-frontend"]["template"]["spec"]
    assert web["automountServiceAccountToken"] is False
    assert web["securityContext"]["runAsUser"] == 101
    assert web["securityContext"]["runAsNonRoot"] is True
    assert web["securityContext"]["seccompProfile"]["type"] == "RuntimeDefault"
    (container,) = web["containers"]
    assert container["image"] == approval["image"]
    assert {"name": "ML_PREDICTION_UPSTREAM", "value": "ml-gateway:8001"} in container["env"]
    assert container["securityContext"] == {
        "allowPrivilegeEscalation": False,
        "readOnlyRootFilesystem": True,
        "capabilities": {"drop": ["ALL"]},
    }
    assert web["volumes"] == [{"name": "tmp", "emptyDir": {"sizeLimit": "64Mi"}}]
    acceptance.pod_contract(web, web)
    common = {
        (doc["kind"], doc["metadata"]["name"]): doc
        for doc in yaml.safe_load_all(files["common.yaml"])
    }
    assert common["Service", "ml-frontend"]["spec"]["type"] == "ClusterIP"
    network = common["NetworkPolicy", "production-frontend"]["spec"]
    assert [rule["ports"][0]["port"] for rule in network["egress"]] == [53, 8000, 8001]
    assert network["ingress"][0]["from"] == [{"ipBlock": {"cidr": "198.51.100.15/32"}}]
    for role in ("management", "gateway"):
        api = common["NetworkPolicy", "production-" + role]["spec"]
        assert api["ingress"][0]["from"] == [
            {"podSelector": {"matchLabels": {production.APP_NAME: "ml-frontend"}}}
        ]
    changed = dict(files)
    docs = list(yaml.safe_load_all(changed["workloads.yaml"]))
    web_doc = next(doc for doc in docs if doc["metadata"]["name"] == "ml-frontend")
    web_doc["spec"]["template"]["spec"]["containers"][0]["env"].clear()
    changed["workloads.yaml"] = yaml.safe_dump_all(docs).encode()
    with pytest.raises(production.PreflightError, match="frontend declarations differ"):
        acceptance.prepared_workloads(changed)


@pytest.mark.parametrize(
    "defect",
    [
        "unverified",
        "wrong-prefix",
        "contract-tampered",
        "backend-tampered",
        "wrong-approval",
    ],
)
def test_frontend_release_rejects_unbound_evidence(site_inputs, defect):
    _, inputs, backend, write = site_inputs
    bundle, approval = web_candidate(
        site_inputs,
        provenance=(defect != "unverified"),
        bundle_prefix="/" if defect == "wrong-prefix" else "/mgmt",
    )
    if defect == "contract-tampered":
        path = bundle / "prediction.openapi.json"
        path.write_bytes(path.read_bytes() + b" ")
    elif defect == "backend-tampered":
        path = backend / "common.yaml"
        path.write_bytes(path.read_bytes() + b" ")
    elif defect == "wrong-approval":
        approval["exporter_image"] = approval["image"]
        write("frontend-release.json", json.dumps(approval))
    final = backend.parent / "frontend"
    with pytest.raises(production.PreflightError):
        production.prepare(inputs, final, backend_plan=backend, contracts=bundle)
    assert not final.exists()


@pytest.mark.parametrize("change", ["approved-ingress", "catalog-enabled"])
def test_frontend_rejects_export_from_another_plan_of_the_same_backend_release(site_inputs, change):
    site, inputs, backend, write = site_inputs
    bundle, approval = web_candidate(site_inputs)
    if change == "catalog-enabled":
        web = site["enrollment"]["frontend"]
        enroll_sources(site_inputs)
        site["enrollment"] = {"frontend": web, "catalog": site["enrollment"]["catalog"]}
        del site["egress"]["source"]
    else:
        site["enrollment"]["frontend"]["ingress"] = {"cidrs": ["198.51.100.16/32"]}
    write("site.json", json.dumps(site))
    other = backend.parent / "another-backend"
    production.prepare(inputs, other)
    approval["backend_plan_digest"] = production.plan_digest(production.plan_files(other))
    write("frontend-release.json", json.dumps(approval))
    final = backend.parent / "frontend"
    with pytest.raises(production.PreflightError, match="Contract export observation"):
        production.prepare(inputs, final, backend_plan=other, contracts=bundle)
    assert not final.exists()


@pytest.mark.parametrize("field", ["backend_plan_digest", "exporter_image", "missing"])
def test_frontend_requires_plan_bound_manifest_even_when_approval_matches_bytes(site_inputs, field):
    _, inputs, backend, write = site_inputs
    bundle, approval = web_candidate(site_inputs)
    manifest_path = bundle / "manifest.json"
    manifest = json.loads(manifest_path.read_bytes())
    if field == "missing":
        del manifest["kubernetes"]
    else:
        manifest["kubernetes"][field] = (
            "sha256:" + "f" * 64
            if field == "backend_plan_digest"
            else "registry.example.test/ml/exporter@sha256:" + "f" * 64
        )
    manifest_path.write_text(json.dumps(manifest))
    approval["contract_manifest_digest"] = production.sha256(manifest_path.read_bytes())
    write("frontend-release.json", json.dumps(approval))
    with pytest.raises(production.PreflightError):
        production.prepare(
            inputs,
            backend.parent / "frontend",
            backend_plan=backend,
            contracts=bundle,
        )


@pytest.mark.parametrize("role", ["site", "enrollment", "approval", "bundle", "backend-plan"])
def test_preparation_rejects_hard_linked_private_inputs(site_inputs, role):
    _, inputs, backend, _ = site_inputs
    if role == "site":
        first = inputs / "site.json"
    elif role == "enrollment":
        enroll_sources(site_inputs)
        first = inputs / "source.secret"
    else:
        bundle, _ = web_candidate(site_inputs)
        first = {
            "approval": inputs / "frontend-release.json",
            "bundle": bundle / "management.openapi.json",
            "backend-plan": backend / "workloads.yaml",
        }[role]
    link = inputs / "hard-link"
    os.link(first, link)
    output = backend.parent / "rejected"
    with pytest.raises(production.PreflightError, match="must not be hard-linked"):
        if role in {"site", "enrollment"}:
            production.prepare(inputs, output)
        else:
            production.prepare(inputs, output, backend_plan=backend, contracts=bundle)
    assert not output.exists()


@pytest.mark.parametrize("drift", ["mode", "symlink", "owner"])
def test_private_contract_reader_rejects_drift(site_inputs, monkeypatch, drift):
    _, inputs, backend, _ = site_inputs
    contracts, _ = web_candidate(site_inputs)
    manifest = contracts / "manifest.json"
    if drift == "mode":
        manifest.chmod(0o644)
    elif drift == "symlink":
        relocated = inputs / "relocated-manifest.json"
        manifest.rename(relocated)
        manifest.symlink_to(relocated)
    else:
        # The unprivileged test runner cannot assign another UID to the file.
        uid = os.geteuid()
        with monkeypatch.context() as owner:
            owner.setattr(os, "geteuid", lambda: uid + 1)
            with pytest.raises(production.PreflightError, match="owned by the operator"):
                production.read_site_file(manifest, production.DEFAULT_MAX_BYTES)
        return
    final = backend.parent / "frontend"
    with pytest.raises(OSError if drift == "symlink" else production.PreflightError):
        production.prepare(inputs, final, backend_plan=backend, contracts=contracts)
    assert not final.exists()


def test_native_production_roles_project_only_owned_credentials_and_approved_egress(site_inputs):
    from bootstrap.provider_configuration import CAPABILITIES
    from tests.ml.ingestion.multi_source_fixture import deployment_enrollment

    site, inputs, output, _ = site_inputs
    selection = deployment_enrollment(inputs)
    site["enrollment"] = {
        cap: {
            "approval": "synthetic-review",
            **{key: Path(value).name for key, value in paths.items()},
        }
        for cap, paths in selection.items()
    }
    for index, cap in enumerate(CAPABILITIES, start=101):
        site["egress"][cap] = {
            "cidrs": [f"192.0.2.{index}/32"],
            "ports": [2484 if cap.startswith("oracle") else 443],
        }
    (inputs / "site.json").write_text(json.dumps(site))
    production.prepare(inputs, output)
    common = list(yaml.safe_load_all((output / "common.yaml").read_text()))
    workloads = list(yaml.safe_load_all((output / "workloads.yaml").read_text()))
    secrets = {doc["metadata"]["name"]: doc for doc in common if doc["kind"] == "Secret"}
    policies = {doc["metadata"]["name"]: doc for doc in common if doc["kind"] == "NetworkPolicy"}
    for workload in workloads:
        name = workload["metadata"]["name"]
        pod = workload["spec"]["template"]["spec"]
        mounts = {mount["name"] for mount in pod["containers"][0].get("volumeMounts", [])}
        volumes = {item["name"]: item for item in pod["volumes"]}
        for index, cap in enumerate(CAPABILITIES, start=101):
            key = "site-" + cap
            expected = name == "ml-management" or (
                name == "ml-ingestion-worker" and cap.endswith("-acquisition")
            )
            assert key not in mounts
            assert (key in volumes) == expected
            if expected:
                secret = secrets[volumes[key]["secret"]["secretName"]]
                assert secret["immutable"]
                assert any(field.startswith("secret-") for field in secret["data"]) == (
                    name == "ml-ingestion-worker" or cap.endswith("-discovery")
                )
                init_mounts = pod["initContainers"][0]["volumeMounts"]
                assert {
                    "name": key,
                    "mountPath": "/projected/" + key,
                    "readOnly": True,
                } in init_mounts
            policy = policies["production-" + name.removeprefix("ml-")]
            rendered_peers = [
                peer.get("ipBlock", {}).get("cidr")
                for rule in policy["spec"]["egress"] for peer in rule.get("to", [])
            ]
            assert (f"192.0.2.{index}/32" in rendered_peers) == (
                (name, cap.split("-")[1]) in {
                    ("ml-management", "discovery"), ("ml-ingestion-worker", "acquisition")
                }
            )
    site["egress"]["oracle-acquisition"]["ports"] = [443]
    (inputs / "site.json").write_text(json.dumps(site))
    with pytest.raises(production.PreflightError, match="enrolled TCP ports"):
        production.prepare(inputs, output.with_name("bad-ports"))
