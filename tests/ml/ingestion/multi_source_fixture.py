"""Synthetic exact-source enrollment shared by the workflow and governance tests."""

import json
from dataclasses import asdict
from importlib.machinery import ModuleSpec

from bootstrap import ingestion_wiring
from src.domain.ingestion.models import ExtractionLimits


def write_private_json(path, value):
    replacement = path.with_suffix(".next")
    replacement.touch(mode=0o600, exist_ok=False)
    replacement.write_text(json.dumps(value, default=str))
    replacement.replace(path)


def allow_synthetic_clients_without_sdk(monkeypatch):
    original = ingestion_wiring.find_spec

    def available(name):
        result = original(name)
        if result is None and name in {"oracledb", "boto3", "botocore"}:
            return ModuleSpec(name, None)
        return result

    monkeypatch.setattr(ingestion_wiring, "find_spec", available)


def exact_enrollment(
    root, kind, connection, template, tenant_id, manager, ingest_actor, *, limits=None
):
    label = "oracle" if kind == "oracle-sql" else "s3"
    enrollment = root / f"{label}-enrollment.json"
    policy = root / f"{label}-policy.json"
    connection_row, template_row = asdict(connection), asdict(template)
    connection_ref = connection_row.pop("reference")
    template_ref = template_row.pop("reference")
    write_private_json(
        enrollment,
        {
            "contract": f"{label}-ingestion-enrollment-v1",
            "connections": {connection_ref: connection_row},
            "templates": {template_ref: template_row},
        },
    )
    grant = {
        "tenant_id": tenant_id,
        "manager_ids": [manager],
        "actor_ids": [ingest_actor],
        "adapter_type": kind,
        "adapter_version": "1",
        "connection_ref": connection_ref,
        "template_ref": template_ref,
        "template_digest": template.digest(connection),
        "limits": (limits or ExtractionLimits()).to_dict(),
    }
    write_private_json(policy, {"contract": "exact-source-access-v1", "grants": [grant]})
    return ingestion_wiring.ExactSourceEnrollment(True, enrollment, policy), grant


def replace_grants(config, *grants):
    write_private_json(config.policy_file, {"contract": "exact-source-access-v1", "grants": grants})
