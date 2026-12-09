"""Bind existing qualification reports to one Actions campaign and summarize its gates."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

from scripts.k8s_acceptance_contract import (
    CHECKS,
    LINEAGE_ASSERTIONS,
    LINEAGE_PHASES,
    TRAINING_CHECKS,
    TRAINING_FAULT_CODES,
    TRAINING_FAULT_PHASES,
    validate_durable_finish,
)
from scripts.k8s_acceptance_contract import validate as validate_k8s

SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"[0-9a-f]{64}")
IMAGE = re.compile(r"sha256:[0-9a-f]{64}")
NUMBER = re.compile(r"[1-9][0-9]{0,19}")
IDENTIFIER = re.compile(r"[A-Za-z0-9_.:-]{1,180}")
MAX_REPORT = 4 * 1024 * 1024
C3_EXTERNAL = {9, 10, 67, 69, 70}
STANDARD = {
    "docs",
    "init",
    "contracts-sqlite",
    "contracts-postgres",
    "ingestion-container",
    "deployment-image",
    "backend",
    "build-ca",
    "frontend",
    "policy",
    "k8s-foundation",
    "k8s-runtime",
}
FULL = STANDARD | {
    "c1",
    "c2",
    "c3-disabled",
    "c3-empty",
    "c3-disabled-repeat",
    "catalog",
    "upgrade",
    "contracts-disabled",
}
# The existing playbook owns the gates. These entries reference the producers
# that can supply evidence for them, independently of the orchestration status.
GATE_JOBS = {
    2: ("k8s-foundation", "frontend"),
    3: ("backend",),
    4: ("contracts-sqlite", "contracts-postgres", "ingestion-container", "deployment-image"),
    5: ("contracts-sqlite", "contracts-postgres"),
    6: ("init",),
    7: ("k8s-foundation",),
    8: ("frontend", "build-ca", "contracts-disabled", "c3-disabled"),
    9: ("c1",),
    10: ("c2",),
    11: (
        "c1",
        "c2",
        "frontend",
        "policy",
        "docs",
        "catalog",
        "c3-disabled",
        "c3-empty",
        "c3-disabled-repeat",
    ),
    15: ("k8s-runtime",),
    16: ("k8s-runtime",),
    17: ("backend", "c2", "c3-disabled", "c3-empty", "k8s-runtime"),
    18: ("backend", "c3-disabled", "c3-empty", "k8s-runtime"),
    28: ("docs",),
}
SITE_GATES = {
    **{f"G{i:02}": "production-shaped" for i in (12, 13, 14, 20)},
    **{f"G{i:02}": "enterprise" for i in (19, 21, 22, 23, 24, 25, 27)},
}
REPORTS = {
    "backend": ("backend.json", "recovery.json", "contracts.json"),
    "c1": ("c1.json",),
    "c2": ("c2-config.json", "c2.json"),
    "c3-disabled": ("c3-config.json", "c3.json"),
    "c3-empty": ("c3-config.json", "c3.json"),
    "c3-disabled-repeat": ("c3-config.json", "c3.json"),
    "catalog": ("catalog.json",),
    "upgrade": ("upgrade.json",),
    "k8s-runtime": ("k8s.json",),
    "contracts-disabled": ("contracts.json",),
}


class EvidenceError(ValueError):
    """A static, safe error category following a rejected qualification input."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise EvidenceError(code)


def bounded_bytes(path: Path) -> bytes:
    require(path.is_file() and not path.is_symlink(), "REPORT_MISSING")
    with path.open("rb") as data:
        value = data.read(MAX_REPORT + 1)
    require(0 < len(value) <= MAX_REPORT, "REPORT_SIZE")
    return value


def unique_object(pairs: list[tuple[str, Any]]) -> dict:
    values: dict = {}
    for key, value in pairs:
        require(key not in values, "REPORT_DUPLICATE_FIELD")
        values[key] = value
    return values


def reject_constant(_value: str) -> None:
    raise EvidenceError("REPORT_NONFINITE_NUMBER")


