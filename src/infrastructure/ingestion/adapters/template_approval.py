"""Approval of exact enrolled Oracle and S3 templates, without external I/O."""

import json
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any

from src.domain.ingestion.errors import IngestionError, SourceChanged, SourceRejected
from src.domain.ingestion.models import ExtractionLimits, SourceDefinition, identifier, sha256
from src.domain.ml import Actor, Forbidden, canonical_json


@dataclass(frozen=True)
class ApprovedTemplate:
    connection_ref: str
    digest: str


def _identities(value: Any) -> frozenset[str]:
    if not isinstance(value, list) or not 1 <= len(value) <= 256:
        raise ValueError
    result = frozenset(identifier(item) for item in value)
    if len(result) != len(value):
        raise ValueError
    return result


@dataclass(frozen=True)
class _Grant:
    tenant_id: str
    managers: frozenset[str]
    actors: frozenset[str]
    template_ref: str
    limits: ExtractionLimits

    def covers(self, source: SourceDefinition, actor_id: str, *, manage: bool) -> bool:
        return (
            source.tenant_id == self.tenant_id
            and actor_id in (self.managers if manage else self.actors)
            and bool(source.allowed_actor_ids)
            and self.actors.issuperset(source.allowed_actor_ids)
            and source.limits.max_bytes <= self.limits.max_bytes
            and source.limits.max_line_bytes <= self.limits.max_line_bytes
            and source.limits.max_records <= self.limits.max_records
            and source.limits.timeout_seconds <= self.limits.timeout_seconds
        )


class ExactTemplateApproval:
    def __init__(
        self,
        adapter_type: str,
        serialization: str,
        templates: Mapping[str, ApprovedTemplate],
        validate_source: Callable[[SourceDefinition], None],
        policy: Callable[[], dict[str, object]],
    ) -> None:
        self._adapter_type = adapter_type
        self._serialization = serialization
        self._templates = MappingProxyType(dict(templates))
        self._validate_source = validate_source
        self._policy = policy
        self._grants()

    def _grants(self) -> list[_Grant]:
        try:
            envelope = self._policy()
            items = envelope.get("grants")
            if (
                set(envelope) != {"contract", "grants"}
                or envelope["contract"] != "exact-source-access-v1"
                or not isinstance(items, list)
                or len(items) > 256
            ):
                raise ValueError
            grants = []
            for item in items:
                if not isinstance(item, dict) or set(item) != {
                    "tenant_id",
                    "manager_ids",
                    "actor_ids",
                    "adapter_type",
                    "adapter_version",
                    "connection_ref",
                    "template_ref",
                    "template_digest",
                    "limits",
                }:
                    raise ValueError
                ref = identifier(item["template_ref"])
                template = self._templates.get(ref)
                if (
                    item["adapter_type"] != self._adapter_type
                    or item["adapter_version"] != "1"
                    or template is None
                    or template.connection_ref != identifier(item["connection_ref"])
                    or template.digest != sha256(item["template_digest"])
                ):
                    raise ValueError
                grants.append(
                    _Grant(
                        identifier(item["tenant_id"]),
                        _identities(item["manager_ids"]),
                        _identities(item["actor_ids"]),
                        ref,
                        ExtractionLimits.parse(item["limits"]),
                    )
                )
            return grants
        except (IngestionError, OSError, ValueError):
            raise Forbidden("Source access policy is unavailable") from None

    def connections(self, actor: Actor) -> list[str]:
        actor.require("ml:source:manage")
        return sorted(
            {
                self._templates[grant.template_ref].connection_ref
                for grant in self._grants()
                if grant.tenant_id == actor.tenant_id and actor.actor_id in grant.managers
            }
        )

    def list_templates(self, actor: Actor, connection_ref: str) -> list[tuple[str, str]]:
        actor.require("ml:source:manage")
        return sorted(
            {
                (grant.template_ref, template.digest)
                for grant in self._grants()
                if grant.tenant_id == actor.tenant_id
                and actor.actor_id in grant.managers
                and (template := self._templates[grant.template_ref]).connection_ref
                == connection_ref
            }
        )

    def create(
        self,
        actor: Actor,
        source_id: str,
        version: str,
        configuration: dict[str, object],
        limits: ExtractionLimits,
        allowed_actor_ids: tuple[str, ...],
    ) -> SourceDefinition:
        ref = configuration.get("template_ref")
        template = self._templates.get(ref) if isinstance(ref, str) else None
        if (
            set(configuration) - {"expected_template_digest"} != {"connection_ref", "template_ref"}
            or template is None
            or template.connection_ref != configuration["connection_ref"]
        ):
            raise Forbidden("Source access is not authorized")
        source = SourceDefinition(
            source_id,
            version,
            actor.tenant_id,
            self._adapter_type,
            "1",
            canonical_json(
                {
                    "template_ref": ref,
                    "template_digest": template.digest,
                    "serialization_version": self._serialization,
                }
            ),
            limits,
            allowed_actor_ids=tuple(sorted(allowed_actor_ids)),
        )
        self.authorize(actor, source)
        if "expected_template_digest" in configuration:
            expected = configuration["expected_template_digest"]
            if not isinstance(expected, str):
                raise IngestionError("Invalid expected template digest")
            if sha256(expected) != template.digest:
                raise SourceChanged(
                    "The approved template changed. Reload templates and review again."
                )
        return source

    def _check(self, source: SourceDefinition, actor_id: str, *, manage: bool) -> None:
        if (source.adapter_type, source.adapter_version) != (self._adapter_type, "1"):
            raise SourceRejected("Unsupported source adapter")
        self._validate_source(source)
        ref = json.loads(source.configuration_json)["template_ref"]
        if not any(
            grant.template_ref == ref and grant.covers(source, actor_id, manage=manage)
            for grant in self._grants()
        ):
            raise Forbidden("Source access is not authorized")

    def authorize(self, actor: Actor, source: SourceDefinition) -> None:
        actor.require("ml:source:manage")
        if actor.tenant_id != source.tenant_id:
            raise Forbidden("Source access is not authorized")
        self._check(source, actor.actor_id, manage=True)

    def registration(self, actor: Actor, source: SourceDefinition) -> None:
        self.authorize(actor, source)

    def execution(self, source: SourceDefinition, actor_id: str) -> None:
        self._check(source, actor_id, manage=False)
