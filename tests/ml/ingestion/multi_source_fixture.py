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


def deployment_enrollment(root):
    """Create private synthetic input files usable without any external services."""
    from dataclasses import replace
    from hashlib import sha256

    from src.infrastructure.ingestion.adapters.oracle import contract as oracle
    from src.infrastructure.ingestion.adapters.s3 import contract as s3

    def credential(name):
        path = root / name
        path.touch(mode=0o600)
        path.write_bytes(("fixture-" + name).encode())
        return path

    db = oracle.ConnectionConfig(
        "reader", "sandbox.example.test", 2484, "APP", "READER", credential("oracle-password")
    )
    obj = s3.ConnectionConfig(
        "reader",
        "https://sandbox.example.test",
        "us-east-1",
        "path",
        "reader",
        credential("s3-id"),
        credential("s3-secret"),
    )
    oracle_template = oracle.Template(
        "measurements",
        db.reference,
        "APP",
        "MEASUREMENTS",
        (oracle.Column("ID", "id", "integer"),),
        ("ID",),
        12345,
    )
    s3_template = s3.Template(
        "measurements",
        obj.reference,
        "fixture-bucket",
        "fixture/sample.ndjson",
        "content",
        expected_sha256=sha256(b'{"id":1}\n').hexdigest(),
    )
    result = {}
    for name, adapter, connection, template, discovery, scope in (
        (
            "oracle",
            "oracle-sql",
            db,
            oracle_template,
            replace(db, username="BROWSER", password_file=credential("oracle-discovery-password")),
            {"owner": "APP", "table": "MEASUREMENTS", "columns": ["ID"]},
        ),
        (
            "s3",
            "s3-object",
            obj,
            s3_template,
            replace(
                obj,
                principal="browser",
                access_key_id_file=credential("s3-discovery-id"),
                secret_access_key_file=credential("s3-discovery-secret"),
            ),
            {"bucket": "fixture-bucket", "prefix": "fixture/", "operations": ["list"]},
        ),
    ):
        config, _ = exact_enrollment(
            root, adapter, connection, template, "tenant", "manager", "actor"
        )
        result[name + "-acquisition"] = {
            "configuration": str(config.enrollment_file),
            "policy": str(config.policy_file),
        }
        metadata = root / f"{name}-discovery-connections.json"
        policy = root / f"{name}-discovery-policy.json"
        fields = asdict(discovery)
        fields.pop("reference")
        write_private_json(
            metadata,
            {
                "contract": f"{name}-discovery-connections-v1",
                "connections": {discovery.reference: fields},
            },
        )
        write_private_json(
            policy,
            {
                "contract": f"{name}-discovery-v1",
                "grants": [
                    {
                        "tenant_id": "tenant",
                        "actor_ids": ["browser"],
                        "connection_ref": discovery.reference,
                        "scope": scope,
                    }
                ],
            },
        )
        result[name + "-discovery"] = {"configuration": str(metadata), "policy": str(policy)}
    return result