def read_json(path: Path) -> dict:
    value = json.loads(
        bounded_bytes(path), object_pairs_hook=unique_object, parse_constant=reject_constant
    )
    require(isinstance(value, dict), "REPORT_SHAPE")
    return value


def sha256(path: Path) -> str:
    return hashlib.sha256(bounded_bytes(path)).hexdigest()


def valid(pattern: re.Pattern, value: object) -> bool:
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def write_json(path: Path, value: dict) -> None:
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def count_summary(counts: dict, total: str, failed: str, *, flaky: str | None = None) -> bool:
    fields = ("passed", total, failed, "skipped", "errors" if flaky is None else flaky)
    return (
        isinstance(counts, dict)
        and all(type(counts.get(key)) is int for key in fields)
        and counts["passed"] > 0
        and counts[total] == counts["passed"]
        and all(counts[key] == 0 for key in fields[2:])
    )


def runtime_identity(report: dict, candidate: str, *, passing: bool = True) -> None:
    require(report.get("source_revision") == candidate, "RUNTIME_SOURCE_MISMATCH")
    if passing:
        require(report.get("status") == "PASS", "RUNTIME_NOT_PASSED")


def contract_identity(report: dict, candidate: str) -> None:
    require(
        report.get("provenance_status") == "VERIFIED"
        and report.get("source_revision") == candidate,
        "CONTRACT_PROVENANCE",
    )
    entries = report["contracts"]
    require(set(entries) == {"management", "prediction"}, "CONTRACT_COUNT")
    require(
        all(valid(DIGEST, value.get("sha256")) for value in entries.values()),
        "CONTRACT_DIGEST",
    )


def verify_c3(report: dict, key: str, candidate: str) -> None:
    runtime_identity(report, candidate)
    require(
        report.get("cleanup") == "PASS"
        and report.get("empty_catalog") is (key == "c3-empty")
        and valid(re.compile(r"ml-c3-[0-9a-f]{16}"), report.get("project")),
        "C3_PROFILE_OR_CLEANUP",
    )
    require(
        {name: row["status"] for name, row in report["scenarios"].items()}
        == {f"C3-V{i:02}": "NOT_RUN" if i in C3_EXTERNAL else "PASS" for i in range(1, 71)},
        "C3_CHECKPOINTS",
    )
    contracts = report["contracts"]
    require(
        contracts.get("provenance") == "VERIFIED"
        and contracts.get("source_revision") == candidate
        and contracts.get("ingestion_enabled") is True
        and set(contracts["sha256"]) == {"management", "prediction"}
        and all(valid(DIGEST, value) for value in contracts["sha256"].values()),
        "C3_CONTRACT_PROVENANCE",
    )
    require(
        report["training_runtime"]["timeline"][-1]["tracking"]["FINISH"] == "DONE",
        "C3_FINISH_NOT_DONE",
    )
    require(valid(IMAGE, report["runtime_image_ids"]["frontend"]), "C3_FRONTEND_IMAGE")


