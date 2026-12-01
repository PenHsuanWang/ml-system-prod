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
LINEAGE_ASSERTIONS = {
    "lineage.run_identity": "TRACKER_LINEAGE_MISMATCH",
    "lineage.manifest_digest": "TRACKER_MANIFEST_MISMATCH",
    "lineage.bundle_dataset_digest": "BUNDLE_DATASET_MISMATCH",
    "lineage.tracking_dataset_digest": "TRACKER_DATASET_MISMATCH",
}
LINEAGE_PHASES = (
    "operator.initialize",
    "registry.binding_lookup",
    "tracking.run_lookup",
    "registry.version_search",
    "artifact.materialize",
    "artifact.verify",
    *LINEAGE_ASSERTIONS,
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
            or value.get("phase") not in LINEAGE_PHASES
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
        return safe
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
