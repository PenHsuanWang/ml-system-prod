"""Fail closed on incomplete or mixed-source engineering acceptance evidence."""

import json
import re

CHECKS = (
    "synthetic_raw_snapshots_and_verified_dataset_builder",
    "http_idempotency_outbox_real_pod_fit_evaluation",
    "tenant_permission_and_explicit_approval_fences",
    "explicit_http_approval_native_activation_gateway_prediction",
    "serving_pod_and_active_resource_recovery_without_reactivation",
    "control_gateway_restart_preserves_durable_route",
    "real_quality_rejection_cannot_be_approved",
    "candidate_auth_failure_fenced_retired_active_route_preserved",
    "approved_update_and_rollback_with_confirmed_retirement",
    "ebm_raw_builder_worker_mlflow_evaluation_approval_native_inference",
    "two_global_serving_reservations_remain_enforced",
    "same_stack_training_faults_do_not_change_active_serving",
)
TRAINING_CHECKS = (
    "real_mlp_management_outbox_worker_and_manual_ack",
    "real_ebm_same_pod_runtime_contract",
    "cancel_confirms_compute_group_stop_before_ack",
    "guardian_wall_deadline_terminates_paused_compute",
    "worker_crash_control_recovers_same_fit_and_redelivery_ack",
    "redis_outage_preserves_terminal_sql_and_deferred_delivery",
    "normal_supervisor_pod_drain_confirms_stop_and_new_pod_identity",
)
TRAINING_FAULT_DIAGNOSTIC = "K8S_TRAINING_FAULT_FAILURE "
TRAINING_FAULT_PHASES = (
    "training_faults.invoke",
    "training_faults.config",
    "training_faults.operator_create",
    "training_faults.operator_ready",
    "training_faults.fixture_init",
    "training_faults.scenario",
    "training_faults.finalize",
    "training_faults.validate",
)
TRAINING_FAULT_CATEGORIES = {
    "configuration",
    "dependency_error",
    "import_error",
    "kubernetes",
    "subprocess_exit",
    "timeout",
    "validation",
}
TRAINING_FAULT_CODES = {
    "CHILD_MODULE_IMPORT_FAILED",
    "DEADLINE_EXCEEDED",
    "INVALID_INVOCATION_OR_CONFIG",
    "INVALID_TRAINING_RECEIPT",
    "KUBERNETES_COMMAND_FAILED",
    "MISSING_OPTIONAL_DEPENDENCY",
    "MISSING_TRAINING_RECEIPT",
    "OPERATOR_READINESS_FAILED",
    "SUBPROCESS_FAILED",
    "TRAINING_FAULT_ASSERTION_FAILED",
}
LINEAGE_ASSERTIONS = {
    "lineage.version_identity": "TRACKER_VERSION_RUN_MISMATCH",
    "lineage.manifest_digest": "TRACKER_MANIFEST_MISMATCH",
    "lineage.run_identity": "TRACKER_RUN_IDENTITY_MISMATCH",
    "lineage.tracking_dataset_digest": "TRACKER_DATASET_MISMATCH",
    "lineage.terminal_sync": "TRACKER_TERMINAL_STATE_CONFLICT",
    "lineage.bundle_dataset_digest": "BUNDLE_DATASET_MISMATCH",
    "lineage.finish_obligation": "TRACKER_FINISH_OBLIGATION_MISMATCH",
}
TERMINAL_OBSERVATION_SECONDS = 75
RUN_STATUSES = {"RUNNING", "FINISHED", "FAILED", "KILLED", "SCHEDULED"}
FINISH_STATES = ("PENDING", "DONE", "BLOCKED")
LINEAGE_PHASES = (
    "operator.initialize",
    "registry.binding_lookup",
    "registry.version_search",
    "lineage.version_identity",
    "lineage.manifest_digest",
    "tracking.run_observation",
    "lineage.run_identity",
    "lineage.tracking_dataset_digest",
    "lineage.terminal_sync",
    "artifact.materialize",
    "artifact.verify",
    "lineage.bundle_dataset_digest",
    "lineage.finish_obligation",
    "operator.result",
    "operator.cleanup",
)
LEGACY_LINEAGE_PHASES = (
    "operator.initialize",
    "registry.binding_lookup",
    "tracking.run_lookup",
    "registry.version_search",
    "artifact.materialize",
    "artifact.verify",
    "lineage.run_identity",
    "lineage.manifest_digest",
    "lineage.bundle_dataset_digest",
    "lineage.tracking_dataset_digest",
    "operator.result",
    "operator.cleanup",
)
LINEAGE_DIAGNOSTIC = "K8S_ACCEPTANCE_LINEAGE_FAILURE "
LINEAGE_CATEGORIES = {
    "artifact_error",
    "domain_error",
    "io_error",
    "key_error",
    "mlflow_sdk",
    "mlflow_transport",
    "timeout",
    "unexpected",
    "validation",
}
LINEAGE_CODES = {
    *LINEAGE_ASSERTIONS.values(),
    "TRACKER_LINEAGE_MISMATCH",  # Legacy receipt
    "TRACKER_TERMINAL_SYNC_TIMEOUT",
    "TRACKER_TERMINAL_SYNC_BLOCKED",
    "ARTIFACT_VERIFICATION_FAILURE",
    "AUTHENTICATION_FAILURE",
    "AUTHORIZATION_FAILURE",
    "CONNECTION_FAILURE",
    "DEPENDENCY_TIMEOUT",
    "DEPENDENCY_UNAVAILABLE",
    "FORBIDDEN",
    "INVALID_REQUEST",
    "INVALID_VALUE",
    "LOCAL_CONFIGURATION_INVALID",
    "LOCAL_EXEC_FAILED",
    "LOCAL_PREFLIGHT_FAILED",
    "MISSING_LINEAGE_FIELD",
    "NOT_FOUND",
    "RATE_LIMITED",
    "REGISTRATION_CONFLICT",
    "REMOTE_ALREADY_EXISTS",
    "REMOTE_NOT_FOUND",
    "REQUEST_REJECTED",
    "UNEXPECTED_ERROR",
}


