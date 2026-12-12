"""Oracle batch acquisition via structural ports and the existing raw stager."""

from __future__ import annotations

import json
import time
from collections.abc import Generator, Iterable
from contextlib import suppress
from dataclasses import replace
from types import MappingProxyType
from typing import Protocol

from src.domain.ingestion.errors import SourceRejected
from src.domain.ingestion.models import (
    BatchExtraction,
    ExtractionLimits,
    SourceDefinition,
    StagedBatch,
)
from src.infrastructure.ingestion.adapters.oracle.client import remaining_seconds
from src.infrastructure.ingestion.adapters.oracle.contract import (
    SERIALIZATION,
    ConnectionConfig,
    Template,
)
from src.infrastructure.ingestion.storage.raw_snapshot_writer import CheckControl


class _Stager(Protocol):
    def stage(
        self, extraction: BatchExtraction, chunks: Iterable[bytes], control: CheckControl
    ) -> StagedBatch: ...
    def discard(self, staged: StagedBatch) -> None: ...


class _Client(Protocol):
    def stream(
        self,
        config: ConnectionConfig,
        template: Template,
        limits: ExtractionLimits,
        control: CheckControl,
        deadline: float,
    ) -> Generator[bytes, None, None]: ...


class _DeadlineControl:
    def __init__(self, control: CheckControl, deadline: float) -> None:
        self._control, self._deadline = control, deadline

    def check(self) -> None:
        self._control.check()
        remaining_seconds(self._deadline)


class OracleSQLBatchAdapter:
    def __init__(
        self,
        connections: Iterable[ConnectionConfig],
        templates: Iterable[Template],
        client: _Client,
        stager: _Stager,
    ) -> None:
        approved_connections: dict[str, ConnectionConfig] = {}
        for connection in connections:
            if connection.reference in approved_connections:
                raise SourceRejected("Duplicate approved Oracle connection")
            approved_connections[connection.reference] = connection
        approved_templates: dict[str, tuple[Template, ConnectionConfig, str]] = {}
        for template in templates:
            if template.reference in approved_templates:
                raise SourceRejected("Duplicate approved Oracle template")
            approved_connection = approved_connections.get(template.connection_ref)
            if approved_connection is None:
                raise SourceRejected("Unknown approved Oracle connection")
            approved_templates[template.reference] = (
                template,
                approved_connection,
                template.digest(approved_connection),
            )
        self._templates = MappingProxyType(approved_templates)
        self._client, self._stager = client, stager

    def _approved(self, source: SourceDefinition) -> tuple[Template, ConnectionConfig, str]:
        if (
            source.adapter_type != "oracle-sql"
            or source.adapter_version != "1"
            or source.data_format != "jsonl"
            or source.schema_version != "raw-json-object-v1"
        ):
            raise SourceRejected("Unsupported Oracle source contract")
        config = json.loads(source.configuration_json)
        if (
            not isinstance(config, dict)
            or set(config) != {"template_ref", "template_digest", "serialization_version"}
            or not isinstance(config["template_ref"], str)
            or config["serialization_version"] != SERIALIZATION
        ):
            raise SourceRejected("Invalid approved Oracle source configuration")
        approved = self._templates.get(config["template_ref"])
        if approved is None or config["template_digest"] != approved[2]:
            raise SourceRejected("Oracle extraction template is unknown or has changed")
        return approved

    def validate_source(self, source: SourceDefinition) -> None:
        self._approved(source)

    def acquire(self, extraction: BatchExtraction, control: CheckControl) -> StagedBatch:
        limits, approved = extraction.limits, extraction.source.limits
        deadline = time.monotonic() + limits.timeout_seconds
        if (
            extraction.execution.tenant_id != extraction.source.tenant_id
            or limits.max_bytes > approved.max_bytes
            or limits.max_records > approved.max_records
            or limits.max_line_bytes > approved.max_line_bytes
            or limits.timeout_seconds > approved.timeout_seconds
        ):
            raise SourceRejected("Oracle extraction exceeds its approved source contract")
        template, connection, template_digest = self._approved(extraction.source)
        bounded = _DeadlineControl(control, deadline)
        bounded.check()
        chunks = self._client.stream(connection, template, limits, bounded, deadline)
        staged = None
        try:
            try:
                staged = self._stager.stage(extraction, chunks, bounded)
            except BaseException:
                with suppress(Exception):
                    chunks.close()
                raise
            chunks.close()
            revision = (
                f"oracle:scn:{template.scn}:{template_digest}"
                if template.scn is not None
                else f"oracle:current:{template_digest}:{staged.content_digest}"
            )
            result = replace(staged, source_revision=revision)
            bounded.check()
            return result
        except BaseException:
            if staged is not None:
                with suppress(Exception):
                    self._stager.discard(staged)
            raise