def verify_reports(key: str, root: Path, candidate: str) -> dict:
    data = {name: read_json(root / name) for name in REPORTS.get(key, ())}
    if key == "backend":
        report = data["backend.json"]
        require(
            report.get("status") == "FUNCTIONAL_BACKEND_ACCEPTED"
            and report.get("functional_backend_accepted") is True
            and count_summary(report["pytest"], "tests", "failures"),
            "BACKEND_ACCEPTANCE",
        )
        recovery = data["recovery.json"]
        require(
            recovery.get("sync_after") == "DONE"
            and recovery.get("run_after") == "FINISHED"
            and recovery.get("fit_count")
            == recovery.get("remote_version_count")
            == recovery.get("remote_run_count")
            == 1,
            "BACKEND_DURABLE_FINISH",
        )
        contract_identity(data["contracts.json"], candidate)
    elif key == "contracts-disabled":
        contract_identity(data["contracts.json"], candidate)
    elif key == "c1":
        report = data["c1.json"]
        require(
            report.get("schema_version") == "fe-pr03-sanitized-summary-v1"
            and report.get("status") == "PASSED"
            and count_summary(report["counts"], "total", "failed", flaky="flaky")
            and not report["violations"]
            and any(
                test["title"].startswith("S07:")
                and test["outcome"] == "expected"
                and test["result_status"] == "passed"
                for test in report["tests"]
            ),
            "C1_SCENARIOS",
        )
    elif key == "c2":
        config, report = data["c2-config.json"], data["c2.json"]
        runtime_identity(config, candidate, passing=False)
        runtime_identity(report, candidate)
        require(
            config.get("status") == "NOT_RUN"
            and report.get("cleanup") == "PASS"
            and {name: row["status"] for name, row in report["scenarios"].items()}
            == {f"S{i:02}": "PASS" for i in range(1, 21)}
            and report["tracking"]["status"] == "FINISHED"
            and valid(DIGEST, report["tracking"]["verified_bundle_digest"]),
            "C2_SCENARIOS_OR_TRACKING",
        )
    elif key.startswith("c3-"):
        config = data["c3-config.json"]
        runtime_identity(config, candidate, passing=False)
        require(
            config.get("status") == "NOT_RUN"
            and config.get("empty_catalog") is (key == "c3-empty"),
            "C3_CONFIG_PROFILE",
        )
        verify_c3(data["c3.json"], key, candidate)
    elif key == "catalog":
        report = data["catalog.json"]
        runtime_identity(report, candidate)
        require(
            report.get("rendered_nginx_verified") is True
            and len(report["scenarios"]) == 11
            and len({row["name"] for row in report["scenarios"]}) == 11
            and all(row["result"] == "PASS" for row in report["scenarios"])
            and report["cleanup"]["verified"] is True
            and report["cleanup"]["active_children_after"] == 0,
            "CATALOG_SCENARIOS_OR_CLEANUP",
        )
    elif key == "upgrade":
        report = data["upgrade.json"]
        runtime_identity(report, candidate)
        phases = (
            "fresh_install",
            "existing_volume_upgrade",
            "hybrid_qualification",
            "legacy_ml_data_preservation",
            "postgresql_identity_recreation_preservation",
        )
        require(
            all(report[phase]["result"] == "PASS" for phase in phases)
            and report["existing_volume_upgrade"]["volume_preserved"] is True
            and report["cleanup"]["verified"] is True
            and bool(report["negative_scenarios"])
            and all(row["result"] == "PASS" for row in report["negative_scenarios"]),
            "UPGRADE_SCENARIOS_OR_CLEANUP",
        )
    elif key == "k8s-runtime":
        report = data["k8s.json"]
        runtime_identity(report, candidate, passing=False)
        validate_k8s(report)
        validate_durable_finish(
            report["ebm_lineage"], report["ebm_durable_finish"], report["jobs"][-1]
        )
        require(report.get("qualification_revision") == candidate, "K8S_QUALIFICATION_SOURCE")
    return data


def git_identity(candidate: str) -> dict:
    require(valid(SHA, candidate), "INVALID_CANDIDATE")
    observed = subprocess.check_output(
        ["git", "rev-parse", "HEAD", "HEAD^{tree}"], text=True, timeout=10
    ).splitlines()
    require(
        len(observed) == 2 and observed[0] == candidate and valid(SHA, observed[1]),
        "CHECKOUT_MISMATCH",
    )
    return {"candidate": candidate, "checkout": observed[0], "tree": observed[1]}


def capacity() -> dict[str, int | str]:
    memory = Path("/proc/meminfo").read_text().splitlines()
    record: dict[str, int | str] = {
        "cpus": os.cpu_count() or 1,
        "available_memory_bytes": next(
            (int(row.split()[1]) * 1024 for row in memory if row.startswith("MemAvailable:")), 0
        ),
        "workspace_free_bytes": shutil.disk_usage(".").free,
    }
    try:
        root = subprocess.check_output(
            ["docker", "info", "--format", "{{.DockerRootDir}}"],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=8,
        ).strip()
        if re.fullmatch(r"/[A-Za-z0-9_./-]{1,160}", root):
            record["docker_free_bytes"] = shutil.disk_usage(root).free
            if root == "/var/lib/docker":
                record["docker_root"] = root
    except (OSError, subprocess.SubprocessError):
        pass
    return record


