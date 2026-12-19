"""Render generated setup files with real Compose; never start services or print secrets."""

import json
import os
import shutil
import ssl
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from bootstrap.deployment_cli import preflight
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
from bootstrap.mlflow_deployment_auth import (
    AUTH_ROOT,
    DYNAMIC_ROLES,
    READER_KEYS,
    WRITER_KEYS,
    reserved_dynamic_key,
)

ROOT = Path(__file__).resolve().parents[1]
PROXY_ARGS = {"HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"}
BASE_ARGS = {
    "Dockerfile.ml": {"PYTHON_BASE_IMAGE": "python:3.12-slim"},
    "Dockerfile.mlflow": {"PYTHON_BASE_IMAGE": "python:3.12-slim"},
    "Dockerfile.minio": {
        "GO_BASE_IMAGE": "golang:1.26.10-alpine",
        "ALPINE_BASE_IMAGE": "alpine:3.23",
    },
    "Dockerfile": {
        "NODE_BASE_IMAGE": "node:22-alpine",
        "NGINX_BASE_IMAGE": "nginxinc/nginx-unprivileged:1.27-alpine",
    },
}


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
    program: list[str],
    directory: Path,
    environments: tuple[str, ...],
    manifests: tuple[str, ...],
    *,
    inputs: dict[str, str] | None = None,
    build_plan_only: bool = False,
) -> dict:
    hybrid = "compose.ml.hybrid.yaml" in manifests
    arguments = (
        [*program, "--profile", "*"]
        if hybrid
        else [*program, "--project-name", "ml-init-render-check"]
    )
    if inputs is not None and not hybrid:
        arguments.extend(["--profile", "*"])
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
        and k not in PROXY_ARGS
    }
    env.update(inputs or {})
    operation = ("build", "--print") if build_plan_only else ("config", "--format", "json")
    result = subprocess.run(
        [*arguments, *operation],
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
        "contract-publisher",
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
            if "ML_MLFLOW_WRITER_CLIENT_ID" not in spec.private_values:
                assert private["MLFLOW_TRACKING_TOKEN"] == "writer-test-only"
            assert (
                settings["MLFLOW_TRACKING_SERVER_CERT_PATH"] == "/run/config/mlflow-ca.pem"
                and service["configs"]
            )
        else:
            assert not any(key.startswith("MLFLOW_") for key in private)
        if "ML_MLFLOW_READER_CLIENT_ID" not in spec.private_values:
            assert (private.get("ML_SERVING_MLFLOW_TOKEN") == "reader-test-only") == (
                name in {"control", "operator", "contract-publisher"}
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
        mount = mounts["/app/config/databricks"]
        assert mount["type"] == "bind" and mount["read_only"]
        assert mount["source"] == str(spec.private / "databricks/config")
        assert not mount.get("bind", {}).get("create_host_path", False)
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


def verify_build_model(program, project, env_files, manifests, mode):
    inputs = {}
    if "compose.ml.frontend.yaml" in manifests:
        inputs.update(
            ML_RUNTIME_ROOT=str(project / "frontend-var"),
            ML_FRONTEND_CONTRACTS_ROOT=str(project / "frontend-contracts"),
        )
    if "compose.ml.catalog.yaml" in manifests:
        inputs.update(
            ML_CATALOG_CONFIG_DIR=str(project / "discovery-config"),
        )
    if "compose.ml.acceptance.yaml" in manifests:
        inputs.update(
            ML_ACCEPTANCE_SQL_PASSWORD="acceptance-test-only",
            ML_RUNTIME_ROOT=str(project / "acceptance-var"),
        )
    default = render(program, project, env_files, manifests, inputs=inputs)
    if "compose.ml.catalog.yaml" in manifests:
        management = default["services"]["management"]
        assert management["command"][:2] == ["uvicorn", "bootstrap.ml_api:create_app"]
    hybrid = "compose.ml.hybrid.yaml" in manifests
    defaults = {"postgres": "postgres:17", "redis": "redis:7"}
    defaults["rabbitmq"] = "rabbitmq:4.4" if hybrid else "rabbitmq:4.4-management"
    mirror = "registry.example.invalid/mirror/"
    custom_base = {
        "ML_" + key: mirror + value for args in BASE_ARGS.values() for key, value in args.items()
    }
    image_overrides = {
        "ML_" + name.upper() + "_IMAGE": mirror + image for name, image in defaults.items()
    }
    proxies = {
        key: "localhost,127.0.0.1"
        if key.lower() == "no_proxy"
        else "http://proxy.example.invalid:3128"
        for key in PROXY_ARGS
    }
    custom_inputs = {**inputs, **custom_base, **image_overrides, **proxies}
    custom = render(program, project, env_files, manifests, inputs=custom_inputs)
    bake = render(
        program, project, env_files, manifests, inputs=custom_inputs, build_plan_only=True
    )

    expected = (
        {"contract-export": ("Dockerfile.ml", "contract-export"), "frontend": ("Dockerfile", None)}
        if hybrid
        else {
            **dict.fromkeys(
                ("migrate", "management", "relay", "gateway"), ("Dockerfile.ml", "api")
            ),
            **dict.fromkeys(("supervisor", "control"), ("Dockerfile.ml", "training")),
            "minio": ("Dockerfile.minio", "server"),
            "minio-init": ("Dockerfile.minio", "client"),
            "mlflow": ("Dockerfile.mlflow", None),
        }
    )
    if "compose.ml.ingestion.yaml" in manifests:
        expected["ingestion-worker"] = ("Dockerfile.ml", "ingestion")
    if "compose.ml.catalog.yaml" in manifests and not hybrid:
        expected["management"] = ("Dockerfile.ml", "ingestion")
    if "compose.ml.dataset-build.yaml" in manifests:
        expected["dataset-build-worker"] = ("Dockerfile.ml", "ebm")
    if "compose.ml.frontend.yaml" in manifests:
        expected.update(
            {"contract-export": ("Dockerfile.ml", "acceptance"), "frontend": ("Dockerfile", None)}
        )
    if "compose.ml.acceptance.yaml" in manifests:
        expected["acceptance"] = ("Dockerfile.ml", "acceptance")
    assert set(expected) == {
        name for name, service in default["services"].items() if service.get("build")
    }
    assert set(expected) == set(bake["target"])
    for name, (dockerfile, target) in expected.items():
        service = default["services"][name]
        build = service["build"]
        override = custom["services"][name]["build"]
        assert (build["dockerfile"], build.get("target")) == (dockerfile, target)
        assert "host" != build.get("network")
        assert PROXY_ARGS.isdisjoint(service.get("environment", {}))
        base_args = BASE_ARGS[dockerfile]
        actual = build.pop("args")
        assert {key: value for key, value in actual.items() if key not in PROXY_ARGS} == base_args
        assert all(actual.get(key) is None for key in PROXY_ARGS)
        expected_args = {key: custom_base["ML_" + key] for key in base_args} | proxies
        assert override.pop("args") == expected_args
        assert expected_args.items() <= bake["target"][name]["args"].items()
        if name == "frontend":
            assert service["read_only"] and "contracts" in build["additional_contexts"]
            assert (
                bake["target"][name]["contexts"]["contracts"]
                == build["additional_contexts"]["contracts"]
            )
    if not hybrid:
        defaults["mlflow-db"] = defaults["postgres"]
    for name, image in defaults.items():
        assert default["services"][name]["image"] == image
        image_key = "ML_POSTGRES_IMAGE" if name == "mlflow-db" else "ML_" + name.upper() + "_IMAGE"
        service = custom["services"][name]
        assert service["image"] == image_overrides[image_key]
        service["image"] = image
    runtime = {key for key in default if not key.startswith("x-")}
    assert {key: default[key] for key in runtime} == {key: custom[key] for key in runtime}, (
        "Build overrides altered the runtime model"
    )
    print("Default and restricted Compose build models verified:", mode)


def verify_mlflow_credentials(model: dict, spec: SetupSpec, scopes: tuple[str, ...]) -> None:
    for role, service in model["services"].items():
        assert not any(reserved_dynamic_key(key) for key in service.get("environment", {}))
        mounts = {
            Path(volume["target"]).name: volume
            for volume in service.get("volumes", [])
            if Path(volume["target"]).is_relative_to(AUTH_ROOT)
        }
        assert set(mounts) == {scope for scope in scopes if role in DYNAMIC_ROLES[scope]}
        for scope, volume in mounts.items():
            assert volume["source"] == str(spec.private / "mlflow-auth" / scope)
            assert volume["read_only"] is True
            assert volume.get("bind", {}).get("create_host_path", False) is False
    assert "synthetic-auth-secret" not in json.dumps(model)


def enroll_dynamic_mlflow(spec: SetupSpec, scopes: tuple[str, ...]) -> None:
    for scope in scopes:
        for key in WRITER_KEYS if scope == "writer" else READER_KEYS:
            spec.private_values.pop(key, None)
        for key, value in {
            "CLIENT_ID": f"synthetic-{scope}",
            "OAUTH_ENDPOINT": "https://identity.example/token",
            "JWT_ENDPOINT": "https://identity.example/exchange",
            "SECRET_FILE": f"/run/mlflow-auth/{scope}/client-secret",
        }.items():
            spec.private_values[f"ML_MLFLOW_{scope.upper()}_{key}"] = value
        spec.mlflow_material[scope] = {"client-secret": f"synthetic-auth-secret-{scope}".encode()}


def verify() -> None:
    program = compose_command()
    with tempfile.TemporaryDirectory(prefix="ml-init-compose-") as temporary:
        root = Path(temporary).resolve(strict=True)
        for mode in (
            "local",
            "file",
            "oauth",
            "token",
            "external-oauth",
            "external-token",
            "external-dynamic-token",
            "hybrid-dynamic-token",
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
                "compose.ml.mlflow-writer.yaml",
                "compose.ml.mlflow-reader.yaml",
                "compose.ml.hybrid.yaml",
                "compose.ml.catalog.yaml",
                "compose.ml.dataset-build.yaml",
                "compose.ml.frontend.yaml",
                "compose.ml.acceptance.yaml",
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
            scopes = {
                "external-dynamic-token": ("writer", "reader"),
                "hybrid-dynamic-token": ("reader",),
            }.get(mode, ())
            enroll_dynamic_mlflow(spec, scopes)
            files = PrivateFiles(project)
            plan = build_plan(spec, files)
            files.write(plan.outputs, dict.fromkeys(plan.outputs, "overwrite"), plan.directories)
            model = render(program, project, plan.env_files, plan.compose_files)
            if external:
                model_with_ops = render(
                    program, project, plan.env_files, plan.compose_files, inputs={}
                )
                verify_mlflow_credentials(model_with_ops, spec, scopes)
                if not hybrid:
                    image = spec.environment["ML_RELEASE_IMAGE"]
                    offline = preflight(
                        model_with_ops,
                        {
                            "Os": "linux",
                            "Architecture": "amd64",
                            "RepoDigests": [image],
                            "Config": {
                                "Labels": {
                                    "org.opencontainers.image.revision": spec.environment[
                                        "ML_CODE_REVISION"
                                    ]
                                }
                            },
                        },
                    )
                    assert offline["dynamic_auth_scopes"] == sorted(scopes)
                    assert offline["connectivity_qualified"] is False
                    assert model_with_ops["services"]["contract-publisher"]["profiles"] == [
                        "publish"
                    ]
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
            if mode in {
                "local",
                "file",
                "oauth",
                "token",
                "hybrid-oauth",
                "hybrid-discovery-oauth",
            }:
                verify_build_model(program, project, plan.env_files, plan.compose_files, mode)
            extra = {
                "local": ("dataset-build", "frontend", "acceptance"),
                "oauth": ("catalog",),
            }
            for suffix in extra.get(mode, ()):
                verify_build_model(
                    program,
                    project,
                    plan.env_files,
                    (*plan.compose_files, f"compose.ml.{suffix}.yaml"),
                    suffix,
                )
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
