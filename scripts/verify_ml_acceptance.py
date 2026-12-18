"""Run reproducible Backend checks; full acceptance fails closed on skipped integration.

Use --host-selector-workaround only on the documented restricted development host.
Run --require-stack inside an isolated stack with real-service test URLs configured.
"""

import argparse
import importlib.metadata
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
CORE = ["src/domain/ml.py", "src/domain/training", "src/domain/deployments",
        "src/domain/model_registry", "src/domain/prediction", "src/domain/datasets",
        "src/application/training", "src/application/deployments", "src/application/model_registry",
        "src/application/prediction", "src/application/datasets", "src/application/ml_services.py"]

# These cases have independent execution environments and qualification gates.
# Excluding them from the Backend stack scope does not count them as accepted.
SEPARATE_QUALIFICATIONS = {
    "tests/ml/catalog/test_catalog_deployment.py":
        "Contracts jobs run discovery Compose model checks on the Docker-enabled host",
    "tests/ml/init_setup/test_provider_compose_deployment.py":
        "Interactive Init and Contracts run eight provider Compose model cases on the Docker-enabled host",
    "tests/ml/ingestion/test_databricks_live.py":
        "Protected databricks-live job requires an approved external Warehouse fixture",
    "tests/ml/ingestion/test_ingestion_deployment.py":
        "Contracts jobs run Compose model checks on the Docker-enabled host",
    "tests/ml/test_identity_sql.py":
        "Contracts jobs qualify Identity SQL on SQLite and disposable PostgreSQL with psql",
}

EXTERNAL_PROVIDER_CASES = {
    "tests/ml/ingestion/oracle/test_oracle_live.py::test_live_oracle_enrolled_read_only_fixture": "Oracle acquisition",
    "tests/ml/ingestion/s3/test_s3_live.py::test_enrolled_live_object": "S3 acquisition",
    (
        "tests/ml/catalog/test_native_discovery_sdk.py::"
        "test_opt_in_live_native_discovery[databricks]"
    ): "Databricks discovery",
    "tests/ml/catalog/test_native_discovery_sdk.py::test_opt_in_live_native_discovery[oracle]": "Oracle discovery",
    "tests/ml/catalog/test_native_discovery_sdk.py::test_opt_in_live_native_discovery[s3]": "S3 discovery",
}

EBM_LIVE_CASE = (
    "tests/ml/ebm/test_realdata_e2e.py::"
    "test_raw_snapshots_to_real_worker_mlflow_controller_and_http_gateway"
)

DEFAULT_CHECK_TIMEOUT_SECONDS = 900
PYTEST_CHECK_TIMEOUT_SECONDS = 2400
MAX_REPORTED_FAILED_NODEIDS = 25
NODEID_OUTCOME_RE = re.compile(
    r"^(tests/[^\s:]+::[^\s]+)\s+(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\b"
)
NODEID_ACTIVE_RE = re.compile(r"^(tests/[^\s:]+::[^\s]+)(?:\s+Timeout\b|\s*$)")


def summarize_pytest_log(log_path: Path) -> dict[str, object] | None:
    """Extract bounded, credential-free progress when a timeout prevents JUnit output."""
    if not log_path.is_file():
        return None
    outcomes = {name: 0 for name in ("passed", "failed", "error", "skipped", "xfail", "xpass")}
    failed_nodeids: list[str] = []
    failed_truncated = False
    last_completed: str | None = None
    last_active: str | None = None
    with log_path.open("r", encoding="utf-8", errors="replace") as stream:
        for raw_line in stream:
            line = raw_line.strip()
            match = NODEID_OUTCOME_RE.match(line)
            if match:
                nodeid = match.group(1)[:300]
                status = match.group(2).lower()
                outcomes[status] += 1
                last_completed = nodeid
                last_active = None
                if status in {"failed", "error"}:
                    if len(failed_nodeids) < MAX_REPORTED_FAILED_NODEIDS:
                        failed_nodeids.append(nodeid)
                    else:
                        failed_truncated = True
                continue
            active = NODEID_ACTIVE_RE.match(line)
            if active:
                last_active = active.group(1)[:300]
    total_completed = sum(outcomes.values())
    return {
        "completed_outcomes": outcomes,
        "completed_total": total_completed,
        "failed_nodeids": failed_nodeids,
        "failed_nodeids_truncated": failed_truncated,
        "last_completed_nodeid": last_completed,
        "last_active_nodeid": last_active,
    }


