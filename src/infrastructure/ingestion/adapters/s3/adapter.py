"""Bridge the exact approved object to the existing raw JSONL stager."""

from __future__ import annotations

import json
import time
from collections.abc import Generator, Iterable
from contextlib import suppress
from dataclasses import replace
from types import MappingProxyType
from typing import Protocol

from src.domain.ingestion.errors import (
    AcquisitionDeadline,
    ExtractionByteLimitExceeded,
    ExtractionRecordLimitExceeded,
    SourceChanged,
    SourceRejected,
)
from src.domain.ingestion.models import (
    BatchExtraction,
    ExtractionLimits,
    SourceDefinition,
    StagedBatch,
)
from src.domain.ml import digest
from src.infrastructure.ingestion.adapters.s3.contract import (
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
        self.control, self.deadline = control, deadline

    def check(self) -> None:
        self.control.check()
        if time.monotonic() >= self.deadline:
            raise AcquisitionDeadline("S3 acquisition reached its deadline")


def _bounded_chunks(
    chunks: Iterable[bytes], limits: ExtractionLimits, control: CheckControl
) -> Generator[bytes, None, None]:
    total = records = 0
    unterminated = False
    for chunk in chunks:
        control.check()
        if not chunk:
            continue
        total += len(chunk)
        if total > limits.max_bytes:
            raise ExtractionByteLimitExceeded("S3 object exceeds its approved byte limit")
        records += chunk.count(b"\n")
        unterminated = not chunk.endswith(b"\n")
        if records + unterminated > limits.max_records:
            raise ExtractionRecordLimitExceeded("S3 object exceeds its approved record limit")
        yield chunk
    control.check()


class S3ObjectBatchAdapter:
    def __init__(
        self,
        connections: Iterable[ConnectionConfig],
        templates: Iterable[Template],
        client: _Client,
        stager: _Stager,
    ) -> None:
        connections_by_ref: dict[str, ConnectionConfig] = {}
        for connection in connections:
            if connection.reference in connections_by_ref:
                raise SourceRejected("Duplicate approved S3 connection")
            connections_by_ref[connection.reference] = connection
        approved: dict[str, tuple[ConnectionConfig, Template, str]] = {}
        for template in templates:
            connection_config = connections_by_ref.get(template.connection_ref)
            if connection_config is None or template.reference in approved:
                raise SourceRejected("Unknown S3 connection or duplicate object template")
            approved[template.reference] = (
                connection_config,
                template,
                template.digest(connection_config),
            )
        self._approved = MappingProxyType(approved)
        self._client, self._stager = client, stager

    def _resolve(self, source: SourceDefinition) -> tuple[ConnectionConfig, Template, str]:
        if (
            source.adapter_type,
            source.adapter_version,
            source.data_format,
            source.schema_version,
        ) != (
            "s3-object",
            "1",
            "jsonl",
            "raw-json-object-v1",
        ):
            raise SourceRejected("Unsupported S3 source contract")
        config = json.loads(source.configuration_json)
        if (
            not isinstance(config, dict)
            or set(config) != {"template_ref", "template_digest", "serialization_version"}
            or not isinstance(config["template_ref"], str)
            or config["serialization_version"] != SERIALIZATION
        ):
            raise SourceRejected("Invalid approved S3 source configuration")
        approved = self._approved.get(config["template_ref"])
        if approved is None or config["template_digest"] != approved[2]:
            raise SourceRejected("S3 object template is unknown or has changed")
        return approved

    def validate_source(self, source: SourceDefinition) -> None:
        self._resolve(source)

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
            raise SourceRejected("S3 acquisition exceeds its approved source contract")
        connection, template, template_digest = self._resolve(extraction.source)
        bounded = _DeadlineControl(control, deadline)
        bounded.check()
        chunks = self._client.stream(connection, template, limits, bounded, deadline)
        staged = None
        try:
            try:
                staged = self._stager.stage(
                    extraction, _bounded_chunks(chunks, limits, bounded), bounded
                )
            except BaseException:
                with suppress(Exception):
                    chunks.close()
                raise
            chunks.close()
            if (
                template.expected_sha256 is not None
                and staged.content_digest != template.expected_sha256
            ):
                raise SourceChanged("S3 object content does not match the approved SHA-256")
            revision = digest(
                {
                    "template_digest": template_digest,
                    "revision_mode": template.revision_mode,
                    "evidence": template.version_id
                    if template.revision_mode == "version"
                    else staged.content_digest,
                }
            )
            result = replace(staged, source_revision=f"s3:{template.revision_mode}:{revision}")
            bounded.check()
            return result
        except BaseException:
            if staged is not None:
                with suppress(Exception):
                    self._stager.discard(staged)
            raise
