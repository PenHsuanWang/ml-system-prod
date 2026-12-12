"""Explicit source construction and registration; no source selection in use cases."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Iterable
from dataclasses import dataclass
from functools import partial
from importlib.util import find_spec
from pathlib import Path

from bootstrap.ingestion_enrollment import oracle_enrollment, private_mapping, s3_enrollment
from src.application.ingestion.ports import AdapterRegistration
from src.application.ingestion.registry import ApprovedSourceAdapterRegistry
from src.application.ingestion.service import IngestionService
from src.application.ingestion.source_management import SourceManagementService
from src.application.ingestion.supervisor import IngestionSupervisor
from src.domain.ingestion.models import AdapterDescriptor
from src.domain.ingestion.runtime_limits import validate_job_limits, validate_poll_seconds
from src.infrastructure.ingestion.adapters.file_batch import FileBatchAdapter
from src.infrastructure.ingestion.adapters.source_approval import (
    DatabricksSourceApproval,
    ProviderApproval,
    SourceApprovalDispatcher,
)
from src.infrastructure.ingestion.adapters.template_approval import (
    ApprovedTemplate,
    ExactTemplateApproval,
)
from src.infrastructure.ingestion.persistence.ingestion_jobs import SQLIngestionJobRepository
from src.infrastructure.ingestion.persistence.source_catalog import SQLSourceCatalog
from src.infrastructure.ingestion.storage.raw_snapshot_writer import (
    LocalRawSnapshotStore,
    relative_file_fd,
)
from src.infrastructure.persistence.ml_database import Database


def _unique_root_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    roots = {}
    for key, value in pairs:
        if key in roots:
            raise ValueError("Duplicate approved ingestion root key")
        roots[key] = value
    return roots


def ingress_enabled() -> bool:
    value = os.environ.get("ML_INGESTION_ENABLED", "false").lower()
    if value not in {"true", "false", "1", "0"}:
        raise ValueError("ML_INGESTION_ENABLED must be an explicit boolean")
    return value in {"true", "1"}


def _provider_flag(key: str) -> bool:
    value = os.environ.get(key, "false").lower()
    if value not in {"true", "false", "1", "0"}:
        raise ValueError(f"{key} must be an explicit boolean")
    return value in {"true", "1"}


def _approved_mapping(path: Path) -> dict[str, object]:
    try:
        with relative_file_fd(path.parent, path.name) as descriptor:
            with os.fdopen(os.dup(descriptor), "rb") as stream:
                data = stream.read(1024 * 1024 + 1)
        if len(data) > 1024 * 1024:
            raise ValueError
        value = json.loads(data, object_pairs_hook=_unique_root_keys)
        if not isinstance(value, dict):
            raise ValueError
        return value
    except (OSError, ValueError, RecursionError):
        raise ValueError("Approved Databricks configuration cannot be loaded") from None


@dataclass(frozen=True)
class ExactSourceEnrollment:
    enabled: bool = False
    enrollment_file: Path | None = None
    policy_file: Path | None = None

    @classmethod
    def from_env(cls, prefix: str) -> ExactSourceEnrollment:
        enrollment = os.environ.get(prefix + "_ENROLLMENT_FILE")
        policy = os.environ.get(prefix + "_POLICY_FILE")
        return cls(
            _provider_flag(prefix + "_ENABLED"),
            Path(enrollment) if enrollment else None,
            Path(policy) if policy else None,
        )

    def __post_init__(self) -> None:
        paths = (self.enrollment_file, self.policy_file)
        if (
            type(self.enabled) is not bool
            or any(
                path is not None
                and (not isinstance(path, Path) or not path.is_absolute() or ".." in path.parts)
                for path in paths
            )
            or self.enabled
            and None in paths
        ):
            raise ValueError(
                "Enabled source provider requires approved absolute enrollment and policy files"
            )


@dataclass(frozen=True)
class IngestionSettings:
    database_url: str = "sqlite:///./var/ml.db"
    raw_root: Path = Path("var/raw-snapshots")
    file_roots: tuple[tuple[str, Path], ...] = ()
    lease_seconds: float = 30
    retry_delay: float = 1
    max_attempts: int = 3
    reconcile_limit: int = 10
    queue_timeout: float = 600
    max_pending: int = 100
    poll_seconds: float = 1
    databricks_enabled: bool = False
    databricks_connections_file: Path | None = None
    databricks_sources_file: Path | None = None
    databricks_policy_file: Path | None = None
    databricks_require_runtime_contract: bool = False
    oracle: ExactSourceEnrollment = ExactSourceEnrollment()
    s3: ExactSourceEnrollment = ExactSourceEnrollment()

    @classmethod
    def from_env(cls) -> IngestionSettings:
        raw = os.environ.get("ML_INGESTION_FILE_ROOTS_JSON", "{}")
        if len(raw.encode()) > 65536:
            raise ValueError("Approved file roots configuration is too large")
        roots = json.loads(raw, object_pairs_hook=_unique_root_keys)
        if (
            not isinstance(roots, dict)
            or len(roots) > 128
            or any(
                not isinstance(key, str) or not isinstance(value, str) or not value
                for key, value in roots.items()
            )
        ):
            raise ValueError("Approved file roots must be a server-side JSON mapping")
        return cls(
            database_url=os.environ.get("ML_DATABASE_URL", "sqlite:///./var/ml.db"),
            raw_root=Path(os.environ.get("ML_RAW_SNAPSHOT_ROOT", "var/raw-snapshots")),
            file_roots=tuple((key, Path(value)) for key, value in roots.items()),
            lease_seconds=float(os.environ.get("ML_INGESTION_LEASE_SECONDS", "30")),
            retry_delay=float(os.environ.get("ML_INGESTION_RETRY_DELAY", "1")),
            max_attempts=int(os.environ.get("ML_INGESTION_MAX_ATTEMPTS", "3")),
            reconcile_limit=int(os.environ.get("ML_INGESTION_RECONCILE_LIMIT", "10")),
            queue_timeout=float(os.environ.get("ML_INGESTION_QUEUE_TIMEOUT", "600")),
            max_pending=int(os.environ.get("ML_INGESTION_MAX_PENDING", "100")),
            poll_seconds=float(os.environ.get("ML_INGESTION_POLL_SECONDS", "1")),
            databricks_enabled=_provider_flag("ML_DATABRICKS_ENABLED"),
            oracle=ExactSourceEnrollment.from_env("ML_ORACLE"),
            s3=ExactSourceEnrollment.from_env("ML_S3"),
            databricks_require_runtime_contract=_provider_flag(
                "ML_DATABRICKS_REQUIRE_RUNTIME_CONTRACT"
            ),
            databricks_connections_file=(
                Path(os.environ["ML_DATABRICKS_CONNECTIONS_FILE"])
                if os.environ.get("ML_DATABRICKS_CONNECTIONS_FILE")
                else None
            ),
            databricks_policy_file=(
                Path(os.environ["ML_DATABRICKS_POLICY_FILE"])
                if os.environ.get("ML_DATABRICKS_POLICY_FILE")
                else None
            ),
            databricks_sources_file=(
                Path(os.environ["ML_DATABRICKS_SOURCES_FILE"])
                if os.environ.get("ML_DATABRICKS_SOURCES_FILE")
                else None
            ),
        )

    def __post_init__(self) -> None:
        validate_job_limits(
            lease_seconds=self.lease_seconds,
            retry_delay=self.retry_delay,
            queue_timeout=self.queue_timeout,
            max_attempts=self.max_attempts,
            reconcile_limit=self.reconcile_limit,
            max_pending=self.max_pending,
        )
        validate_poll_seconds(self.poll_seconds)
        if type(self.databricks_enabled) is not bool or (
            type(self.databricks_require_runtime_contract) is not bool
        ):
            raise ValueError("Databricks flags must be boolean")
        if self.databricks_require_runtime_contract and (
            not self.databricks_enabled
            or self.databricks_policy_file is None
            or self.databricks_sources_file is not None
        ):
            raise ValueError("Governed Databricks requires a policy and forbids legacy templates")
        for path in (
            self.databricks_connections_file,
            self.databricks_sources_file,
            self.databricks_policy_file,
        ):
            if path is not None and (
                not isinstance(path, Path) or not path.is_absolute() or ".." in path.parts
            ):
                raise ValueError("Databricks configuration requires approved absolute files")
        if self.databricks_enabled and (self.databricks_connections_file is None):
            raise ValueError("Enabled Databricks requires approved configuration files")
        if (
            not isinstance(self.database_url, str)
            or not self.database_url
            or len(self.database_url) > 16384
            or not isinstance(self.raw_root, Path)
            or ".." in self.raw_root.absolute().parts
            or not isinstance(self.file_roots, tuple)
            or len(self.file_roots) > 128
        ):
            raise ValueError("Invalid approved ingestion storage configuration")
        seen = set()
        for item in self.file_roots:
            if (
                not isinstance(item, tuple)
                or len(item) != 2
                or not isinstance(item[0], str)
                or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", item[0])
                or item[0] in seen
                or not isinstance(item[1], Path)
                or ".." in item[1].absolute().parts
            ):
                raise ValueError("Invalid approved ingestion file root")
            seen.add(item[0])


@dataclass(frozen=True)
class IngestionComponents:
    database: Database
    sources: SQLSourceCatalog
    jobs: SQLIngestionJobRepository
    store: LocalRawSnapshotStore
    registry: ApprovedSourceAdapterRegistry
    service: IngestionService
    owns_database: bool
    approved_template_digests: tuple[tuple[str, str], ...] = ()

    source_management: SourceManagementService | None = None

    def supervisor(self) -> IngestionSupervisor:
        return IngestionSupervisor(self.sources, self.registry, self.jobs, self.store)

    def close(self) -> None:
        if self.owns_database:
            self.database.close()


def build_ingestion(
    settings: IngestionSettings,
    *,
    database: Database | None = None,
    additional_registrations: Iterable[AdapterRegistration] = (),
) -> IngestionComponents:
    registrations: list[AdapterRegistration] = []
    providers: dict[str, ProviderApproval] = {}
    extensions = tuple(additional_registrations)
    template_digests: tuple[tuple[str, str], ...] = ()
    if settings.databricks_enabled:
        from src.infrastructure.ingestion.adapters.databricks_client import DatabricksSQLClient
        from src.infrastructure.ingestion.adapters.databricks_contract import (
            parse_connections,
            parse_templates,
        )
        from src.infrastructure.ingestion.adapters.databricks_sql import DatabricksSQLBatchAdapter

        assert settings.databricks_connections_file is not None
        connections = parse_connections(_approved_mapping(settings.databricks_connections_file))
        templates = (
            parse_templates(_approved_mapping(settings.databricks_sources_file))
            if settings.databricks_sources_file
            else {}
        )

        def policy() -> dict[str, object]:
            if settings.databricks_policy_file is None:
                return {"contract": "databricks-access-v1", "grants": []}
            return _approved_mapping(settings.databricks_policy_file)

        providers["databricks-sql"] = DatabricksSourceApproval(
            connections,
            templates,
            policy,
            require_runtime_contract=settings.databricks_require_runtime_contract,
        )
        if any(template.connection_ref not in connections for template in templates.values()):
            raise ValueError("Databricks template references an unknown approved connection")
        template_digests = tuple(
            (key, template.digest(connections[template.connection_ref]))
            for key, template in sorted(templates.items())
        )
    # Legacy Databricks enrollment must be validated before touching raw storage.
    store = LocalRawSnapshotStore(settings.raw_root)
    if settings.databricks_enabled:
        databricks = DatabricksSQLBatchAdapter(connections, templates, DatabricksSQLClient(), store)
        registrations.append(
            (AdapterDescriptor("databricks-sql", "1"), databricks, databricks.validate_source)
        )
    if settings.oracle.enabled:
        from src.infrastructure.ingestion.adapters.oracle.adapter import OracleSQLBatchAdapter
        from src.infrastructure.ingestion.adapters.oracle.client import OracleSQLClient
        from src.infrastructure.ingestion.adapters.oracle.contract import SERIALIZATION

        if find_spec("oracledb") is None:
            raise ValueError("Enabled Oracle source provider requires the optional oracledb SDK")
        oracle_config = settings.oracle
        assert oracle_config.enrollment_file is not None and oracle_config.policy_file is not None
        oracle_connections, oracle_templates = oracle_enrollment(oracle_config.enrollment_file)
        oracle = OracleSQLBatchAdapter(
            oracle_connections.values(), oracle_templates.values(), OracleSQLClient(), store
        )
        providers["oracle-sql"] = ExactTemplateApproval(
            "oracle-sql",
            SERIALIZATION,
            {
                key: ApprovedTemplate(
                    template.connection_ref,
                    template.digest(oracle_connections[template.connection_ref]),
                )
                for key, template in oracle_templates.items()
            },
            oracle.validate_source,
            partial(private_mapping, oracle_config.policy_file),
        )
        registrations.append((AdapterDescriptor("oracle-sql", "1"), oracle, oracle.validate_source))

    if settings.s3.enabled:
        from src.infrastructure.ingestion.adapters.s3.adapter import S3ObjectBatchAdapter
        from src.infrastructure.ingestion.adapters.s3.contract import (
            SERIALIZATION as S3_SERIALIZATION,
        )
        from src.infrastructure.ingestion.adapters.s3.worker import S3ObjectClient

        if find_spec("boto3") is None or find_spec("botocore") is None:
            raise ValueError(
                "Enabled S3 source provider requires the optional boto3 and botocore SDKs"
            )
        s3_config = settings.s3
        assert s3_config.enrollment_file is not None and s3_config.policy_file is not None
        s3_connections, s3_templates = s3_enrollment(s3_config.enrollment_file)
        s3 = S3ObjectBatchAdapter(
            s3_connections.values(), s3_templates.values(), S3ObjectClient(), store
        )
        providers["s3-object"] = ExactTemplateApproval(
            "s3-object",
            S3_SERIALIZATION,
            {
                key: ApprovedTemplate(
                    template.connection_ref,
                    template.digest(s3_connections[template.connection_ref]),
                )
                for key, template in s3_templates.items()
            },
            s3.validate_source,
            partial(private_mapping, s3_config.policy_file),
        )
        registrations.append((AdapterDescriptor("s3-object", "1"), s3, s3.validate_source))

    file_adapter = FileBatchAdapter(dict(settings.file_roots), store)
    registry = ApprovedSourceAdapterRegistry(
        [
            (AdapterDescriptor("file", "1"), file_adapter, file_adapter.validate_source),
            *registrations,
            *extensions,
        ]
    )
    db = database or Database(settings.database_url)
    approval = SourceApprovalDispatcher(
        providers,
        ((descriptor.adapter_type, descriptor.version) for descriptor, _, _ in extensions),
    )
    sources = SQLSourceCatalog(db, approval.execution, approval.registration)
    jobs = SQLIngestionJobRepository(
        db,
        lease_seconds=settings.lease_seconds,
        retry_delay=settings.retry_delay,
        max_attempts=settings.max_attempts,
        reconcile_limit=settings.reconcile_limit,
        queue_timeout=settings.queue_timeout,
        max_pending=settings.max_pending,
    )
    service = IngestionService(sources, registry, jobs, candidates=sources, discovery=jobs)
    return IngestionComponents(
        db,
        sources,
        jobs,
        store,
        registry,
        service,
        database is None,
        template_digests,
        SourceManagementService(sources, approval) if providers else None,
    )