def parse_lineage_failure(stderr):
    """Accept only fixed, typed fields from the bounded operator marker."""
    for line in reversed((stderr or "")[-65536:].splitlines()):
        if not line.startswith(LINEAGE_DIAGNOSTIC):
            continue
        payload = line[len(LINEAGE_DIAGNOSTIC) :]
        if len(payload) > 512:
            return None
        try:
            value = json.loads(payload)
        except (ValueError, RecursionError):
            return None
        if (
            not isinstance(value, dict)
            or value.get("phase") not in (*LINEAGE_PHASES, *LEGACY_LINEAGE_PHASES)
            or not isinstance(value.get("exception_category"), str)
            or value["exception_category"] not in LINEAGE_CATEGORIES
            or not isinstance(value.get("error_code"), str)
            or value["error_code"] not in LINEAGE_CODES
        ):
            return None
        safe = {key: value[key] for key in ("phase", "exception_category", "error_code")}
        if type(status := value.get("http_status")) is int and 400 <= status <= 599:
            safe["http_status"] = status
        if type(retryable := value.get("retryable")) is bool:
            safe["retryable"] = retryable
        for name in ("initial_run_status", "run_status"):
            status = value.get(name)
            if isinstance(status, str) and status in RUN_STATUSES:
                safe[name] = status
        if value.get("finish_state") in FINISH_STATES:
            safe["finish_state"] = value["finish_state"]
        elapsed = value.get("terminal_elapsed_ms")
        if type(elapsed) is int and 0 <= elapsed <= TERMINAL_OBSERVATION_SECONDS * 1000:
            safe["terminal_elapsed_ms"] = elapsed
        return safe
    return None


def extract_completed_training_checks(training_report):
    """Return only verified allowlisted checkpoint names present in a child training receipt."""
    if not isinstance(training_report, dict):
        return []
    raw_checks = training_report.get("checks")
    if not isinstance(raw_checks, list):
        return []
    allowed = set(TRAINING_CHECKS)
    seen = set()
    completed = []
    for item in raw_checks:
        if isinstance(item, str) and item in allowed and item not in seen:
            completed.append(item)
            seen.add(item)
    return completed