def run_identity() -> dict:
    run, attempt = (os.environ.get(key, "") for key in ("GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT"))
    require(valid(NUMBER, run) and valid(NUMBER, attempt), "ACTIONS_RUN_IDENTITY")
    return {"run_id": run, "attempt": attempt}


def begin(state: Path, candidate: str, gate: str, runner: str) -> None:
    require(gate in FULL and runner == "github-hosted", "RUNNER_OR_GATE")
    state.mkdir(mode=0o700, parents=True, exist_ok=False)
    identity = {
        **git_identity(candidate),
        **run_identity(),
        "gate": gate,
        "runner": runner,
        "job": os.environ["GITHUB_JOB"],
        "workflow_sha": os.environ["GITHUB_WORKFLOW_SHA"],
        "started_at": int(time.time()),
        "before": capacity(),
    }
    write_json(state / "start.json", identity)
    print(f"::notice title=MQR candidate::{gate} {candidate} tree {identity['tree']}")


def finish(state: Path, candidate: str, gate: str, status: str, inputs: list[str]) -> int:
    proof = read_json(state / "start.json")
    require(proof["gate"] == gate and proof["candidate"] == candidate, "RECEIPT_JOB_MISMATCH")
    require(status in {"success", "failure", "cancelled"}, "ACTIONS_JOB_STATUS")
    proof.update(
        status=status,
        elapsed_seconds=int(time.time()) - proof["started_at"],
        after=capacity(),
        artifacts={},
    )
    output = state / "receipt"
    output.mkdir(mode=0o700)
    # Copy only opt-in reports named in the producer contract. Existing artifact
    # uploads still retain their original evidence and access policy.
    for item in inputs:
        name, path = item.split("=", 1)
        require(name in REPORTS.get(gate, ()) and name not in proof["artifacts"], "ARTIFACT_NAME")
        source = Path(path)
        if source.is_file():
            (output / name).write_bytes(bounded_bytes(source))
            proof["artifacts"][name] = sha256(output / name)
    error = None
    if status == "success":
        try:
            require(git_identity(candidate)["tree"] == proof["tree"], "FINAL_CHECKOUT_MISMATCH")
            verify_reports(gate, output, candidate)
        except (
            EvidenceError,
            KeyError,
            TypeError,
            ValueError,
            IndexError,
            OSError,
            AttributeError,
        ):
            error = "INVALID_OR_MISSING_JOB_EVIDENCE"
    proof["validation_error"] = error
    write_json(output / "receipt.json", proof)
    print(f"::notice title=MQR receipt::{gate} {status} {error or 'RECORDED'}")
    return int(error is not None)


def failed_junit(path: Path) -> list[str]:
    if not path.exists():
        return []
    data = bounded_bytes(path).decode("utf-8")
    require("<!DOCTYPE" not in data and "<!ENTITY" not in data and "\x00" not in data, "JUNIT_DTD")
    failures = []
    for node in ET.fromstring(data).iter("testcase"):
        if node.find("failure") is None and node.find("error") is None:
            continue
        identifier = f"{node.get('classname', '')}::{node.get('name', '').split('[', 1)[0]}"
        # Pytest-generated test identifiers only. Discard all human-provided
        # parameter values, element bodies, messages, properties and URLs.
        if re.fullmatch(r"tests(?:\.[A-Za-z0-9_]+)+::test_[A-Za-z0-9_]+", identifier):
            failures.append(identifier)
    return sorted(set(failures))[:30]


