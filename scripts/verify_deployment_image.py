"""Smoke a locally built unified image; this does not approve a Registry release or site."""

import argparse
import json
import os
import subprocess
import tempfile
from pathlib import Path


def docker(*args: str) -> str:
    return subprocess.check_output(["docker", *args], text=True, stderr=subprocess.STDOUT).strip()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True)
    parser.add_argument("--code-revision", required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    args.output_dir.mkdir(parents=True, exist_ok=True)
    inspection = json.loads(docker("image", "inspect", args.image, "--format", "{{json .}}"))
    if (
        inspection["Config"]["Labels"]["org.opencontainers.image.revision"] != args.code_revision
        or inspection["Config"]["Entrypoint"] != ["python", "-m", "bootstrap.deployment_entrypoint"]
        or inspection["Os"] != "linux"
        or inspection["Architecture"] != "amd64"
    ):
        raise SystemExit("Unified image metadata does not match this build")
    public_metadata = {
        "image_config_id": inspection["Id"],
        "repo_digests": inspection.get("RepoDigests", []),
        "revision_label": inspection["Config"]["Labels"]["org.opencontainers.image.revision"],
        "os": inspection["Os"],
        "architecture": inspection["Architecture"],
    }
    (args.output_dir / "image-inspect.json").write_text(
        json.dumps(public_metadata, indent=2) + "\n"
    )
    packages = docker(
        "run",
        "--rm",
        "--entrypoint",
        "python",
        args.image,
        "-c",
        "import sys,torch,scipy; from importlib.metadata import version; "
        "from databricks import sql; "
        "from databricks.sdk.core import Config,oauth_service_principal; "
        "import bootstrap.deployment_cli,bootstrap.deployment_entrypoint; "
        'assert sys.version_info[:2]==(3,12); assert torch.__version__.split("+")[0]=="2.6.0"; '
        'print({"python":sys.version.split()[0],"torch":torch.__version__, '
        '"scipy":scipy.__version__,"connector":version("databricks-sql-connector")})',
    )
    if os.getuid() == 0:
        raise SystemExit("Run image entrypoint qualification as a non-root operator")
    migration_permissions = {
        user: json.loads(
            docker(
                "run",
                "--rm",
                "--network",
                "none",
                *options,
                "--entrypoint",
                "python",
                args.image,
                "-c",
                """
import json
import os
import stat
import subprocess
from pathlib import Path

directory = Path('/app/deploy')
directory_mode = stat.S_IMODE(directory.stat().st_mode)
assert os.geteuid() != 0
assert directory_mode == 0o755 and os.access(directory, os.X_OK)
files = {}
for name in ('ml-compose-migrate.sh', 'identity-grants.sql', 'ml-compose-runtime-grants.sql'):
    path = directory / name
    mode = path.stat().st_mode
    assert stat.S_ISREG(mode) and stat.S_IMODE(mode) == 0o644
    with path.open('rb') as script:
        assert script.read(1), name
    files[name] = format(stat.S_IMODE(mode), '04o')
subprocess.run(['sh', '-n', str(directory / 'ml-compose-migrate.sh')], check=True)
print(json.dumps({
    'uid': os.geteuid(), 'gid': os.getegid(),
    'directory': format(directory_mode, '04o'), 'files': files,
}))
""",
            )
        )
        for user, options in (
            ("image_default", ()),
            ("compose_runtime", ("--user", f"{os.getuid()}:{os.getgid()}")),
        )
    }
    with tempfile.TemporaryDirectory(prefix="deployment-image-smoke-") as temporary:
        root = Path(temporary)
        configuration = root / "migrate.json"
        configuration.write_text(
            json.dumps(
                {
                    "ML_DATABASE_URL": "postgresql+psycopg://test:fixture-only@not-connected.invalid/test",
                }
            )
        )
        configuration.chmod(0o600)
        runtime = root / "runtime"
        runtime.mkdir(mode=0o700)
        command = [
            "run",
            "--rm",
            "--user",
            f"{os.getuid()}:{os.getgid()}",
            "--mount",
            f"type=bind,src={configuration},dst=/run/secrets/runtime.json,readonly",
            "--mount",
            f"type=bind,src={runtime},dst=/app/var",
            "--mount",
            "type=bind,src=/etc/ssl/certs/ca-certificates.crt,"
            "dst=/run/config/mlflow-ca.pem,readonly",
            "-e",
            "ML_RUNTIME_ROLE=migrate",
            "-e",
            "ML_RUNTIME_CONFIG_FILE=/run/secrets/runtime.json",
            "-e",
            "ML_MODEL_ENVIRONMENT=prod",
            "-e",
            "ML_TRACKER_BACKEND=mlflow",
            "-e",
            "ML_TRACKING_URI=https://not-connected.invalid",
            "-e",
            "MLFLOW_TRACKING_URI=https://not-connected.invalid",
            "-e",
            "MLFLOW_TRACKING_INSECURE_TLS=false",
            "-e",
            "MLFLOW_TRACKING_SERVER_CERT_PATH=/run/config/mlflow-ca.pem",
            "-e",
            "ML_EXECUTION_ROOT=/app/var/executions",
            "-e",
            # This disconnected bootstrap exercise cannot establish a registry digest.
            "ML_IMAGE_DIGEST=sha256:" + "a" * 64,
            "-e",
            "ML_CODE_REVISION=" + args.code_revision,
        ]
        output = docker(
            *command,
            args.image,
            "python",
            "-c",
            "import os,stat; from pathlib import Path; "
            'assert os.environ["ML_DEPLOYMENT_ROLE"]=="management"; '
            'assert os.environ["ML_DATABASE_URL"].startswith("postgresql+"); '
            "assert stat.S_IMODE(Path.home().stat().st_mode)==0o700; "
            'print("PRIVATE_CONFIGURATION_ENTRYPOINT_PASSED")',
        )
        other_revision = ("b" if args.code_revision == "a" * 40 else "a") * 40
        mismatch = [
            argument
            if not argument.startswith("ML_CODE_REVISION=")
            else "ML_CODE_REVISION=" + other_revision
            for argument in command
        ]

        def require_rejection(arguments: list[str], expected: dict[str, str]) -> None:
            rejection = subprocess.run(
                ["docker", *arguments, args.image, "python", "-c", "raise SystemExit(99)"],
                capture_output=True,
                text=True,
                check=False,
            )
            if rejection.returncode != 2 or json.loads(rejection.stderr) != expected:
                raise SystemExit("Runtime did not reject unsafe bootstrap input")

        require_rejection(
            mismatch, {"error": "RELEASE_REVISION_MISMATCH", "setting": "ML_CODE_REVISION"}
        )
        configuration.chmod(0o644)
        require_rejection(command, {"error": "DEPLOYMENT_CONFIGURATION_REJECTED"})
        configuration.chmod(0o600)
        locked = runtime / "read-only-execution"
        locked.mkdir(mode=0o500)
        inaccessible = [
            arg
            if not arg.startswith("ML_EXECUTION_ROOT=")
            else "ML_EXECUTION_ROOT=/app/var/read-only-execution"
            for arg in command
        ]
        require_rejection(
            inaccessible, {"error": "STORAGE_ACCESS_DENIED", "setting": "ML_EXECUTION_ROOT"}
        )

        # Run the storage scenarios in one actual non-root container.
        storage = docker(
            *command,
            "--entrypoint",
            "python",
            args.image,
            "-c",
            """
import json
import os
import subprocess
import sys
from pathlib import Path
from src.infrastructure.serving.materializer import BundleMaterializer

base = Path("/app/var")
dataset = base / "datasets"
dataset.mkdir()
readonly = base / "read-only-datasets"
readonly.mkdir(mode=0o500)
alias = base / "linked-datasets"
alias.symlink_to(dataset, target_is_directory=True)
private = {
    "ML_DATABASE_URL": "postgresql+psycopg://fixture@not-connected.invalid/fixture",
    "APP_IDENTITY_DATABASE_URL": "postgresql+psycopg://identity@not-connected.invalid/fixture",
}
config = base / "storage-probe.json"
config.touch(mode=0o600)

def trial(role, root, keys):
    config.write_text(json.dumps(keys))
    return subprocess.run(
        [sys.executable, "-m", "bootstrap.deployment_entrypoint",
         sys.executable, "-c", "pass"],
        env={**os.environ, "ML_RUNTIME_CONFIG_FILE": str(config),
             "ML_RUNTIME_ROLE": role, "ML_DATASET_ROOT": str(root),
             "ML_ARTIFACT_ROOT": str(alias)},
        capture_output=True, text=True, check=False,
    )

assert os.geteuid() != 0
assert trial("dataset-build-worker", dataset, private).returncode == 0
for invalid in (readonly, alias):
    failure = trial("dataset-build-worker", invalid, private)
    assert failure.returncode == 2
    assert json.loads(failure.stderr) == {
        "error": "STORAGE_ACCESS_DENIED", "setting": "ML_DATASET_ROOT"
    }
gateway = {**private, "APP_JWT_SECRET": "x" * 32}
assert trial("gateway", alias, gateway).returncode == 0
relay = {
    "ML_DATABASE_URL": private["ML_DATABASE_URL"],
    "ML_RABBITMQ_URL": "amqp://not-connected.invalid/",
}
assert trial("relay", alias, relay).returncode == 0
supervisor = {
    "ML_DATABASE_URL": private["ML_DATABASE_URL"],
    "ML_REDIS_URL": "redis://not-connected.invalid/0",
    "ML_RABBITMQ_URL": "amqp://not-connected.invalid/",
    "MLFLOW_TRACKING_TOKEN": "synthetic-placeholder",
}
assert trial("supervisor", readonly, supervisor).returncode == 0
for invalid in (readonly, alias):
    try:
        BundleMaterializer(invalid, "http://127.0.0.1:1").materialize(
            "runs:/" + "a" * 32 + "/bundle", "b" * 64
        )
    except PermissionError:
        pass
    else:
        raise AssertionError("Unsafe artifact directory was accepted")
print("NON_ROOT_ROLE_STORAGE_PASSED")
""",
        )

    report = {
        "status": "UNIFIED_IMAGE_SMOKE_PASSED",
        "packages": packages,
        "entrypoint": output,
        "non_root_migration_permissions": migration_permissions,
        "revision_mismatch_rejected": True,
        "unsafe_private_mode_rejected": True,
        "unwritable_execution_root_rejected": True,
        "role_specific_storage": storage,
        "runtime_image_digest_fixture": "synthetic-format-only",
        "image_config_id": inspection["Id"],
        "code_revision": args.code_revision,
        "registry_release_qualified": False,
        "external_dependencies_qualified": False,
        "production_accepted": False,
    }
    (args.output_dir / "result.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