def parse_training_fault_failure(stderr, *, exit_code=None):
    """Classify training-fault child failures using strictly allowlisted fields."""
    tail = (stderr or "")[-65536:]
    for line in reversed(tail.splitlines()):
        if not line.startswith(TRAINING_FAULT_DIAGNOSTIC):
            continue
        payload = line[len(TRAINING_FAULT_DIAGNOSTIC) :]
        if len(payload) > 512:
            continue
        try:
            value = json.loads(payload)
        except (ValueError, RecursionError):
            continue
        if (
            isinstance(value, dict)
            and value.get("phase") in TRAINING_FAULT_PHASES
            and value.get("exception_category") in TRAINING_FAULT_CATEGORIES
            and value.get("error_code") in TRAINING_FAULT_CODES
        ):
            safe = {key: value[key] for key in ("phase", "exception_category", "error_code")}
            failed_check = value.get("failed_check")
            if isinstance(failed_check, str) and failed_check in TRAINING_CHECKS:
                safe["failed_check"] = failed_check
            return safe

    if re.search(
        r"ModuleNotFoundError:\s+No module named ['\"]scripts(?:\.[^'\"]*)?['\"]", tail
    ) or ("ImportError:" in tail and "scripts." in tail):
        return {
            "phase": "training_faults.invoke",
            "exception_category": "import_error",
            "error_code": "CHILD_MODULE_IMPORT_FAILED",
        }
    if re.search(r"ModuleNotFoundError:\s+No module named ['\"][^'\"]+['\"]", tail):
        return {
            "phase": "training_faults.invoke",
            "exception_category": "dependency_error",
            "error_code": "MISSING_OPTIONAL_DEPENDENCY",
        }
    if exit_code == 2 and ("usage:" in tail or "error:" in tail):
        return {
            "phase": "training_faults.config",
            "exception_category": "configuration",
            "error_code": "INVALID_INVOCATION_OR_CONFIG",
        }
    if "training-qualification-operator" in tail and (
        "Timed out" in tail or "TimeoutError" in tail
    ):
        return {
            "phase": "training_faults.operator_ready",
            "exception_category": "kubernetes",
            "error_code": "OPERATOR_READINESS_FAILED",
        }
    if "AssertionError" in tail:
        return {
            "phase": "training_faults.scenario",
            "exception_category": "validation",
            "error_code": "TRAINING_FAULT_ASSERTION_FAILED",
        }
    if "TimeoutError" in tail:
        return {
            "exception_category": "timeout",
            "error_code": "DEADLINE_EXCEEDED",
        }
    if "CalledProcessError" in tail and "kubectl" in tail:
        return {
            "exception_category": "kubernetes",
            "error_code": "KUBERNETES_COMMAND_FAILED",
        }
    return None


def validate_checkpoint(previous, current):
    if not (
        previous.get("status") == "INCOMPLETE"
        and previous.get("namespace") == current.get("namespace") == "ml-k8s-acceptance"
        and previous.get("checks") == list(CHECKS[:5])
        and all(
            previous.get(key) == current.get(key)
            for key in ("source_revision", "runtime_image_digest", "tools_image")
        )
        and len(previous.get("jobs", [])) == 1
        and len(previous.get("deployments", [])) == 1
    ):
        raise ValueError("Only the verified early recovery checkpoint can resume")


def validate_ebm_lineage(lineage, job):
    identities = {
        "run_id": r"[a-f0-9]{32}",
        "version": r"[1-9][0-9]*",
        "manifest_digest": r"[a-f0-9]{64}",
    }
    if (
        not isinstance(lineage, dict)
        or not job.get("binding_id")
        or lineage.get("binding_id") != job["binding_id"]
        or lineage.get("producer_job_id") != job["job_id"]
        or any(
            not isinstance(value := lineage.get(key), str) or not re.fullmatch(pattern, value)
            for key, pattern in identities.items()
        )
        or lineage.get("initial_run_status") not in ("RUNNING", "FINISHED")
        or lineage.get("run_status") != "FINISHED"
        or lineage.get("finish_state") not in ("PENDING", "DONE")
        or type(elapsed := lineage.get("terminal_elapsed_ms")) is not int
        or not 0 <= elapsed <= TERMINAL_OBSERVATION_SECONDS * 1000
    ):
        raise ValueError("Exact EBM lineage and terminal synchronization evidence are required")


def validate_durable_finish(original, observed, job):
    """Recheck the same accepted binding after the surrounding runtime operations."""
    validate_ebm_lineage(original, job)
    validate_ebm_lineage(observed, job)
    if any(
        original.get(key) != observed.get(key)
        for key in (
            "run_id",
            "version",
            "manifest_digest",
            "dataset",
        )
    ):
        raise ValueError("EBM_DURABLE_FINISH_LINEAGE_CHANGED")
    if observed["finish_state"] != "DONE":
        raise ValueError("EBM_DURABLE_FINISH_NOT_DONE")