def safe_k8s_failure(report: dict) -> dict:
    """Only codes and checkpoints owned by the governed runner may be announced."""
    allowed_codes = {
        *TRAINING_FAULT_CODES,
        *LINEAGE_ASSERTIONS.values(),
        "INVALID_ACCEPTANCE_EVIDENCE",
        "UNEXPECTED_ERROR",
        "TRACKER_TERMINAL_SYNC_BLOCKED",
        "EBM_DURABLE_FINISH_NOT_DONE",
        "EBM_DURABLE_FINISH_LINEAGE_CHANGED",
    }
    safe: dict = {
        "code": "UNCLASSIFIED",
        "checkpoint": "unavailable",
        "phase": "unavailable",
    }
    for key, destination, allowed in (
        ("error_code", "code", allowed_codes),
        ("scenario", "checkpoint", {"bootstrap", "finalize", *CHECKS, *TRAINING_CHECKS}),
        ("phase", "phase", {*LINEAGE_PHASES, *TRAINING_FAULT_PHASES, "runner"}),
    ):
        item = report.get(key)
        if isinstance(item, str) and item in allowed:
            safe[destination] = item
    if type(exit_code := report.get("exit_code")) is int and -64 <= exit_code <= 255:
        safe["exit_code"] = exit_code
    return safe


def read_receipt(root: Path, key: str, identity: dict) -> tuple[str, dict]:
    directory = root / f"mqr-receipt-{identity['attempt']}-{key}"
    if not directory.is_dir():
        return "BLOCKED", {}
    if directory.is_symlink():
        return "FAIL", {}
    try:
        receipt = read_json(directory / "receipt.json")
        require(
            all(receipt.get(name) == value for name, value in identity.items())
            and receipt["gate"] == key
            and receipt["runner"] == "github-hosted"
            and valid(IDENTIFIER, receipt["job"])
            and valid(SHA, receipt["workflow_sha"]),
            "RECEIPT_PROVENANCE",
        )
        state = {"success": "PASS", "failure": "FAIL", "cancelled": "BLOCKED"}[receipt["status"]]
        require(
            type(receipt["started_at"]) is int and type(receipt["elapsed_seconds"]) is int,
            "RECEIPT_CLOCK",
        )
        require(
            0 <= receipt["elapsed_seconds"] <= 90 * 60
            and 0 <= time.time() - receipt["started_at"] <= 6 * 60 * 60,
            "STALE_JOB_EVIDENCE",
        )
        for name, digest in receipt["artifacts"].items():
            require(
                name in REPORTS.get(key, ()) and sha256(directory / name) == digest,
                "ARTIFACT_INTEGRITY",
            )
        require(receipt["validation_error"] is None, "PRODUCER_REJECTED_EVIDENCE")
        if state == "PASS":
            require(set(receipt["artifacts"]) == set(REPORTS.get(key, ())), "MISSING_RAW_REPORT")
            verify_reports(key, directory, identity["candidate"])
        return state, receipt
    except (EvidenceError, OSError, KeyError, ValueError, TypeError, IndexError, AttributeError):
        return "FAIL", {}


def combine(statuses: list[str]) -> str:
    for status in ("FAIL", "BLOCKED", "NOT_RUN"):
        if status in statuses:
            return status
    return "PASS"


