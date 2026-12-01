"""Production rendering, site boundaries and read-only operator preflight."""

import base64
import json
import stat
import subprocess
from pathlib import Path

import certifi
import pytest
import yaml
from redis.asyncio import Redis

from scripts import k8s_production as production
from tests.ml import test_serving_runtime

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
            "APP_MONGO_URI": "mongodb://test:test@mongo.example.test/identity",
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
        (("mongo_database", ""), "approved MongoDB"),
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
    site["egress"]["mongo"] = {
        "ports": [27017],
        "pods": [{"namespace": "approved-deps", "labels": {"component": "identity"}}],
    }
    write("site.json", json.dumps(site))
    production.prepare(inputs, output)
    policies = {
        doc["metadata"]["name"]: doc["spec"]
        for doc in yaml.safe_load_all((output / "common.yaml").read_text())
        if doc["kind"] == "NetworkPolicy"
    }
    roles = {
        "migrate": {"sql"},
        "management": {"sql", "mongo"},
        "relay": {"sql", "rabbitmq"},
        "supervisor": {"sql", "rabbitmq", "redis", "mlflow"},
        "control": {"sql", "mongo", "mlflow"},
        "gateway": {"sql", "mongo"},
        "ingestion-worker": {"sql"},
        "dataset-build-worker": {"sql", "mongo"},
        "serving": {"mongo", "mlflow"},
    }
    assert set(policies) == {"production-" + r for r in roles} | {
        "production-default-deny",
        "production-kubernetes-api",
    }
    assert policies["production-default-deny"] == {
        "podSelector": {},
        "policyTypes": ["Ingress", "Egress"],
    }
    identity = {
        "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "approved-deps"}},
        "podSelector": {"matchLabels": {"component": "identity"}},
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
        if any(rule["to"] == [identity] for rule in egress):
            actual.add("mongo")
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