def validate(report):
    if report.get("status") != "K8S_ENGINEERING_ACCEPTANCE_PASSED":
        raise ValueError("Incomplete acceptance result")
    if (
        report.get("namespace") != "ml-k8s-acceptance"
        or report.get("production_accepted") is not False
    ):
        raise ValueError("Invalid engineering qualification scope")
    if report.get("checks") != list(CHECKS):
        raise ValueError("Required lifecycle or fault cases are missing")
    source, image = report.get("source_revision", ""), report.get("runtime_image_digest", "")
    if (
        not re.fullmatch(r"[a-f0-9]{40}", source)
        or source == "0" * 40
        or not re.fullmatch(r"sha256:[a-f0-9]{64}", image)
        or image.endswith("0" * 64)
    ):
        raise ValueError("Immutable source/image evidence is required")
    training = report.get("training_faults", {})
    if training.get("status") != "POD_TRAINING_RUNTIME_PASSED" or training.get("checks") != list(
        TRAINING_CHECKS
    ):
        raise ValueError("Complete Training fault evidence is required")
    if training.get("source_revision") != source or training.get("runtime_image_digest") != image:
        raise ValueError("Mixed-source Training qualification")
    transport = training.get("transport", {})
    if transport.get("ready") != 0 or transport.get("unacked") != 0:
        raise ValueError("Training transport has not drained")
    fault_jobs = training.get("jobs", [])
    if len(fault_jobs) != 7 or len({job["job_id"] for job in fault_jobs}) != 7:
        raise ValueError("Seven distinct real fault executions are required")
    for index, job in enumerate(fault_jobs):
        receipt = job.get("receipt") or {}
        state = {2: "CANCELLED", 3: "FAILED", 6: "FAILED"}.get(index, "SUCCEEDED")
        if (
            job.get("code_revision") != source
            or job.get("image_digest") != image
            or job.get("attempt_count") != 1
            or receipt.get("confirmed") is not True
            or not job.get("execution_id")
            or not job.get("pod_uid")
            or receipt.get("pod_uid") != job["pod_uid"]
            or job.get("owner_changed") is not (index == 4)
            or job.get("state") != state
            or (index == 3 and job.get("error_code") != "TRAINING_DEADLINE")
            or (index == 6 and job.get("error_code") != "SUPERVISOR_DRAIN")
        ):
            raise ValueError("Unconfirmed or mixed-source Training fault execution")
    outage = training.get("redis_outage", {})
    if (
        outage.get("job_id") != fault_jobs[5]["job_id"]
        or outage.get("command_id") != fault_jobs[5].get("command_id")
        or not outage.get("command_id")
        or outage.get("state") != "SUCCEEDED"
        or outage.get("deferred") is not True
        or outage.get("snapshot_during_outage") is not False
        or outage.get("settled_after_restore") is not True
        or not any(
            snapshot.get("job_id") == outage["job_id"]
            and snapshot.get("command_id") == outage["command_id"]
            for snapshot in transport.get("snapshots", [])
        )
    ):
        raise ValueError("Exact deferred Redis outage command and restored snapshot are required")
    snapshot_jobs = {snapshot["job_id"] for snapshot in transport.get("snapshots", [])}
    if not {job["job_id"] for job in fault_jobs} <= snapshot_jobs:
        raise ValueError("Each fault job requires its actual technical snapshot")
    jobs = report.get("jobs", [])
    if len(jobs) != 4 or len({job["job_id"] for job in jobs}) != 4:
        raise ValueError("All four distinct lifecycle fits must execute")
    for job in jobs:
        if (
            job.get("state") != "SUCCEEDED"
            or job.get("attempt_count") != 1
            or job.get("stop_confirmed") is not True
            or job.get("code_revision") != source
            or job.get("image_digest") != image
        ):
            raise ValueError("Unconfirmed or mixed-source lifecycle execution")

    validate_ebm_lineage(report.get("ebm_lineage", {}), jobs[-1])
    if report.get("ebm_lineage_completed_phases") != [*LINEAGE_PHASES, "lineage.producer_job"]:
        raise ValueError("Complete EBM lineage phases are required")