def summarize(root: Path, identity: dict, profile: str, upstream: dict) -> dict:
    expected = FULL if profile == "FULL" else STANDARD
    results = {key: read_receipt(root, key, identity) for key in sorted(expected)}
    jobs = {key: status for key, (status, _) in results.items()}
    producers = {"documentation", "ml", "frontend", "foundation", "governed"}
    if profile == "FULL":
        producers |= {"reference", "contracts"}
    require(set(upstream) == producers, "UPSTREAM_INVENTORY")
    conclusions = [
        dict(success="PASS", failure="FAIL", cancelled="BLOCKED", skipped="BLOCKED")[s]
        for s in upstream.values()
    ]
    repeat = "NOT_RUN"
    if profile == "FULL":
        repeat_keys = ("c3-disabled", "c3-empty", "c3-disabled-repeat")
        repeat = combine([jobs[k] for k in repeat_keys])
        if repeat == "PASS":
            projects = [
                read_json(root / f"mqr-receipt-{identity['attempt']}-{k}" / "c3.json")["project"]
                for k in repeat_keys
            ]
            repeat = "PASS" if len(set(projects)) == 3 else "FAIL"
    gates = {f"G{i:02}": "BLOCKED" for i in range(1, 31)}
    gates["G01"] = "PASS"
    for number, names in GATE_JOBS.items():
        states = [jobs.get(name, "NOT_RUN") for name in names]
        if number == 11:
            states.append(repeat)
        gates[f"G{number:02}"] = combine(states)
    heavy = {
        "backend",
        "c1",
        "c2",
        "c3-disabled",
        "c3-empty",
        "c3-disabled-repeat",
        "catalog",
        "upgrade",
        "k8s-runtime",
    }
    resource_evidence = []
    for key in sorted(heavy):
        if key not in results:
            resource_evidence.append("NOT_RUN")
            continue
        state, receipt = results[key]
        measured = all(
            type(receipt.get(point, {}).get("docker_free_bytes")) is int
            for point in ("before", "after")
        )
        resource_evidence.append(state if measured or state == "FAIL" else "BLOCKED")
    gates["G26"] = combine(resource_evidence)
    campaign = combine(
        [
            *jobs.values(),
            *conclusions,
            *([repeat, gates["G26"]] if profile == "FULL" else []),
        ]
    )
    gates["G29"] = campaign
    return {
        "schema_version": 1,
        **identity,
        "profile": profile,
        "campaign": campaign,
        "release": "BLOCKED",
        "jobs": jobs,
        "gates": gates,
        "recorded_at": int(time.time()),
        "c3_repeatability": repeat,
        "synthetic_hybrid_postgresql": jobs.get("upgrade", "NOT_RUN"),
        "receipts": {key: receipt for key, (_, receipt) in results.items() if receipt},
    }


def enroll_site(
    full: dict, evidence_path: Path, seal: str, origin: str, candidate: str, tree: str
) -> dict:
    require(valid(DIGEST, seal) and valid(NUMBER, origin), "SITE_APPROVAL_REQUIRED")
    require(sha256(evidence_path) == seal, "SITE_APPROVED_DIGEST_MISMATCH")
    evidence = read_json(evidence_path)
    now = time.time()
    require(
        full.get("schema_version") == 1
        and full.get("profile") == "FULL"
        and full.get("candidate") == full.get("checkout") == candidate
        and full.get("tree") == tree
        and full.get("campaign") == "PASS"
        and full.get("run_id") == os.getenv("FULL_RUN")
        and full.get("attempt") == os.getenv("FULL_RUN_ATTEMPT")
        and set(full["gates"]) == {f"G{i:02}" for i in range(1, 31)}
        and set(full["gates"].values()) <= {"PASS", "FAIL", "BLOCKED", "NOT_RUN"}
        and set(full["jobs"]) == FULL
        and set(full["jobs"].values()) == {"PASS"}
        and 0 <= now - full["recorded_at"] <= 7 * 86400,
        "SITE_FULL_EVIDENCE_REQUIRED",
    )
    require(
        evidence.get("schema_version") == 1
        and evidence.get("candidate") == candidate
        and evidence.get("origin_run_id") == origin
        and type(evidence.get("recorded_at")) is int
        and 0 <= now - evidence["recorded_at"] <= 7 * 86400
        and set(evidence["gates"]) == set(SITE_GATES),
        "SITE_EVIDENCE_IDENTITY",
    )
    site_gates = {}
    for name, scope in SITE_GATES.items():
        value = evidence["gates"][name]
        require(
            value["scope"] == scope
            and valid(DIGEST, value["receipt_sha256"])
            and value["status"] in {"PASS", "FAIL", "BLOCKED", "NOT_RUN"},
            "SITE_SCOPE_OR_STATUS",
        )
        source = evidence_path.with_name(f"{name}.json")
        require(sha256(source) == value["receipt_sha256"], "SITE_GATE_DIGEST")
        detail = read_json(source)
        require(
            all(
                detail.get(k) == v
                for k, v in {
                    "candidate": candidate,
                    "gate": name,
                    "scope": scope,
                    "status": value["status"],
                }.items()
            ),
            "SITE_GATE_IDENTITY",
        )
        site_gates[name] = value["status"]
    gates = {**full["gates"], **site_gates}
    gates["G30"] = combine(
        [
            *[state for name, state in gates.items() if name != "G30"],
            "PASS" if evidence.get("release_approval") == "APPROVED" else "BLOCKED",
        ]
    )
    return {
        **full,
        "profile": "SITE",
        "gates": gates,
        "campaign": gates["G30"],
        "release": gates["G30"],
        "site_origin_run_id": origin,
        "site_evidence_sha256": seal,
    }


