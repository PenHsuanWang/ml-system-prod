"""Deployment-owned access grants. No network clients or credential reads."""

import json
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Protocol

from src.domain.ingestion.models import ExtractionLimits, SourceDefinition, identifier
from src.domain.ml import Actor, Forbidden, canonical_json
from src.infrastructure.ingestion.adapters.databricks_contract import (
    RUNTIME_CONTRACT,
    SERIALIZATION_VERSION,
    ConnectionConfig,
    Template,
    _name,
    _object,
    parse_templates,
    validate_source,
)


@dataclass(frozen=True)
class SourceAccessGrant:
    tenant_id: str
    manager_ids: tuple[str, ...]
    actor_ids: tuple[str, ...]
    template: Template
    limits: ExtractionLimits
    table_scope: tuple[str, ...]

    def permits_template(self, template: Template) -> bool:
        return (
            template.connection_ref == self.template.connection_ref
            and template.table[: len(self.table_scope)] == self.table_scope
            and set(template.projection) <= set(self.template.projection)
            and all(
                any(
                    required == candidate and type(required.value) is type(candidate.value)
                    for candidate in template.predicates
                )
                for required in self.template.predicates
            )
        )

    def permits_limits(self, limits: ExtractionLimits) -> bool:
        return (
            limits.max_bytes <= self.limits.max_bytes
            and limits.max_records <= self.limits.max_records
            and limits.max_line_bytes <= self.limits.max_line_bytes
            and limits.timeout_seconds <= self.limits.timeout_seconds
        )


class DatabricksSourceApproval:
    def __init__(
        self,
        connections: Mapping[str, ConnectionConfig],
        templates: Mapping[str, Template],
        policy: Callable[[], dict[str, Any]],
        *,
        require_runtime_contract: bool = False,
    ) -> None:
        self._connections, self.templates, self.policy = connections, templates, policy
        self.require_runtime_contract = require_runtime_contract

    def _grants(self) -> list[SourceAccessGrant]:
        envelope = _object(self.policy(), {"contract", "grants"})
        if (
            envelope["contract"] != "databricks-access-v1"
            or not isinstance(envelope["grants"], list)
            or len(envelope["grants"]) > 256
        ):
            raise Forbidden("Source access policy is unavailable")
        grants = []
        for item in envelope["grants"]:
            grant = _object(
                item,
                {"tenant_id", "manager_ids", "actor_ids", "template", "limits"},
                {"table_scope"},
            )
            identifier(grant["tenant_id"])
            for name in ("manager_ids", "actor_ids"):
                ids = grant[name]
                if (
                    not isinstance(ids, list)
                    or not 1 <= len(ids) <= 256
                    or any(not isinstance(value, str) for value in ids)
                    or len(set(ids)) != len(ids)
                ):
                    raise Forbidden("Invalid source access policy")
                for value in ids:
                    identifier(value)
            template = parse_templates({"grant": grant["template"]})["grant"]
            limits = ExtractionLimits.parse(grant["limits"])
            scope = grant.get("table_scope", grant["template"]["table"])
            if not isinstance(scope, list) or not 1 <= len(scope) <= 3:
                raise Forbidden("Invalid source table scope")
            for part in scope:
                _name(part)
            if grant["template"]["table"][: len(scope)] != scope:
                raise Forbidden("Invalid source table scope")
            grants.append(
                SourceAccessGrant(
                    grant["tenant_id"],
                    tuple(grant["manager_ids"]),
                    tuple(grant["actor_ids"]),
                    template,
                    limits,
                    tuple(scope),
                )
            )
        return grants

    def connections(self, actor: Actor) -> list[str]:
        return sorted(
            {
                grant.template.connection_ref
                for grant in self._grants()
                if grant.tenant_id == actor.tenant_id
                and actor.actor_id in grant.manager_ids
                and grant.template.connection_ref in self._connections
            }
        )

    def list_templates(self, actor: Actor, connection_ref: str) -> list[tuple[str, str]]:
        raise Forbidden("Databricks uses governed table registration")

    def create(
        self,
        actor: Actor,
        source_id: str,
        version: str,
        configuration: dict[str, object],
        limits: ExtractionLimits,
        allowed_actor_ids: tuple[str, ...],
    ) -> SourceDefinition:
        template = parse_templates({"runtime": configuration})["runtime"]
        connection = self._connections.get(template.connection_ref)
        if connection is None:
            raise Forbidden("Source access is not authorized")
        source = SourceDefinition(
            source_id,
            version,
            actor.tenant_id,
            "databricks-sql",
            "1",
            canonical_json(
                {
                    "contract": RUNTIME_CONTRACT,
                    "template": configuration,
                    "template_digest": template.digest(connection),
                    "serialization_version": SERIALIZATION_VERSION,
                }
            ),
            limits,
            allowed_actor_ids=tuple(sorted(allowed_actor_ids)),
        )
        self.authorize(actor, source)
        return source

    def _check(self, source: SourceDefinition, actor_id: str, *, management: bool) -> None:
        template = validate_source(source, self.templates, self._connections)
        for grant in self._grants():
            actor_ids = grant.manager_ids if management else grant.actor_ids
            if (
                grant.tenant_id == source.tenant_id
                and actor_id in actor_ids
                and grant.permits_template(template)
                and source.allowed_actor_ids
                and set(source.allowed_actor_ids) <= set(grant.actor_ids)
                and grant.permits_limits(source.limits)
            ):
                return
        raise Forbidden("Source access is not authorized")

    def authorize(self, actor: Actor, source: SourceDefinition) -> None:
        if source.tenant_id != actor.tenant_id or source.adapter_type != "databricks-sql":
            raise Forbidden("Source access is not authorized")
        self._check(source, actor.actor_id, management=True)

    def _requires_policy(self, source: SourceDefinition) -> bool:
        if source.adapter_type != "databricks-sql":
            return False
        has_contract = "contract" in json.loads(source.configuration_json)
        if not has_contract and self.require_runtime_contract:
            raise Forbidden("This deployment requires a governed Databricks source")
        return has_contract

    def execution(self, source: SourceDefinition, actor_id: str) -> None:
        if self._requires_policy(source):
            self._check(source, actor_id, management=False)

    def registration(self, actor: Actor, source: SourceDefinition) -> None:
        if self._requires_policy(source):
            self.authorize(actor, source)