def pytest_command(output: Path, *, require_stack: bool) -> list[str]:
    command = [sys.executable, "-m", "pytest", "tests/ml", "tests/test_boundaries.py",
               "-v", "--durations=30", "--tb=short",
               "-p", "pytest_asyncio.plugin", "-p", "no:cacheprovider", "-o", "faulthandler_timeout=45",
               "--junitxml="+str(output/"junit.xml")]
    if require_stack:
        command.extend("--ignore="+path for path in SEPARATE_QUALIFICATIONS)
        # The CPU profile has two physical Serving slots. Run EBM after the
        # MLP rollout/rollback suite has retired its superseded generations.
        for node in (EBM_LIVE_CASE, *EXTERNAL_PROVIDER_CASES):
            command.extend(["--deselect", node])
    return command


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, default=ROOT/"var/acceptance/latest")
    parser.add_argument("--require-stack", action="store_true")
    parser.add_argument("--host-selector-workaround", action="store_true")
    args = parser.parse_args()
    output = args.output_dir.resolve()
    output.mkdir(parents=True, exist_ok=True)
    (output/"junit.xml").unlink(missing_ok=True)
    (output/"ebm-junit.xml").unlink(missing_ok=True)
    environment = dict(os.environ)
    environment["PYTEST_DISABLE_PLUGIN_AUTOLOAD"] = "1"
    environment["PYTHONUNBUFFERED"] = "1"
    environment["MYPY_CACHE_DIR"] = str(output/"mypy-cache")
    environment["RUFF_CACHE_DIR"] = str(output/"ruff-cache")
    # Explicit compileall also writes bytecode despite PYTHONDONTWRITEBYTECODE.
    # Keep the image's root-owned source tree read-only to the runtime user.
    environment["PYTHONPYCACHEPREFIX"] = str(output/"pycache")
    environment["ML_REQUIRE_STACK_ACCEPTANCE"] = "1" if args.require_stack else "0"
    required = ("ML_TEST_DATABASE_URL", "ML_TEST_AMQP_URL", "ML_TEST_REDIS_URL",
                "ML_TEST_MANAGEMENT_URL", "ML_TEST_PREDICTION_URL")
    missing = [name for name in required if not environment.get(name)]
    if args.require_stack and missing:
        report = {"status": "FULL_BACKEND_NOT_ACCEPTED", "local_checks_passed": None,
                  "functional_backend_accepted": False, "production_accepted": False,
                  "checks": [], "acceptance_blockers": ["Missing isolated stack endpoint: "+name for name in missing]}
        (output/"result.json").write_text(json.dumps(report, indent=2)+"\n")
        print("FULL_BACKEND_NOT_ACCEPTED: required isolated stack endpoints are missing")
        return 2
    if not args.require_stack:
        for key in ("ML_TEST_DATABASE_URL", "ML_TEST_AMQP_URL", "ML_TEST_REDIS_URL",
                    "ML_TEST_MANAGEMENT_URL", "ML_TEST_PREDICTION_URL"):
            environment.pop(key, None)
    pytest = pytest_command(output, require_stack=args.require_stack)
    if args.host_selector_workaround:
        plugin = ROOT/"scripts/fixtures/ml-acceptance"
        environment["PYTHONPATH"] = os.pathsep.join(filter(None,
                                                           [str(plugin), str(ROOT), environment.get("PYTHONPATH")]))
        pytest.extend(["-p", "host_selector_plugin"])
    lint_paths = sorted({str(path.relative_to(ROOT)) for pattern in (
        "bootstrap/ml_*.py", "bootstrap/ebm_cli.py", "bootstrap/deployment_*.py", "src/domain/ml.py", "src/domain/training/*.py", "src/domain/deployments/*.py",
        "src/domain/model_registry/*.py", "src/domain/prediction/*.py", "src/domain/datasets/*.py",
        "src/application/training/*.py", "src/application/deployments/*.py", "src/application/model_registry/*.py",
        "src/application/prediction/*.py", "src/application/datasets/*.py", "src/application/ml_services.py",
        "src/api/ml_*.py", "src/api/ebm_schemas.py", "src/infrastructure/ml_*.py", "src/infrastructure/persistence/ml_*.py",
        "src/infrastructure/messaging/ml_*.py", "src/infrastructure/datasets/*.py", "src/infrastructure/deployment/*.py",
        "src/infrastructure/execution/*.py", "src/infrastructure/serving/*.py", "src/infrastructure/mlflow/*.py",
        "src/plugins/models/*.py", "src/plugins/features/*.py", "src/plugins/evaluation/*.py",
        "src/plugins/training/*.py", "tests/ml/**/*.py", "migrations/**/*.py",
        "scripts/check_ebm_typing.py", "scripts/verify_ml_acceptance.py") for path in ROOT.glob(pattern)})
    commands = [("boundaries", [sys.executable, "scripts/check_boundaries.py"]),
                ("core-typing", [sys.executable, "-m", "mypy", "--follow-imports=skip", *CORE]),
                ("ebm-typing", [sys.executable, "scripts/check_ebm_typing.py"]),
                ("deployment", [sys.executable, "scripts/check_deployment.py"]),
                ("unused-imports", [sys.executable, "-m", "pyflakes", *lint_paths]),
                ("compile", [sys.executable, "-m", "compileall", "-q",
                             "bootstrap", "src", "migrations", "scripts", "tests/ml"]),
                ("pytest", pytest)]
    if args.require_stack:
        commands.append(("ebm-live-e2e", [sys.executable, "-m", "pytest", EBM_LIVE_CASE,
            "-v", "--durations=10", "--tb=short",
            "-p", "pytest_asyncio.plugin", "-p", "no:cacheprovider",
            "--junitxml="+str(output/"ebm-junit.xml")]))
    checks = []
    for name, command in commands:
        started = time.monotonic()
        timeout = PYTEST_CHECK_TIMEOUT_SECONDS if name == "pytest" else DEFAULT_CHECK_TIMEOUT_SECONDS
        with (output/(name+".log")).open("w") as stream:
            try:
                result = subprocess.run(command, cwd=ROOT, env=environment,
                                        stdout=stream, stderr=subprocess.STDOUT, timeout=timeout, check=False)
                code = result.returncode
            except subprocess.TimeoutExpired:
                code = 124
        checks.append({"name": name, "exit_code": code, "passed": code == 0,
                       "elapsed_seconds": round(time.monotonic()-started, 3), "log": name+".log"})
        print(name+": "+("PASS" if code == 0 else "FAIL"), flush=True)
    counts = {name: 0 for name in ("tests", "failures", "errors", "skipped")}
    result_files = [output/"junit.xml"]
    if args.require_stack:
        result_files.append(output/"ebm-junit.xml")
    skipped_cases: list[str] = []
    for result_file in result_files:
        if not result_file.exists():
            continue
        root = ET.parse(result_file).getroot()
        for case in root.iter("testcase"):
            if case.find("skipped") is None or len(skipped_cases) >= 100:
                continue
            # Strip parameter values and omit messages, which can contain fixture data.
            name = case.get("name", "").split("[", 1)[0]
            module = case.get("classname", "")
            if re.fullmatch(r"[A-Za-z0-9_.]{1,200}", module) and re.fullmatch(r"test_[A-Za-z0-9_]{1,160}", name):
                skipped_cases.append(f"{module}::{name}")
        suites = [root] if root.tag == "testsuite" else list(root)
        counts = {name: counts[name] + sum(int(suite.get(name, "0")) for suite in suites)
                  for name in counts}
    counts["passed"] = counts["tests"]-counts["failures"]-counts["errors"]-counts["skipped"]
    try:
        torch = importlib.metadata.version("torch")
    except importlib.metadata.PackageNotFoundError:
        torch = None
    blockers = []
    if any(not path.exists() for path in result_files):
        blockers.append("Required suite did not produce its execution report")
    if sys.version_info[:2] != (3, 12):
        blockers.append("Target Python 3.12 was not used")
    if torch is None or torch.split("+")[0] != "2.6.0":
        blockers.append("Target Torch 2.6.0 was not used")
    if args.host_selector_workaround:
        blockers.append("Host-specific test event-loop workaround was used")
    if not args.require_stack or any(not environment.get(key) for key in required):
        blockers.append("Required isolated stack endpoints were not all enabled")
    if counts["skipped"]:
        blockers.append("Required suite contains skipped cases")
    checks_passed = all(check["passed"] for check in checks)
    if not checks_passed:
        blockers.append("One or more executable checks failed")
    accepted = checks_passed and counts["tests"] > 0 and not blockers
    report: dict[str, object] = {
              "status": "FUNCTIONAL_BACKEND_ACCEPTED" if accepted else "FULL_BACKEND_NOT_ACCEPTED",
              "local_checks_passed": checks_passed, "functional_backend_accepted": accepted,
              "production_accepted": False, "python": sys.version.split()[0], "torch": torch,
              "pytest": counts, "skipped_cases": skipped_cases, "checks": checks, "acceptance_blockers": blockers,
              "separate_qualifications": SEPARATE_QUALIFICATIONS if args.require_stack else {},
              "external_provider_qualifications": {
                  node: {"capability": capability, "status": "NOT_RUN",
                         "reason": "Requires an independently approved external fixture"}
                  for node, capability in EXTERNAL_PROVIDER_CASES.items()
              } if args.require_stack else {},
              "production_gates": ["Qualified immutable images/dependency locks and security evidence",
                                   "Approved capacity/SLO/retention/restore objectives and executed qualification"]}
    if not (output/"junit.xml").exists():
        incomplete = summarize_pytest_log(output/"pytest.log")
        if incomplete is not None:
            report["incomplete_pytest"] = incomplete
    (output/"result.json").write_text(json.dumps(report, indent=2)+"\n")
    print(report["status"]+"; report: "+str(output/"result.json"))
    return 0 if accepted or checks_passed and not args.require_stack else 1


if __name__ == "__main__":
    raise SystemExit(main())
