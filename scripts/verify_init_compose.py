"""Render generated setup files with real Compose; never start services or print secrets."""

import json
import os
import shutil
import ssl
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from bootstrap.init_config import (
    DISCOVERY_SECRET_PATH,
    HYBRID_PASSWORDS,
    OAUTH_CONTAINER_PATH,
    ROLE_SQL_INPUTS,
    SetupSpec,
    build_plan,
    example_environment,
    local_defaults,
)
from bootstrap.init_files import PrivateFiles, env_values, merge_env

ROOT = Path(__file__).resolve().parents[1]


def compose_command() -> list[str]:
    if (
        shutil.which("docker")
        and subprocess.run(
            ["docker", "compose", "version"], capture_output=True, check=False
        ).returncode
        == 0
    ):
        return ["docker", "compose"]
    if shutil.which("docker-compose"):
        return ["docker-compose"]
    raise SystemExit("Compose v2 is required for this offline rendering gate.")


def render(
    program: list[str], directory: Path, environments: tuple[str, ...], manifests: tuple[str, ...]
) -> dict:
    hybrid = "compose.ml.hybrid.yaml" in manifests
    arguments = (
        [*program, "--profile", "*"]
        if hybrid
        else [*program, "--project-name", "ml-init-render-check"]
    )
    if "compose.ml.ingestion.yaml" in manifests:
        arguments.extend(["--profile", "ingestion"])
    for filename in environments:
        arguments.extend(["--env-file", str(directory / filename)])
    for filename in manifests:
        arguments.extend(["-f", str(directory / filename)])
    # Host environment must not override the disposable test credentials.
    env = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith(("COMPOSE_", "ML_", "MLFLOW_", "APP_", "DATABRICKS_", "OTEL_"))
    }
    result = subprocess.run(
        [*arguments, "config", "--format", "json"],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode:
        raise SystemExit("Compose rendering failed; private output is suppressed.")
    return json.loads(result.stdout)


def verify_hybrid(model: dict, spec: SetupSpec) -> None:
    services = model["services"]
    runtime = Path(spec.environment["ML_RUNTIME_ROOT"])
    image = spec.environment["ML_RELEASE_IMAGE"]
    local = {"postgres", "rabbitmq", "redis"}
    roles = {
        "migrate",
        "management",
        "relay",
        "supervisor",
        "control",
        "gateway",
        "ingestion-worker",
        "dataset-build-worker",
        "operator",
    }
    assert set(services) == local | roles | {"contract-export", "frontend"}
    assert set(model["volumes"]) == {"app-db", "broker", "cache"}
    assert model["name"] == spec.environment["ML_HYBRID_PROJECT"]
    env = env_values((spec.project / ".env.ml.hybrid").read_text())
    contracts = Path(env["ML_FRONTEND_CONTRACTS_ROOT"])
    assert not contracts.is_relative_to(runtime) and not runtime.is_relative_to(contracts)
    assert {"MLFLOW_DB_PASSWORD", "ML_S3_PASSWORD"}.isdisjoint(env)
    for name, service in services.items():
        assert set(service.get("depends_on", {})) <= set(services)
        assert bool(service.get("ports")) == (name == "frontend")
    assert services["migrate"]["depends_on"]["postgres"]["condition"] == "service_healthy"
    assert services["supervisor"]["depends_on"]["redis"]["condition"] == "service_healthy"
    for name in roles:
        service = services[name]
        for volume in service["volumes"]:
            source = Path(volume["source"])
            assert not source.is_relative_to(contracts) and not contracts.is_relative_to(source)
        assert service["image"] == image and not service.get("build")
        assert service["entrypoint"] == ["python", "-m", "bootstrap.deployment_entrypoint"]
        settings = service["environment"]
        assert settings["ML_RUNTIME_ROLE"] == name and settings["ML_MODEL_ENVIRONMENT"] == "prod"
        assert all(float(service.get(key, 0)) > 0 for key in ("cpus", "pids_limit", "mem_limit"))
        assert "DATABRICKS_TOKEN" not in settings or name == "ingestion-worker"
        assert all(
            not key.startswith(
                (
                    "MLFLOW_TRACKING_USERNAME",
                    "MLFLOW_TRACKING_PASSWORD",
                    "MLFLOW_TRACKING_TOKEN",
                    "ML_SERVING_MLFLOW_",
                )
            )
            for key in settings
        )
        mount = next(secret for secret in service["secrets"] if secret["target"] == "runtime.json")
        role_path = Path(model["secrets"][mount["source"]]["file"])
        assert role_path == spec.private / "roles" / (name + ".json")
        assert role_path.stat().st_mode & 0o777 == 0o600
        private = json.loads(role_path.read_text())
        for key, host in (
            ("ML_DATABASE_URL", "postgres"),
            ("ML_RABBITMQ_URL", "rabbitmq"),
            ("ML_REDIS_URL", "redis"),
            ("APP_IDENTITY_DATABASE_URL", "postgres"),
            ("ML_LOCAL_SERVING_IDENTITY_DATABASE_URL", "postgres"),
        ):
            if key in private:
                assert urlsplit(private[key]).hostname == host
        if name in {"supervisor", "control", "operator"}:
            assert (
                settings["ML_TRACKING_URI"]
                == settings["MLFLOW_TRACKING_URI"]
                == spec.environment["ML_EXTERNAL_MLFLOW_URI"]
            )
            assert settings["MLFLOW_TRACKING_INSECURE_TLS"] == "false"
            assert private["MLFLOW_TRACKING_TOKEN"] == "writer-test-only"
            assert (
                settings["MLFLOW_TRACKING_SERVER_CERT_PATH"] == "/run/config/mlflow-ca.pem"
                and service["configs"]
            )
        else:
            assert not any(key.startswith("MLFLOW_") for key in private)
        assert (private.get("ML_SERVING_MLFLOW_TOKEN") == "reader-test-only") == (
            name in {"control", "operator"}
        )
        if name == "dataset-build-worker":
            assert set(private) == {"APP_IDENTITY_DATABASE_URL", "ML_DATABASE_URL"}
            assert urlsplit(private["APP_IDENTITY_DATABASE_URL"]).username == "ml_identity_builder"
            volumes = {mount["target"]: mount for mount in service["volumes"]}
            assert set(volumes) == {
                "/app/var/" + area for area in ("datasets", "executions", "raw-snapshots")
            }
            for target, volume in volumes.items():
                assert volume["source"] == str(runtime / Path(target).name)
                assert bool(volume.get("read_only")) == target.endswith("/raw-snapshots")
        else:
            assert next(v for v in service["volumes"] if v["target"] == "/app/var")[
                "source"
            ] == str(runtime)
        secrets = {secret["target"] for secret in service["secrets"]}
        assert ("databricks_client_secret" in secrets) == (name == "ingestion-worker")
        assert ("discovery_client_secret" in secrets) == (
            name == "management" and spec.discovery_connections is not None
        )
    for role in ("management", "ingestion-worker", "operator"):
        mounts = {m["target"]: m for m in services[role]["volumes"]}
        for name in (
            "databricks-connections.json",
            "databricks-sources.json",
            "databricks-policy.json",
        ):
            assert mounts["/app/config/" + name]["read_only"]
    management = services["management"]
    assert (management["environment"].get("ML_CATALOG_ENABLED") == "true") == (
        spec.discovery_connections is not None
    )
    assert management["command"][management["command"].index("--root-path") + 1] == "/mgmt"
    gateway = services["gateway"]
    assert gateway["network_mode"] == "service:control"
    assert gateway["command"][gateway["command"].index("--root-path") + 1] == "/gateway"
    assert gateway["environment"]["ML_GATEWAY_IDENTITY_PREFIX"] == "/mgmt/api/v1/identity"
    web = services["frontend"]
    assert web["ports"][0]["host_ip"] == "127.0.0.1" and len(web["ports"]) == 1
    assert web["read_only"] and not web.get("secrets") and not web.get("volumes")
    assert web["environment"] == {
        "ML_MANAGEMENT_UPSTREAM": "management:8000",
        "ML_PREDICTION_UPSTREAM": "control:8001",
    }
    assert web["build"]["additional_contexts"]["contracts"] == str(contracts / "bundle")
    exporter = services["contract-export"]
    assert exporter["build"]["target"] == "contract-export"
    (contract_mount,) = exporter["volumes"]
    assert contract_mount["type"] == "bind"
    assert contract_mount["source"] == str(contracts)
    assert contract_mount["target"] == "/app/contracts-out"
    assert not contract_mount.get("read_only")
    assert not contract_mount.get("bind", {}).get("create_host_path")
    assert {"http://management:8000", "http://control:8001", "compose-hybrid"} <= set(
        exporter["command"]
    )
    assert set(exporter["depends_on"]) == {"management", "gateway"}
    assert all(dep["condition"] == "service_healthy" for dep in exporter["depends_on"].values())


def verify() -> None:
    program = compose_command()
    with tempfile.TemporaryDirectory(prefix="ml-init-compose-") as temporary:
        root = Path(temporary)
        for mode in (
            "local",
            "file",
            "oauth",
            "token",
            "external-oauth",
            "external-token",
            "hybrid-oauth",
            "hybrid-token",
            "hybrid-discovery-oauth",
            "hybrid-discovery-token",
        ):
            project = root / (mode + " user's workspace")
            project.mkdir()
            subprocess.run(["git", "init", "-q", str(project)], check=True, capture_output=True)
            for name in (
                ".gitignore",
                "pyproject.toml",
                ".env.ml.production.example",
                "compose.ml.yaml",
                "compose.ml.ingestion.yaml",
                "compose.ml.databricks.yaml",
                "compose.ml.databricks-token.yaml",
                "compose.ml.external-mlflow.yaml",
                "compose.ml.hybrid.yaml",
                "compose.ml.catalog.yaml",
            ):
                shutil.copyfile(ROOT / name, project / name)
            hybrid = mode.startswith("hybrid-")
            external = mode.startswith("external-") or hybrid
            spec = SetupSpec(
                project,
                project / ".local/ml-system",
                "hybrid" if hybrid else "external" if external else "compose",
                example_environment(project) if external else local_defaults({}),
            )
            if external:
                ca = project / "ca.pem"
                ca.write_text(
                    ssl.DER_cert_to_PEM_cert(
                        ssl.create_default_context().get_ca_certs(binary_form=True)[0]
                    )
                )
                spec.environment.update(
                    ML_RELEASE_IMAGE="registry.example/ml@sha256:" + "a" * 64,
                    ML_IMAGE_DIGEST="sha256:" + "a" * 64,
                    ML_CODE_REVISION="b" * 40,
                    ML_UID=str(os.geteuid()),
                    ML_GID=str(os.getegid()),
                    ML_RUNTIME_ROOT=str(project / "var"),
                    ML_MLFLOW_CA_FILE=str(ca),
                    ML_OPERATOR_DEFINITIONS_DIR=str(spec.private / "operator-definitions"),
                    ML_EXTERNAL_MLFLOW_URI="https://tracking.example",
                )
                spec.private_values = {
                    "ML_DATABASE_URL": "postgresql+psycopg://ml:dummy@postgres:5432/ml",
                    "ML_RABBITMQ_URL": "amqp://ml:dummy@rabbitmq:5672/",
                    "ML_REDIS_URL": "redis://:dummy@redis:6379/0",
                    **{
                        key: f"postgresql+psycopg://{role}:dummy@postgres:5432/ml"
                        for role, (_, key) in ROLE_SQL_INPUTS.items()
                        if role != "contract-publisher"
                    },
                    "APP_JWT_SECRET": "j" * 64,
                    "MLFLOW_TRACKING_TOKEN": "writer-test-only",
                    "ML_SERVING_MLFLOW_TOKEN": "reader-test-only",
                }
            elif mode != "local":
                spec.environment["ML_INGESTION_INPUT_DIR"] = str(spec.private / "input")
            if mode not in {"local", "file"}:
                connection = {
                    "server_hostname": "dbc-approved.cloud.databricks.com",
                    "http_path": "/sql/1.0/warehouses/0123abcd",
                }
                if mode.endswith("token"):
                    connection["access_token_env"] = "DATABRICKS_TOKEN"
                    spec.environment["DATABRICKS_TOKEN"] = "test$TOKEN#literal"
                else:
                    connection.update(
                        client_id="principal", client_secret_file=OAUTH_CONTAINER_PATH
                    )
                    spec.oauth_secret = "test-oauth-only"
                spec.connections = {"warehouse-main": connection}
            if hybrid:
                spec.environment.update(
                    {key: f"test-local-{index}" for index, key in enumerate(HYBRID_PASSWORDS)},
                    ML_HYBRID_PROJECT="ml-hybrid-render",
                    ML_FRONTEND_PORT="18080",
                    ML_RUNTIME_ROOT=str(project / "var/hybrid"),
                    ML_FRONTEND_CONTRACTS_ROOT=str(project / "var/hybrid-contracts"),
                    ML_EBM_QUALITY_POLICY_JSON=json.dumps(
                        {
                            "policy_version": "compose-render-test-only",
                            "max_anchor_loss": 0.1,
                            "minimum_lot_correlation": 0.8,
                            "minimum_lots": 2,
                        }
                    ),
                )
                if "discovery" in mode:
                    spec.discovery_connections = {
                        "metadata": {
                            "server_hostname": connection["server_hostname"],
                            "http_path": connection["http_path"],
                            "client_id": "separate-metadata-principal",
                            "client_secret_file": DISCOVERY_SECRET_PATH,
                        }
                    }
                    spec.discovery_secret = "separate-metadata-secret"
                    spec.discovery_policy = {"contract": "databricks-discovery-v1", "grants": []}
            files = PrivateFiles(project)
            plan = build_plan(spec, files)
            files.write(plan.outputs, dict.fromkeys(plan.outputs, "overwrite"), plan.directories)
            model = render(program, project, plan.env_files, plan.compose_files)
            assert model["services"]["management"]["environment"]["ML_MODEL_ENVIRONMENT"] == (
                "prod" if external else "dev"
            )
            if mode in {"file", "oauth", "token", "external-oauth", "external-token"}:
                assert "ingestion-worker" in model["services"]
            if hybrid:
                verify_hybrid(model, spec)
            elif external:
                bundled = {
                    "mlflow",
                    "mlflow-db",
                    "minio",
                    "minio-init",
                    "postgres",
                    "rabbitmq",
                    "redis",
                    "mongo",
                }
                assert bundled.isdisjoint(model["services"]), (
                    "External Compose started owning a dependency"
                )
                tracking = spec.environment["ML_EXTERNAL_MLFLOW_URI"]
                for role in ("supervisor", "control"):
                    resolved = model["services"][role]["environment"]
                    assert (
                        resolved["ML_TRACKING_URI"] == resolved["MLFLOW_TRACKING_URI"] == tracking
                    )
                    assert resolved["MLFLOW_TRACKING_INSECURE_TLS"] == "false"
                assert model["services"]["control"]["secrets"]
            print("Generated Compose profile verified:", mode)
        literal = root / "literal"
        literal.mkdir()
        (literal / "compose.yaml").write_text(
            "services:\n  probe:\n    image: busybox\n    environment:\n"
            "      ML_INIT_LITERAL: ${ML_INIT_LITERAL}\n"
        )
        values = [
            "a$TOKEN#hash",
            "a'b",
            "a\\b",
            "double\\\\slash",
            "\\'quote",
            "tail\\",
            "$tail\\",
            "$$",
            "space path",
        ]
        for value in values:
            (literal / ".env").write_text(merge_env("", {"ML_INIT_LITERAL": value}))
            model = render(program, literal, (".env",), ("compose.yaml",))
            # Compose escapes dollars in its reusable config representation.
            actual = model["services"]["probe"]["environment"]["ML_INIT_LITERAL"].replace("$$", "$")
            assert actual == value, "Compose changed a literal test value"
        print("Compose literal environment values verified:", len(values))


if __name__ == "__main__":
    verify()