class ProviderApproval(Protocol):
    def connections(self, actor: Actor) -> list[str]: ...

    def list_templates(self, actor: Actor, connection_ref: str) -> list[tuple[str, str]]: ...

    def create(
        self,
        actor: Actor,
        source_id: str,
        version: str,
        configuration: dict[str, object],
        limits: ExtractionLimits,
        allowed_actor_ids: tuple[str, ...],
    ) -> SourceDefinition: ...

    def authorize(self, actor: Actor, source: SourceDefinition) -> None: ...
    def registration(self, actor: Actor, source: SourceDefinition) -> None: ...
    def execution(self, source: SourceDefinition, actor_id: str) -> None: ...


_MANAGED_TYPES = frozenset({"databricks-sql", "oracle-sql", "s3-object"})


class SourceApprovalDispatcher:
    """Managed adapter authorization is independent of acquisition registration."""

    def __init__(
        self,
        providers: Mapping[str, ProviderApproval],
        administrative_extensions: Iterable[tuple[str, str]],
    ) -> None:
        self._providers = MappingProxyType(dict(providers))
        self._administrative = frozenset(
            (kind, version)
            for kind, version in administrative_extensions
            if kind not in _MANAGED_TYPES and kind != "file"
        ) | {("file", "1")}

    def _handler(self, kind: str, version: str = "1") -> ProviderApproval:
        handler = self._providers.get(kind) if version == "1" else None
        if handler is None:
            raise Forbidden("Source adapter is unavailable for this operation")
        return handler

    def connections(self, actor: Actor, *, adapter_type: str = "databricks-sql") -> list[str]:
        # Preserve the response shape and implicit choice of the legacy endpoint.
        if adapter_type == "databricks-sql" and adapter_type not in self._providers:
            return []
        return self._handler(adapter_type).connections(actor)

    def list_templates(
        self, actor: Actor, connection_ref: str, *, adapter_type: str
    ) -> list[tuple[str, str]]:
        return self._handler(adapter_type).list_templates(actor, connection_ref)

    def create(
        self,
        actor: Actor,
        source_id: str,
        version: str,
        configuration: dict[str, object],
        limits: ExtractionLimits,
        allowed_actor_ids: tuple[str, ...],
        *,
        adapter_type: str = "databricks-sql",
    ) -> SourceDefinition:
        return self._handler(adapter_type).create(
            actor, source_id, version, configuration, limits, allowed_actor_ids
        )

    def authorize(self, actor: Actor, source: SourceDefinition) -> None:
        self._handler(source.adapter_type, source.adapter_version).authorize(actor, source)

    def registration(self, actor: Actor, source: SourceDefinition) -> None:
        if (source.adapter_type, source.adapter_version) not in self._administrative:
            self._handler(source.adapter_type, source.adapter_version).registration(actor, source)

    def execution(self, source: SourceDefinition, actor_id: str) -> None:
        if (source.adapter_type, source.adapter_version) not in self._administrative:
            self._handler(source.adapter_type, source.adapter_version).execution(source, actor_id)