def publish(ledger: dict, destination: Path) -> int:
    destination.mkdir(mode=0o700, parents=True, exist_ok=True)
    write_json(destination / "ledger.json", ledger)
    lines = [
        "# MVP qualification",
        "",
        f"Candidate: `{ledger['candidate']}`",
        f"Profile: **{ledger['profile']}**",
        f"Campaign: **{ledger['campaign']}**",
        f"Release evidence: **{ledger['release']}**",
        "",
        "| Gate | Result |",
        "| --- | --- |",
        *[f"| {gate} | {state} |" for gate, state in sorted(ledger["gates"].items())],
        "",
    ]
    summary = "\n".join(lines)
    (destination / "summary.md").write_text(summary, encoding="utf-8")
    if path := os.getenv("GITHUB_STEP_SUMMARY"):
        with Path(path).open("a", encoding="utf-8") as output:
            output.write(summary)
    return int(ledger["campaign"] != "PASS")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "action",
        choices=("begin", "finish", "junit", "k8s-diagnostic", "summarize", "site", "capacity"),
    )
    parser.add_argument("--candidate")
    parser.add_argument("--gate")
    parser.add_argument("--runner")
    parser.add_argument("--state", type=Path)
    parser.add_argument("--status")
    parser.add_argument("--report", action="append", default=[])
    parser.add_argument("--path", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--profile", choices=("STANDARD", "FULL"))
    parser.add_argument("--upstream")
    args = parser.parse_args()
    try:
        if args.action == "begin":
            begin(args.state, args.candidate, args.gate, args.runner)
        elif args.action == "finish":
            return finish(args.state, args.candidate, args.gate, args.status, args.report)
        elif args.action == "junit":
            for test in failed_junit(args.path):
                print(f"::error title=Backend test failed::{test}")
        elif args.action == "k8s-diagnostic":
            if args.path.is_file():
                evidence = safe_k8s_failure(read_json(args.path))
                print(f"::notice title=MQR governed failure::{json.dumps(evidence)}")
        elif args.action == "capacity":
            print(json.dumps(capacity(), sort_keys=True))
        elif args.action == "site":
            identity = git_identity(args.candidate)
            try:
                ledger = enroll_site(
                    read_json(args.state),
                    args.path,
                    os.getenv("SITE_SEAL", ""),
                    os.getenv("SITE_ORIGIN", ""),
                    identity["candidate"],
                    identity["tree"],
                )
            except (
                EvidenceError,
                KeyError,
                ValueError,
                TypeError,
                IndexError,
                OSError,
                AttributeError,
            ):
                ledger = {
                    "schema_version": 1,
                    **identity,
                    **run_identity(),
                    "profile": "SITE",
                    "campaign": "BLOCKED",
                    "release": "BLOCKED",
                    "gates": {f"G{i:02}": "BLOCKED" for i in range(1, 31)},
                    "recorded_at": int(time.time()),
                    "error_category": "SITE_EVIDENCE_NOT_ENROLLED",
                }
            return publish(ledger, args.output)
        else:
            ledger = summarize(
                args.path,
                {**git_identity(args.candidate), **run_identity()},
                args.profile,
                json.loads(args.upstream),
            )
            return publish(ledger, args.output)
    except (
        EvidenceError,
        OSError,
        ValueError,
        KeyError,
        TypeError,
        IndexError,
        ET.ParseError,
        subprocess.SubprocessError,
    ):
        print(
            "::error title=MQR evidence::Qualification evidence could not be validated",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
