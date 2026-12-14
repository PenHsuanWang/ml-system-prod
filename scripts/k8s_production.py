"""Prepare a private Production foundation plan. Cluster checks are read-only."""

from __future__ import annotations

import argparse
import base64
import hashlib
import ipaddress
import json
import os
import re
import ssl
import stat
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

import yaml
from aio_pika.connection import make_url as make_amqp_url
from alembic.script import ScriptDirectory
from redis.asyncio.connection import parse_url as parse_redis_url
from sqlalchemy.engine import make_url as make_sql_url
from sqlalchemy.exc import ArgumentError

from bootstrap.deployment_entrypoint import (
    PRIVATE_KEYS,
    REQUIRED,
    WRITER_KEYS,
    _credential_identity,
    _pairs,
    load_runtime_environment,
)
from bootstrap.init_files import SetupError
from bootstrap.ml_config import MLSettings
from bootstrap.provider_configuration import (
    CAPABILITIES,
    configuration_name,
    prepare_providers,
    provider_environment,
)
from scripts.export_openapi import BUNDLE_FILES, DEFAULT_MAX_BYTES, ExportError, verify_bundle
from scripts.k8s_foundation import NAMESPACES, ROOT, private_write
from scripts.k8s_serving_admission import serving_admission
from src.domain.ml import Actor, MLError
from src.infrastructure.catalog.policy import DatabricksDiscoveryPolicy
from src.infrastructure.ingestion.adapters.databricks_contract import (
    parse_connections,
)
from src.infrastructure.ingestion.adapters.source_approval import DatabricksSourceApproval
from src.plugins.evaluation.ebm_v1 import EBMQualityPolicy

PROFILE = ROOT / "deploy/k8s/overlays/production"
PRIVATE_ROOT = ROOT / "var"
ROLES = tuple(role for role in REQUIRED if role not in {"operator", "contract-publisher"})
PLAN_FILES = ("admission.yaml", "common.yaml", "migration.yaml", "preflight.json", "workloads.yaml")
WORKLOADS = {"ml-" + role for role in ROLES if role not in {"serving", "migrate"}}
APP_NAME = "app.kubernetes.io/name"
SERVING_SELECTOR = {"app.kubernetes.io/part-of": "ml-system", "ml-system/stage": "serving"}
ROLE_DEPENDENCIES = {
    "migrate": {"sql"},
    "management": {"sql"},
    "relay": {"sql", "rabbitmq"},
    "supervisor": {"sql", "rabbitmq", "redis", "mlflow", "kubernetes_api"},
    "control": {"sql", "mlflow", "kubernetes_api"},
    "gateway": {"sql"},
    "ingestion-worker": {"sql"},
    "dataset-build-worker": {"sql"},
    "serving": {"sql", "mlflow"},
}
SCOPE = set.union(*ROLE_DEPENDENCIES.values())
PLACEHOLDER = re.compile(
    r"REPLACE_WITH|APPROVED_|UNCONFIGURED|\b(?:REPLACE|CHANGEME)\b|\$[{(]|<[^>]+>", re.I
)
DNS_LABEL = r"[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?"
IMAGE = (
    rf"({DNS_LABEL}(?:\.{DNS_LABEL})*(?::[1-9][0-9]{{0,4}})?"
    r"(?:/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)+)@(sha256:[a-f0-9]{64})"
)
# The dynamic Serving workload uses the adapter's existing fixed envelope. See the regression.
SERVING_RESOURCES = {
    "requests": {"cpu": "50m", "memory": "256Mi", "ephemeral-storage": "128Mi"},
    "limits": {"cpu": "1", "memory": "1536Mi", "ephemeral-storage": "2Gi"},
}


class PreflightError(ValueError):
    """A rejection that is safe to show without the submitted configuration."""


def require(condition: bool, message: str) -> None:
    if not condition:
        raise PreflightError(message)


def object_keys(value, keys, area):
    require(isinstance(value, dict) and set(value) == keys, f"Invalid {area} fields")
    return value


def checked_directory(path: Path, *, existing: bool) -> Path:
    directory = path.absolute()
    require(
        PRIVATE_ROOT in directory.parents
        and ".." not in directory.parts
        and not any(item.is_symlink() for item in (directory, *directory.parents)),
        "Use a nonsymlink directory below repository var/",
    )
    if existing:
        info = directory.stat()
        require(
            stat.S_ISDIR(info.st_mode)
            and info.st_uid == os.geteuid()
            and not stat.S_IMODE(info.st_mode) & 0o077,
            "The input directory must be private and owned by the operator",
        )
    return directory


def read_site_file(path: Path, maximum: int) -> bytes:
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        require(
            stat.S_ISREG(info.st_mode)
            and info.st_uid == os.geteuid()
            and not stat.S_IMODE(info.st_mode) & 0o077
            and 0 < info.st_size <= maximum,
            "Site inputs must be bounded private regular files owned by the operator",
        )
        require(info.st_nlink == 1, "Site inputs must not be hard-linked")
        data = stream.read(maximum + 1)
    require(len(data) <= maximum, "Site input exceeds its size limit")
    return data


def amount(quantity, resource):
    if resource == "cpu":
        scales = {"": 1000, "m": 1}
    else:
        scales = {"Mi": 2**20, "Gi": 2**30, "Ti": 2**40}
    suffixes = "|".join(scales)
    match = (
        re.fullmatch(r"([1-9][0-9]{0,9})(" + suffixes + ")", quantity)
        if isinstance(quantity, str)
        else None
    )
    require(match is not None, f"Specify a positive {resource} quantity in supported units")
    return int(match[1]) * scales[match[2]]


def validate_budget(budget):
    object_keys(budget, {"requests", "limits"}, "resource budget")
    for values in budget.values():
        object_keys(values, {"cpu", "memory", "ephemeral-storage"}, "resource quantities")
    for key, request in budget["requests"].items():
        require(
            amount(request, key) <= amount(budget["limits"][key], key),
            "A resource request exceeds its limit",
        )


def resource_review(resources):
    object_keys(resources, set(ROLES) | {"init"}, "resource budget")
    for budget in resources.values():
        validate_budget(budget)
    require(
        resources["serving"] == SERVING_RESOURCES,
        "Native Serving requires approval of its existing fixed adapter budget",
    )


def kubectl(*arguments):
    try:
        return subprocess.run(
            ["kubectl", *arguments], check=True, capture_output=True, text=True, timeout=45
        ).stdout
    except (OSError, subprocess.SubprocessError):
        raise PreflightError(
            "kubectl operation failed; check approved context and permissions"
        ) from None


def validate_target(site):
    namespace, context = site["namespace"], site["context"]
    reserved = set(NAMESPACES) | {
        "default",
        "ml-production-template",
        "ml-k8s-storage-contracts",
    }
    require(
        isinstance(namespace, str)
        and re.fullmatch(DNS_LABEL, namespace)
        and namespace not in reserved
        and not namespace.startswith("kube-"),
        "Specify a dedicated Production namespace",
    )
    require(
        isinstance(context, str)
        and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,252}", context)
        and not context.lower().startswith(("minikube", "kind-", "docker-desktop")),
        "Specify a dedicated approved target context",
    )


def validate_storage(storage):
    object_keys(
        storage,
        {"claim", "class", "driver", "mode", "capacity", "binding", "reclaim"},
        "storage contract",
    )
    require(
        storage["claim"] == "ml-runtime"
        and storage["mode"] == "ReadWriteMany"
        and storage["reclaim"] == "Retain"
        and storage["binding"] in {"Immediate", "WaitForFirstConsumer"},
        "Production requires a pre-provisioned RWX ml-runtime claim with Retain",
    )
    for key in ("class", "driver"):
        require(
            isinstance(storage[key], str)
            and len(storage[key]) <= 253
            and all(re.fullmatch(DNS_LABEL, part) for part in storage[key].split(".")),
            "Specify the explicit StorageClass and CSI driver",
        )
    amount(storage["capacity"], "storage")


def role_environment(config, directory, role):
    if role == "serving":
        config = {**config, "ML_SERVING_BACKEND": "local"}
    values = {
        **config,
        "ML_RUNTIME_ROLE": role,
        "ML_RUNTIME_CONFIG_FILE": str(directory / (role + ".json")),
        "MLFLOW_TRACKING_SERVER_CERT_PATH": str(directory / "mlflow-ca.crt"),
    }
    if role in {"supervisor", "control"}:
        values.update(
            ML_TRAINING_POD_NAME="preflight-pod",
            ML_TRAINING_POD_UID="00000000-0000-4000-a000-000000000001",
            ML_TRAINING_CONTAINER=role,
        )
    try:
        resolved = load_runtime_environment(values)
        MLSettings.from_env(resolved)
    except (OSError, ValueError):
        raise PreflightError(f"Invalid private configuration for role {role}") from None
    keys = PRIVATE_KEYS - WRITER_KEYS if role == "serving" else PRIVATE_KEYS
    private = {key: value for key, value in resolved.items() if key in keys}
    require(
        not any(PLACEHOLDER.search(value) for value in private.values()),
        f"Unresolved private configuration for role {role}",
    )
    return private


def sql_connection(value):
    try:
        url = make_sql_url(value)
    except (ArgumentError, ValueError):
        raise PreflightError("Invalid application database configuration") from None
    # SQLAlchemy's psycopg dialect merges query parameters over the URL authority.
    overrides = {
        "host",
        "hostaddr",
        "port",
        "dbname",
        "database",
        "user",
        "service",
        "servicefile",
        "dsn",
        "conninfo",
    }
    require(
        not overrides.intersection(key.lower() for key in url.query),
        "PostgreSQL destination overrides require separate site qualification",
    )
    require(
        url.host is not None
        and re.fullmatch(r"[a-zA-Z0-9._:-]+", url.host) is not None
        and (url.port is None or 1 <= url.port <= 65535)
        and bool(url.database)
        and "=" not in url.database
        and not url.database.lower().startswith(("postgres://", "postgresql://")),
        "Configure a single PostgreSQL TCP endpoint and an explicit database",
    )
    return url.username, (url.host.lower(), url.port or 5432, url.database)


def broker_endpoint(value):
    try:
        url = make_amqp_url(value)
        port = url.port or {"amqp": 5672, "amqps": 5671}[url.scheme]
        # Match aiormq's treatment of omitted, escaped and nested vhosts.
        vhost = url.path[1:].replace("%2F", "/") or "/"
        return url.scheme, url.host, port, vhost
    except (KeyError, ValueError):
        raise PreflightError("Invalid RabbitMQ endpoint configuration") from None


def validate_principals(private):
    sql = {
        role: sql_connection(config["ML_DATABASE_URL"])
        for role, config in private.items()
        if "ML_DATABASE_URL" in config
    }
    migration_user, application_endpoint = sql.pop("migrate")
    require(
        bool(migration_user) and all(user and user != migration_user for user, _ in sql.values()),
        "Migration and runtime require distinct SQL identities for the application database",
    )
    require(
        all(endpoint == application_endpoint for _, endpoint in sql.values()),
        "Migration and runtime must use one approved application database endpoint",
    )
    identity = [
        sql_connection(config["APP_IDENTITY_DATABASE_URL"])
        for config in private.values()
        if "APP_IDENTITY_DATABASE_URL" in config
    ]
    ml_logins = {migration_user} | {user for user, _ in sql.values()}
    identity_logins = {user for user, _ in identity}
    require(
        len(identity_logins) == len(identity)
        and not identity_logins & ml_logins
        and all(user and endpoint == application_endpoint for user, endpoint in identity),
        "Require distinct scoped Identity logins on the approved application database",
    )
    relay = broker_endpoint(private["relay"]["ML_RABBITMQ_URL"])
    require(
        relay == broker_endpoint(private["supervisor"]["ML_RABBITMQ_URL"]),
        "Relay and Supervisor must use the same approved RabbitMQ endpoint and vhost",
    )
    writers = {
        _credential_identity(private[role], "MLFLOW_TRACKING_")
        for role in ("control", "supervisor")
    }
    readers = {
        _credential_identity(private[role], "ML_SERVING_MLFLOW_") for role in ("control", "serving")
    }
    require(writers.isdisjoint(readers), "MLflow writer and reader identities must be distinct")
    jwt = {config["APP_JWT_SECRET"] for config in private.values() if "APP_JWT_SECRET" in config}
    require(len(jwt) == 1, "Identity consumers require consistent JWT configuration")
    return {"sql": {application_endpoint[1]}, "rabbitmq": {relay[2]}}


def dependency_ports(private, tracking):
    try:
        redis = parse_redis_url(private["supervisor"]["ML_REDIS_URL"])
        redis_port = int(redis.get("port", 6379))  # TCP default also applies to SSLConnection.
    except (TypeError, ValueError):
        raise PreflightError("Invalid Redis endpoint configuration") from None
    require(1 <= redis_port <= 65535, "Invalid Redis endpoint port")
    ports = {"mlflow": {urlsplit(tracking).port or 443}, "redis": {redis_port}}
    return ports


def approved_peers(value):
    require(
        isinstance(value, dict) and value.keys() <= {"cidrs", "pods"},
        "Invalid network peer fields",
    )
    cidrs, pods = value.get("cidrs", []), value.get("pods", [])
    require(
        isinstance(cidrs, list)
        and isinstance(pods, list)
        and 0 < len(cidrs) + len(pods) <= 32
        and all(isinstance(cidr, str) for cidr in cidrs),
        "Network rules require bounded approved peers",
    )
    try:
        networks = [ipaddress.ip_network(cidr) for cidr in cidrs]
    except ValueError:
        raise PreflightError("Invalid approved network CIDR") from None
    require(
        all(
            net.prefixlen > 0
            for version in (4, 6)
            for net in ipaddress.collapse_addresses(n for n in networks if n.version == version)
        ),
        "Unrestricted network peers are forbidden",
    )
    peers = [{"ipBlock": {"cidr": str(net)}} for net in networks]
    for pod in pods:
        object_keys(pod, {"namespace", "labels"}, "network Pod peer")
        namespace, labels = pod["namespace"], pod["labels"]
        require(
            isinstance(namespace, str)
            and re.fullmatch(DNS_LABEL, namespace) is not None
            and isinstance(labels, dict)
            and 0 < len(labels) <= 16
            and all(
                isinstance(key, str)
                and len(key) <= 317
                and re.fullmatch(
                    rf"(?:{DNS_LABEL}(?:\.{DNS_LABEL})*/)?"
                    r"[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?",
                    key,
                )
                and isinstance(label, str)
                and re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?", label)
                for key, label in labels.items()
            ),
            "Network Pod peers require a named namespace and explicit Pod labels",
        )
        peers.append(
            {
                "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": namespace}},
                "podSelector": {"matchLabels": labels},
            }
        )
    return peers


def network_policies(egress, network, namespace, ports, *, enrollment=None):
    object_keys(network, {"dns", "ingress"}, "site network")
    enrollment = enrollment or {}
    web = enrollment.get("frontend")
    ingress = network["ingress"]
    api_roles = {"management": 8000, "gateway": 8001}
    require(
        isinstance(ingress, dict)
        and (set(ingress) <= api_roles.keys() if web else set(ingress) == api_roles.keys()),
        "Invalid site ingress fields",
    )
    source_scopes = set(enrollment) & {"source", "catalog"}
    optional_egress = (
        {"source"}
        if not source_scopes
        else {"discovery" if scope == "catalog" else scope for scope in source_scopes}
    )
    native_keys = set(enrollment) & set(CAPABILITIES)
    require(
        isinstance(egress, dict)
        and SCOPE <= egress.keys() <= SCOPE | optional_egress | native_keys
        and (not source_scopes or optional_egress <= egress.keys())
        and native_keys <= egress.keys(),
        "Invalid network egress fields",
    )
    if source_scopes:
        require(
            all(
                isinstance(egress[key], dict) and egress[key].get("ports") == [443]
                for key in optional_egress
            ),
            "Databricks enrollment requires explicit HTTPS-only egress",
        )
    for key in native_keys:
        rule = object_keys(egress[key], {"cidrs", "ports"}, "native provider egress")
        required_ports = sorted(enrollment[key]["provider"].ports)
        require(
            rule["ports"] == required_ports,
            "Native provider egress requires exactly the enrolled TCP ports in ascending order",
        )
    rules = {}
    for name, value in egress.items():
        require(
            isinstance(value, dict) and value.keys() <= {"cidrs", "pods", "ports"},
            "Invalid network egress fields",
        )
        peers = approved_peers({key: val for key, val in value.items() if key != "ports"})
        selected = value.get("ports")
        require(
            isinstance(selected, list)
            and 0 < len(selected) <= 16
            and all(type(port) is int and 1 <= port <= 65535 for port in selected),
            "Network egress needs explicit bounded TCP ports",
        )
        effective = ports.get(name, set())
        require(effective <= set(selected), "Egress omits a configured endpoint port")
        rules[name] = {
            "to": peers,
            "ports": [
                {"protocol": "TCP", "port": port} for port in sorted(effective or set(selected))
            ],
        }
    dns = {
        "to": approved_peers(network["dns"]),
        "ports": [{"protocol": protocol, "port": 53} for protocol in ("TCP", "UDP")],
    }
    serving_port = [{"protocol": "TCP", "port": 8001}]
    policies = []

    def policy(name, selector, **access):
        policies.append(
            {
                "apiVersion": "networking.k8s.io/v1",
                "kind": "NetworkPolicy",
                "metadata": {"name": name, "namespace": namespace},
                "spec": {
                    "podSelector": selector,
                    "policyTypes": ["Ingress", "Egress"],
                    **access,
                },
            }
        )

    policy("production-default-deny", {})
    for role, dependencies in ROLE_DEPENDENCIES.items():
        names = set(dependencies)
        if "source" in rules and (
            (role == "ingestion-worker" and ("source" in source_scopes or not native_keys))
            or (role == "management" and not source_scopes and not native_keys)
        ):
            names.add("source")
        if role == "management" and "discovery" in rules:
            names.add("discovery")
        if role in {"management", "ingestion-worker"}:
            scope = "discovery" if role == "management" else "acquisition"
            names.update(key for key in native_keys if key.endswith("-" + scope))
        restricted_ports = {
            rule["port"]
            for key in names & (native_keys | (optional_egress if source_scopes else set()))
            for rule in rules[key]["ports"]
        }
        for port in restricted_ports:
            cidrs = [
                ipaddress.ip_network(peer["ipBlock"]["cidr"])
                for key in names
                if {"protocol": "TCP", "port": port} in rules[key]["ports"]
                for peer in rules[key]["to"]
                if "ipBlock" in peer
            ]
            require(
                all(
                    network.prefixlen > 0
                    for version in (4, 6)
                    for network in ipaddress.collapse_addresses(
                        peer for peer in cidrs if peer.version == version
                    )
                ),
                "Additive source or discovery rules allow unrestricted HTTPS egress"
                if port == 443
                else "Additive source or discovery rules allow unrestricted network egress",
            )
        out = [dns, *(rules[key] for key in sorted(names - {"kubernetes_api"}))]
        incoming = []
        if role in {"control", "gateway"}:
            out.append(
                {"to": [{"podSelector": {"matchLabels": SERVING_SELECTOR}}], "ports": serving_port}
            )
        if role in ingress:
            incoming.append(
                {
                    "from": approved_peers(ingress[role]),
                    "ports": [{"protocol": "TCP", "port": api_roles[role]}],
                }
            )
        if web and role in api_roles:
            incoming.append(
                {
                    "from": [{"podSelector": {"matchLabels": {APP_NAME: "ml-frontend"}}}],
                    "ports": [{"protocol": "TCP", "port": api_roles[role]}],
                }
            )
        if role == "serving":
            incoming.append(
                {
                    "from": [
                        {"podSelector": {"matchLabels": {APP_NAME: "ml-" + peer}}}
                        for peer in ("control", "gateway")
                    ],
                    "ports": serving_port,
                }
            )
        labels = SERVING_SELECTOR if role == "serving" else {APP_NAME: "ml-" + role}
        policy("production-" + role, {"matchLabels": labels}, ingress=incoming, egress=out)
    policy(
        "production-kubernetes-api",
        {
            "matchExpressions": [
                {"key": APP_NAME, "operator": "In", "values": ["ml-control", "ml-supervisor"]}
            ]
        },
        egress=[rules["kubernetes_api"]],
    )
    if web:
        policy(
            "production-frontend",
            {"matchLabels": {APP_NAME: "ml-frontend"}},
            ingress=[
                {
                    "from": approved_peers(web["ingress"]),
                    "ports": [{"protocol": "TCP", "port": 8080}],
                }
            ],
            egress=[
                dns,
                *(
                    {
                        "to": [{"podSelector": {"matchLabels": {APP_NAME: "ml-" + role}}}],
                        "ports": [{"protocol": "TCP", "port": port}],
                    }
                    for role, port in api_roles.items()
                ),
            ],
        )
    return policies


def live_preflight(site, context, *, claim_uid=None):
    require(context == site["context"], "Explicit context does not match the approved target")
    namespace, storage = site["namespace"], site["storage"]

    def get(kind, name):
        return json.loads(
            kubectl(
                "--context=" + context, "--namespace=" + namespace, "get", kind, name, "-o", "json"
            )
        )

    ns = get("namespace", namespace)
    claim = get("pvc", storage["claim"])
    provisioner = get("storageclass", storage["class"])
    require(
        ns["status"]["phase"] == "Active"
        and not ns["metadata"].get("deletionTimestamp")
        and not claim["metadata"].get("deletionTimestamp")
        and (claim_uid is None or claim["metadata"]["uid"] == claim_uid),
        "The approved namespace and claim must be active",
    )
    require(
        provisioner["provisioner"] == storage["driver"]
        and provisioner.get("volumeBindingMode", "Immediate") == storage["binding"]
        and provisioner.get("reclaimPolicy", "Delete") == storage["reclaim"],
        "StorageClass does not match the approved driver, binding and reclaim policy",
    )
    spec = claim["spec"]
    require(
        spec["storageClassName"] == storage["class"]
        and spec["accessModes"] == ["ReadWriteMany"]
        and spec.get("volumeMode", "Filesystem") == "Filesystem"
        and claim["status"]["phase"] == "Bound"
        and "ReadWriteMany" in claim["status"]["accessModes"]
        and amount(spec["resources"]["requests"]["storage"], "storage")
        >= amount(storage["capacity"], "storage")
        and amount(claim["status"]["capacity"]["storage"], "storage")
        >= amount(storage["capacity"], "storage"),
        "The existing claim is not bound with the approved RWX class and capacity",
    )
    pv = get("pv", spec["volumeName"])
    backing = pv["spec"]
    ref = backing["claimRef"]
    require(
        pv["status"]["phase"] == "Bound"
        and not pv["metadata"].get("deletionTimestamp")
        and backing.get("storageClassName") == storage["class"]
        and backing.get("volumeMode", "Filesystem") == "Filesystem"
        and backing["persistentVolumeReclaimPolicy"] == storage["reclaim"]
        and backing.get("csi", {}).get("driver") == storage["driver"]
        and (ref["namespace"], ref["name"], ref["uid"])
        == (namespace, storage["claim"], claim["metadata"]["uid"])
        and "ReadWriteMany" in backing["accessModes"],
        "The bound CSI volume does not match the enrolled claim",
    )
    return "BOUND_CSI_CONTRACT_MATCHED"


def check_workload_references(stages):
    common = {(doc["kind"], doc["metadata"]["name"]) for doc in stages["common"]}
    common.add(("ConfigMap", "kube-root-ca.crt"))  # Standard namespaced API CA projection.
    for doc in stages["migration"] + stages["workloads"]:
        pod = doc["spec"]["template"]["spec"]
        require(
            ("ServiceAccount", pod["serviceAccountName"]) in common,
            "Unknown workload ServiceAccount",
        )
        name = doc["metadata"]["name"]
        labels = doc["spec"]["template"]["metadata"]["labels"]
        require(
            labels.get(APP_NAME) == name
            and labels.get("ml-system/stage") != "serving"
            and pod["serviceAccountName"] == name
            and pod.get("automountServiceAccountToken") is False,
            "Production workload identity must match its role network boundaries",
        )
        has_token = any(
            "serviceAccountToken" in source
            for volume in pod["volumes"]
            for source in volume.get("projected", {}).get("sources", [])
        )
        require(
            has_token == (name in {"ml-control", "ml-supervisor"}),
            "Only Control and Supervisor may project their required API token",
        )
        volumes = {volume["name"] for volume in pod["volumes"]}
        for volume in pod["volumes"]:
            sources = volume.get("projected", {}).get("sources", [volume])
            for source in sources:
                for key, kind, name_key in (
                    ("secret", "Secret", "secretName"),
                    ("configMap", "ConfigMap", "name"),
                ):
                    if key in source:
                        require(
                            (kind, source[key][name_key]) in common,
                            "Unknown workload configuration reference",
                        )
        for container in pod.get("initContainers", []) + pod["containers"]:
            for entry in container.get("env", []):
                secret = entry.get("valueFrom", {}).get("secretKeyRef")
                if secret is None:
                    continue
                scope = {
                    ("ml-ingestion-worker", "ingestion-worker", "DATABRICKS_TOKEN"): "source",
                    ("ml-management", "management", "ML_DISCOVERY_DATABRICKS_TOKEN"): "catalog",
                }.get((name, container["name"], entry["name"]))
                require(
                    scope is not None
                    and re.fullmatch(
                        rf"ml-site-{scope}-{container['name']}-[a-f0-9]{{24}}", secret["name"]
                    )
                    and secret == {"name": secret["name"], "key": "access-token"}
                    and ("Secret", secret["name"]) in common,
                    "Unknown or out-of-scope workload token reference",
                )
            require(
                all(mount["name"] in volumes for mount in container.get("volumeMounts", [])),
                "A workload mount references an unknown volume",
            )


def configure_availability(stages, requested):
    roles = {"management", "gateway"}
    require(
        isinstance(requested, dict)
        and requested.keys() <= roles
        and all(type(count) is int and count in {1, 2} for count in requested.values()),
        "Production HA accepts one or two replicas for Management and Gateway only",
    )
    for doc in stages["workloads"]:
        name = doc["metadata"]["name"]
        role = name.removeprefix("ml-")
        spec = doc["spec"]
        require(
            spec["replicas"] == 1 and spec["strategy"] == {"type": "Recreate"},
            "Production template workloads must start as singletons",
        )
        if requested.get(role, 1) == 1:
            continue
        selector = {"matchLabels": {APP_NAME: name}}
        spec.update(
            replicas=2,
            strategy={
                "type": "RollingUpdate",
                "rollingUpdate": {"maxUnavailable": 0, "maxSurge": 1},
            },
            minReadySeconds=10,
            progressDeadlineSeconds=600,
        )
        spec["template"]["spec"]["topologySpreadConstraints"] = [
            {
                "maxSkew": 1,
                "minDomains": 2,
                "topologyKey": "kubernetes.io/hostname",
                "whenUnsatisfiable": "DoNotSchedule",
                "nodeTaintsPolicy": "Honor",
                "labelSelector": selector,
            }
        ]
        stages["common"].append(
            {
                "apiVersion": "policy/v1",
                "kind": "PodDisruptionBudget",
                "metadata": {"name": name, "namespace": doc["metadata"]["namespace"]},
                "spec": {"selector": selector, "minAvailable": 1},
            }
        )


def release_migration(job, revision, image, execution):
    require(
        isinstance(execution, str) and re.fullmatch(r"[a-z0-9]{8,24}", execution),
        "Supply a unique lowercase alphanumeric migration execution ID",
    )
    diff = subprocess.run(
        ["git", "diff", "--quiet", revision, "--", "migrations"],
        cwd=ROOT,
        capture_output=True,
        timeout=10,
        check=False,
    )
    untracked = subprocess.run(
        ["git", "ls-files", "--others", "--exclude-standard", "--", "migrations"],
        cwd=ROOT,
        capture_output=True,
        timeout=10,
        check=False,
    )
    require(
        diff.returncode == untracked.returncode == 0 and not untracked.stdout,
        "Prepare from a checkout matching the release migrations",
    )
    schema = ScriptDirectory(str(ROOT / "migrations")).get_current_head()
    require(bool(schema), "The release must have exactly one Alembic head")
    name = f"ml-migrate-{revision[:12]}-{execution}"
    annotations = {"ml-system/release": revision, "ml-system/schema": schema}
    job["metadata"].update(name=name, annotations=annotations)
    job["spec"]["template"]["metadata"]["annotations"] = annotations.copy()
    return {"job": name, "source_revision": revision, "image": image, "expected_schema": schema}


def check_runtime_separation(stages, namespace, ha, *, web=False):
    workloads = {doc["metadata"]["name"]: doc["spec"] for doc in stages["workloads"]}
    common = {(doc["kind"], doc["metadata"]["name"]): doc for doc in stages["common"]}
    pods = {}
    for role in ("control", "gateway"):
        name = "ml-" + role
        spec = workloads[name]
        template = spec["template"]
        pod = template["spec"]
        labels = template["metadata"]["labels"]
        require(
            spec["replicas"] == (ha.get("gateway", 1) if role == "gateway" else 1)
            and spec["selector"] == {"matchLabels": {"app.kubernetes.io/name": name}}
            and labels.get("app.kubernetes.io/name") == name
            and labels.get("app.kubernetes.io/part-of") == "ml-system"
            and [item["name"] for item in pod["initContainers"]] == ["prepare-" + role]
            and [item["name"] for item in pod["containers"]] == [role],
            f"Production {role.capitalize()} must have an independent Pod template",
        )
        require(
            pod["serviceAccountName"] == name
            and pod["automountServiceAccountToken"] is False
            and common.get(("ServiceAccount", name), {}).get("automountServiceAccountToken")
            is False,
            f"Production {role.capitalize()} requires its dedicated ServiceAccount "
            "with token automount disabled",
        )
        pods[role] = pod

    service = common.get(("Service", "ml-gateway"), {}).get("spec", {})
    require(
        service.get("selector") == {"app.kubernetes.io/name": "ml-gateway"}
        and service.get("type", "ClusterIP") == "ClusterIP"
        and service.get("ports") == [{"name": "http", "port": 8001, "targetPort": 8001}],
        "Production Gateway Service must select the independent Gateway on port 8001",
    )
    bindings = {name: doc for (kind, name), doc in common.items() if kind == "RoleBinding"}
    expected = {
        "ml-serving-controller": {"ml-control"},
        "ml-training-observer": {"ml-control", "ml-supervisor"},
    }
    require(
        bindings.keys() == expected.keys()
        and all(
            binding["roleRef"]
            == {"kind": "Role", "name": name, "apiGroup": "rbac.authorization.k8s.io"}
            and {(s["kind"], s["name"], s.get("namespace")) for s in binding["subjects"]}
            == {("ServiceAccount", account, namespace) for account in expected[name]}
            for name, binding in bindings.items()
        ),
        "Production controller RoleBindings must preserve Control and Supervisor authority only",
    )

    gateway = pods["gateway"]
    volumes = {
        v["name"]: {k: value for k, value in v.items() if k != "name"} for v in gateway["volumes"]
    }
    require(
        volumes
        == {
            "foundation": {"configMap": {"name": "ml-foundation-files", "defaultMode": 292}},
            "ca-source": {"configMap": {"name": "mlflow-ca", "defaultMode": 292}},
            "gateway-source": {"secret": {"secretName": "ml-runtime-gateway", "defaultMode": 292}},
            "gateway-private": {"emptyDir": {"medium": "Memory", "sizeLimit": "2Mi"}},
            "gateway-tmp": {"emptyDir": {"sizeLimit": "256Mi"}},
        },
        "Production Gateway volumes must contain only its role configuration and bounded scratch",
    )
    init, application = gateway["initContainers"][0], gateway["containers"][0]
    for container, is_init in ((init, True), (application, False)):
        require(
            container.get("envFrom") == [{"configMapRef": {"name": "ml-runtime"}}]
            and container.get("env")
            == [{"name": "ML_RUNTIME_ROLE", "value": "gateway"}]
            + ([{"name": "ML_WAIT_FOR_SCHEMA", "value": "true"}] if is_init else [])
            + (
                [{"name": "ML_GATEWAY_IDENTITY_PREFIX", "value": "/mgmt/api/v1/identity"}]
                if web and not is_init
                else []
            ),
            "Production Gateway environment must use its own runtime role",
        )
        mounts = {
            m["name"]: (m["mountPath"], m.get("readOnly", False)) for m in container["volumeMounts"]
        }
        expected_mounts = {
            "gateway-private": ("/run/private", not is_init),
            "gateway-tmp": ("/tmp", False),
        }
        if is_init:
            expected_mounts.update(
                {
                    "foundation": ("/foundation", True),
                    "ca-source": ("/projected/ca", True),
                    "gateway-source": ("/projected/role", True),
                }
            )
        require(mounts == expected_mounts, "Production Gateway must mount only its role paths")

    control = pods["control"]
    container = control["containers"][0]
    mounts = {m["mountPath"]: m for m in container["volumeMounts"]}
    volumes = {v["name"]: v for v in control["volumes"]}
    require(
        not any(name.startswith("gateway-") for name in volumes)
        and {v["secret"]["secretName"] for v in volumes.values() if "secret" in v}
        == {"ml-runtime-control"}
        and volumes.get("control-source", {}).get("secret", {}).get("secretName")
        == "ml-runtime-control"
        and mounts.get("/run/private")
        == {"name": "control-private", "mountPath": "/run/private", "readOnly": True}
        and volumes.get("runtime", {}).get("persistentVolumeClaim", {}).get("claimName")
        == "ml-runtime"
        and mounts.get("/app/var/datasets")
        == {
            "name": "runtime",
            "mountPath": "/app/var/datasets",
            "subPath": "datasets",
            "readOnly": True,
        }
        and mounts.get("/app/var/executions")
        == {"name": "runtime", "mountPath": "/app/var/executions", "subPath": "executions"},
        "Production Control must retain its own configuration and Dataset/Execution mounts",
    )
    sources = volumes.get("kubernetes-api", {}).get("projected", {}).get("sources", [])
    require(
        mounts.get("/run/kubernetes")
        == {"name": "kubernetes-api", "mountPath": "/run/kubernetes", "readOnly": True}
        and any(item.get("serviceAccountToken", {}).get("path") == "token" for item in sources)
        and any(item.get("configMap", {}).get("name") == "kube-root-ca.crt" for item in sources),
        "Production Control must retain its projected Kubernetes API token and CA",
    )
    env = {item["name"]: item for item in container["env"]}
    require(
        env.get("ML_TRAINING_CONTAINER", {}).get("value") == "control"
        and all(
            env.get(key, {}).get("valueFrom", {}).get("fieldRef", {}).get("fieldPath") == field
            for key, field in (
                ("ML_TRAINING_POD_NAME", "metadata.name"),
                ("ML_TRAINING_POD_UID", "metadata.uid"),
            )
        ),
        "Production Control must retain Pod Training identity",
    )


def role_secret(role, values, namespace):
    data = json.dumps(values, ensure_ascii=False, separators=(",", ":")).encode()
    require(len(data) <= 65536, "Rendered role configuration exceeds the runtime size limit")
    return {
        "apiVersion": "v1",
        "kind": "Secret",
        "metadata": {"name": "ml-runtime-" + role, "namespace": namespace},
        "type": "Opaque",
        "data": {"runtime.json": base64.b64encode(data).decode("ascii")},
    }


def approval_reference(value):
    require(
        isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", value),
        "Supply an immutable site approval reference",
    )


def sha256(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def plan_files(directory):
    directory = checked_directory(directory, existing=True)
    require(
        {file.name for file in directory.iterdir()} == set(PLAN_FILES),
        "Unexpected file in the prepared plan",
    )
    return {name: read_site_file(directory / name, 2 * 1024 * 1024) for name in PLAN_FILES}


def plan_digest(files):
    manifest = {name: sha256(content) for name, content in files.items()}
    return sha256(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode())


def site_enrollment(directory, raw):
    require(
        isinstance(raw, dict)
        and raw.keys() <= {"source", "catalog", "ebm", "frontend", *CAPABILITIES},
        "Invalid site enrollment fields",
    )
    used_files = {"site.json", "mlflow-ca.crt", "frontend-release.json", "qualification.json"}
    used_files.update(role + ".json" for role in ROLES)

    def read(reference, maximum=65536):
        require(
            isinstance(reference, str)
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", reference)
            and reference not in used_files,
            "Site enrollment requires distinct files directly in the private input directory",
        )
        used_files.add(reference)
        return read_site_file(directory / reference, maximum)

    def read_json(reference, maximum=65536):
        value = json.loads(read(reference, maximum), object_pairs_hook=_pairs)
        require(
            isinstance(value, dict) and not PLACEHOLDER.search(json.dumps(value)),
            "Invalid or unresolved enrollment document",
        )
        return value

    result = {}
    for scope in ("source", "catalog"):
        if scope not in raw:
            continue
        section = raw[scope]
        fields = {"connections", "policy", "credential", "approval"}
        object_keys(section, fields, scope + " enrollment")
        approval_reference(section["approval"])
        metadata = read_json(section["connections"])
        policy = read_json(section["policy"])
        credential = read(section["credential"], 4096).rstrip(b"\r\n")
        require(
            bool(credential)
            and all(33 <= byte <= 126 for byte in credential)
            and not PLACEHOLDER.search(credential.decode("ascii")),
            "Invalid Databricks credential file",
        )
        try:
            connections = parse_connections(metadata)
            require(len(connections) == 1, "Enroll exactly one connection per role scope")
            alias, connection = next(iter(connections.items()))
            token = "DATABRICKS_TOKEN" if scope == "source" else "ML_DISCOVERY_DATABRICKS_TOKEN"
            require(
                connection.access_token_env == token
                or str(connection.client_secret_file)
                == f"/run/private/config/{scope}/oauth-secret",
                "Databricks credential reference must use its dedicated role projection",
            )
            files = {
                "connections.json": json.dumps(
                    metadata, ensure_ascii=False, separators=(",", ":")
                ).encode(),
                "policy.json": json.dumps(
                    policy, ensure_ascii=False, separators=(",", ":")
                ).encode(),
            }
            if scope == "source":
                DatabricksSourceApproval(
                    connections, {}, lambda policy=policy: policy, require_runtime_contract=True
                ).connections(Actor("site-check", "site-check", frozenset()))
                require(
                    all(g["template"]["connection_ref"] == alias for g in policy["grants"]),
                    "Source policy references a connection outside its enrollment",
                )
            else:
                DatabricksDiscoveryPolicy(connections, lambda policy=policy: policy).connections(
                    Actor("site-check", "site-check", frozenset())
                )
                require(
                    all(
                        g["connection_ref"] == alias and len(g["table_scope"]) == 3
                        for g in policy["grants"]
                    ),
                    "Catalog grants require exact tables on the enrolled discovery connection",
                )
        except MLError:
            raise PreflightError("Invalid governed Databricks configuration") from None
        require(
            all(len(value) <= 65536 for value in files.values()),
            "Canonical projected configuration exceeds its file budget",
        )
        result[scope] = {
            "approval": section["approval"],
            "connection": connection,
            "alias": alias,
            "files": files,
            "credential": credential,
        }
    if "source" in result and "catalog" in result:
        source, catalog = result["source"], result["catalog"]
        require(
            source["alias"] != catalog["alias"]
            and source["credential"] != catalog["credential"]
            and (
                source["connection"].client_id is None
                or source["connection"].client_id != catalog["connection"].client_id
            ),
            "Extraction and discovery require distinct approved connections and credentials",
        )
    native = {}
    for capability in CAPABILITIES:
        if capability not in raw:
            continue
        section = object_keys(raw[capability], {"configuration", "policy", "approval"}, capability)
        native[capability] = (
            read_json(section["configuration"], 1024 * 1024),
            read_json(section["policy"], 1024 * 1024),
        )

    def read_credential(_capability, path, maximum):
        require(
            path.parent == directory,
            "Provider credentials must be directly in the site input directory",
        )
        return read_site_file(path, maximum)

    try:
        providers = prepare_providers(native, read_credential)
    except SetupError:
        raise PreflightError("Invalid approved native provider configuration") from None
    for capability, provider in providers.items():
        approval = raw[capability]["approval"]
        approval_reference(approval)
        result[capability] = {
            "approval": approval,
            "provider": provider,
        }

    if "ebm" in raw:
        section = object_keys(raw["ebm"], {"policy", "approval"}, "EBM enrollment")
        approval_reference(section["approval"])
        policy = EBMQualityPolicy.from_dict(read_json(section["policy"], 8192)).to_dict()
        require(policy["policy_version"] != "ebm-unqualified-v1", "Reserved EBM quality policy")
        result["ebm"] = {"approval": section["approval"], "policy": policy}
    if "frontend" in raw:
        web = object_keys(
            raw["frontend"],
            {"origin", "ingress", "resources", "approval", "exporter_image"},
            "frontend enrollment",
        )
        approval_reference(web["approval"])
        origin = web["origin"]
        require(
            isinstance(origin, str)
            and len(origin) <= 261
            and re.fullmatch(
                rf"https://{DNS_LABEL}(?:\.{DNS_LABEL})*\.[a-z][a-z0-9-]{{0,62}}", origin
            ),
            "Use the approved HTTPS Web origin without a path or credentials",
        )
        require(immutable_image(web["exporter_image"]), "Pin the approved contract exporter image")
        validate_budget(web["resources"])
        require(
            amount(web["resources"]["limits"]["ephemeral-storage"], "ephemeral-storage")
            >= 64 * 2**20,
            "Frontend scratch requires a limit of at least 64Mi",
        )
        approved_peers(web["ingress"])
        result["frontend"] = web
    return result


def immutable_image(value):
    match = re.fullmatch(IMAGE, value) if isinstance(value, str) else None
    return bool(match and match[2] != "sha256:" + "0" * 64 and urlsplit("//" + match[1]).port != 0)


def project_enrollment(stages, enrollment, namespace):
    workloads = {
        doc["metadata"]["name"]: doc["spec"]["template"]["spec"] for doc in stages["workloads"]
    }

    def environment(role, values):
        workloads["ml-" + role]["containers"][0]["env"].extend(
            {"name": key, "value": value} for key, value in values.items()
        )

    def mount_projection(scope, role, values):
        require(
            sum(len(value) for value in values.values()) <= 1024 * 1024,
            "Provider projection exceeds the Kubernetes Secret size limit",
        )
        data = {key: base64.b64encode(value).decode() for key, value in values.items()}
        digest = sha256(json.dumps(data, sort_keys=True).encode())[7:31]
        name = f"ml-site-{scope}-{role}-{digest}"
        stages["common"].append(
            {
                "apiVersion": "v1",
                "kind": "Secret",
                "metadata": {"name": name, "namespace": namespace},
                "immutable": True,
                "type": "Opaque",
                "data": data,
            }
        )
        pod = workloads["ml-" + role]
        mount = "site-" + scope
        pod["volumes"].append(
            {
                "name": mount,
                "secret": {
                    "secretName": name,
                    "defaultMode": 0o440,
                    "items": [{"key": key, "path": key} for key in data if key != "access-token"],
                },
            }
        )
        pod["initContainers"][0]["volumeMounts"].append(
            {"name": mount, "mountPath": "/projected/" + mount, "readOnly": True}
        )
        return name

    def project(scope, role, extract):
        selected = enrollment[scope]
        values = dict(selected["files"])
        token = selected["connection"].access_token_env if extract else None
        if extract:
            values["access-token" if token else "oauth-secret"] = selected["credential"]
        name = mount_projection(scope, role, values)
        if token:
            workloads["ml-" + role]["containers"][0]["env"].append(
                {
                    "name": token,
                    "valueFrom": {"secretKeyRef": {"name": name, "key": "access-token"}},
                }
            )
        root = "/run/private/config/" + scope + "/"
        if scope == "source":
            env = {
                "ML_DATABRICKS_ENABLED": "true",
                "ML_DATABRICKS_REQUIRE_RUNTIME_CONTRACT": "true",
                "ML_DATABRICKS_CONNECTIONS_FILE": root + "connections.json",
                "ML_DATABRICKS_POLICY_FILE": root + "policy.json",
            }
        else:
            env = {
                "ML_CATALOG_ENABLED": "true",
                "ML_CATALOG_CONNECTIONS_FILE": root + "connections.json",
                "ML_CATALOG_POLICY_FILE": root + "policy.json",
            }
        environment(role, env)

    if "source" in enrollment:
        project("source", "management", False)
        project("source", "ingestion-worker", True)
    if "catalog" in enrollment:
        project("catalog", "management", True)
    for capability in CAPABILITIES:
        if capability not in enrollment:
            continue
        provider = enrollment[capability]["provider"]
        metadata = {
            configuration_name(capability): json.dumps(provider.metadata).encode(),
            "policy.json": json.dumps(provider.policy).encode(),
        }
        credentials = {"secret-" + key: value for key, value in provider.secrets.items()}
        discovery = capability.endswith("-discovery")
        mount_projection(
            capability, "management", {**metadata, **(credentials if discovery else {})}
        )
        environment("management", provider_environment(capability))
        if not discovery:
            mount_projection(capability, "ingestion-worker", {**metadata, **credentials})
            environment("ingestion-worker", provider_environment(capability))
    # Reserve room for the existing role files and each admitted native Secret.
    for role in ("management", "ingestion-worker"):
        pod = workloads["ml-" + role]
        native_count = sum(
            volume["name"].removeprefix("site-") in CAPABILITIES for volume in pod["volumes"]
        )
        if native_count:
            private = next(
                volume for volume in pod["volumes"] if volume["name"] == role + "-private"
            )
            private["emptyDir"]["sizeLimit"] = f"{2 + native_count}Mi"
    if "ebm" in enrollment:
        environment(
            "management",
            {
                "ML_EBM_QUALITY_POLICY_JSON": json.dumps(
                    enrollment["ebm"]["policy"], sort_keys=True, separators=(",", ":")
                )
            },
        )
    if "frontend" in enrollment:
        environment("gateway", {"ML_GATEWAY_IDENTITY_PREFIX": "/mgmt/api/v1/identity"})
        for role, prefix in (("management", "/mgmt"), ("gateway", "/gateway")):
            workloads["ml-" + role]["containers"][0]["args"].extend(
                ["--root-path", prefix, "--no-proxy-headers"]
            )


def frontend_release(directory, contracts, site, backend_digest):
    approval = json.loads(
        read_site_file(directory / "frontend-release.json", 8192), object_pairs_hook=_pairs
    )
    object_keys(
        approval,
        {"approval", "backend_plan_digest", "contract_manifest_digest", "image", "exporter_image"},
        "frontend release approval",
    )
    approval_reference(approval["approval"])
    require(
        immutable_image(approval["image"])
        and approval["image"] != site["image"]
        and approval["image"] != approval["exporter_image"],
        "Pin the approved, distinct frontend registry manifest digest",
    )
    require(
        approval["backend_plan_digest"] == backend_digest
        and approval["exporter_image"] == site["enrollment"]["frontend"]["exporter_image"],
        "Frontend approval does not match the backend plan and enrolled exporter",
    )
    contracts = checked_directory(contracts, existing=True)
    require(
        {file.name for file in contracts.iterdir()} == set(BUNDLE_FILES),
        "Use the exact approved runtime contract bundle",
    )
    captured = {name: read_site_file(contracts / name, DEFAULT_MAX_BYTES) for name in BUNDLE_FILES}
    require(
        approval["contract_manifest_digest"] == sha256(captured["manifest.json"]),
        "Contract manifest does not match the approved frontend build",
    )
    # Verify a private snapshot so the bundle cannot change between hashing and validation.
    with TemporaryDirectory(dir=directory) as temporary:
        for name, data in captured.items():
            private_write(Path(temporary) / name, data.decode("utf-8"))
        try:
            manifest = verify_bundle(Path(temporary), require_verified_provenance=True)
        except ExportError:
            raise PreflightError(
                "The approved runtime contract bundle failed verification"
            ) from None
    require(
        manifest["deployment_profile"] == "k8s-production"
        and manifest["source_revision"] == site["revision"]
        and manifest["provenance_evidence_type"] == "release-image-inspect"
        and all(
            entry["image_identity"] == site["image"]
            and entry["image_identity_type"] == "registry_image_digest"
            for entry in manifest["contracts"].values()
        ),
        "Contract bundle provenance does not match the enrolled backend release",
    )
    require(
        manifest["kubernetes"]["backend_plan_digest"] == backend_digest
        and manifest["kubernetes"]["exporter_image"] == approval["exporter_image"],
        "Contract export observation does not match the approved backend plan and exporter",
    )
    for role, prefix in (("management", "/mgmt"), ("prediction", "/gateway")):
        doc = json.loads(captured[manifest["contracts"][role]["file"]], object_pairs_hook=_pairs)
        require(doc.get("servers") == [{"url": prefix}], "Runtime contract prefix differs")
    return {
        **approval,
        "origin": site["enrollment"]["frontend"]["origin"],
        "source_revision": site["revision"],
        "backend_image": site["image"],
        "contract_observation_digest": manifest["kubernetes"]["observation_digest"],
        "contract_digests": {
            role: "sha256:" + entry["sha256"] for role, entry in manifest["contracts"].items()
        },
    }


def add_frontend(stages, namespace, web, release):
    name = "ml-frontend"
    labels = {APP_NAME: name}
    metadata = {"name": name, "namespace": namespace, "labels": labels}
    port = 8080
    stages["common"].extend(
        [
            {
                "apiVersion": "v1",
                "kind": "ServiceAccount",
                "metadata": metadata,
                "automountServiceAccountToken": False,
            },
            {
                "apiVersion": "v1",
                "kind": "Service",
                "metadata": metadata,
                "spec": {
                    "type": "ClusterIP",
                    "selector": labels,
                    "ports": [{"name": "http", "port": port, "targetPort": port}],
                },
            },
        ]
    )
    probe = {"httpGet": {"path": "/", "port": port}, "periodSeconds": 10, "timeoutSeconds": 3}
    stages["workloads"].append(
        {
            "apiVersion": "apps/v1",
            "kind": "Deployment",
            "metadata": metadata,
            "spec": {
                "replicas": 1,
                "selector": {"matchLabels": labels},
                "template": {
                    "metadata": {
                        "labels": labels,
                        "annotations": {
                            "ml-system/backend-plan": release["backend_plan_digest"],
                            "ml-system/openapi-bundle": release["contract_manifest_digest"],
                        },
                    },
                    "spec": {
                        "serviceAccountName": name,
                        "automountServiceAccountToken": False,
                        "securityContext": {
                            "runAsNonRoot": True,
                            "runAsUser": 101,
                            "runAsGroup": 101,
                            "fsGroup": 101,
                            "seccompProfile": {"type": "RuntimeDefault"},
                        },
                        "containers": [
                            {
                                "name": "frontend",
                                "image": release["image"],
                                "imagePullPolicy": "IfNotPresent",
                                "securityContext": {
                                    "allowPrivilegeEscalation": False,
                                    "readOnlyRootFilesystem": True,
                                    "capabilities": {"drop": ["ALL"]},
                                },
                                "env": [
                                    {
                                        "name": "ML_MANAGEMENT_UPSTREAM",
                                        "value": "ml-management:8000",
                                    },
                                    {"name": "ML_PREDICTION_UPSTREAM", "value": "ml-gateway:8001"},
                                ],
                                "ports": [{"name": "http", "containerPort": port}],
                                "livenessProbe": {**probe, "initialDelaySeconds": 5},
                                "readinessProbe": probe,
                                "resources": web["resources"],
                                "volumeMounts": [{"name": "tmp", "mountPath": "/tmp"}],
                            }
                        ],
                        "volumes": [{"name": "tmp", "emptyDir": {"sizeLimit": "64Mi"}}],
                    },
                },
            },
        }
    )


def prepare(
    directory: Path,
    output: Path,
    *,
    context: str | None = None,
    backend_plan: Path | None = None,
    contracts: Path | None = None,
):
    directory = checked_directory(directory, existing=True)
    output = checked_directory(output, existing=False)
    require(not output.exists(), "Use a new private output directory")
    site = json.loads(read_site_file(directory / "site.json", 65536), object_pairs_hook=_pairs)
    object_keys(
        site,
        {
            "namespace",
            "context",
            "image",
            "revision",
            "tracking_uri",
            "storage",
            "resources",
            "egress",
            "network",
            "admission",
            "migration_execution",
        }
        | (site.keys() & {"ha", "enrollment"} if isinstance(site, dict) else set()),
        "site configuration",
    )
    require(not PLACEHOLDER.search(json.dumps(site)), "Unresolved production setting")
    enrollment = site_enrollment(directory, site.get("enrollment", {}))
    require(
        (backend_plan is None) == (contracts is None)
        and (backend_plan is None or "frontend" in enrollment),
        "Frontend preparation requires an enrolled Web site, backend plan and contracts",
    )
    validate_target(site)
    validate_storage(site["storage"])
    resource_review(site["resources"])
    image, revision = site["image"], site["revision"]
    match = re.fullmatch(IMAGE, image) if isinstance(image, str) else None
    require(
        match is not None
        and match[2] != "sha256:" + "0" * 64
        and urlsplit("//" + match[1]).port != 0,
        "Use a registry repository and immutable release manifest digest",
    )
    require(
        isinstance(revision, str)
        and re.fullmatch(r"[a-f0-9]{40}", revision)
        and revision != "0" * 40,
        "Use the full release source revision",
    )
    source = subprocess.run(
        ["git", "cat-file", "-e", revision + "^{commit}"],
        cwd=ROOT,
        capture_output=True,
        timeout=10,
        check=False,
    )
    require(source.returncode == 0, "Release source commit is unavailable in the reviewed checkout")
    require(isinstance(site["tracking_uri"], str), "Supply the approved MLflow HTTPS endpoint")
    certificate = read_site_file(directory / "mlflow-ca.crt", 65536)
    require(
        re.fullmatch(
            rb"(?:\s*-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\r\n]+"
            rb"-----END CERTIFICATE-----)+\s*",
            certificate,
        )
        is not None,
        "The MLflow CA input must contain certificates only",
    )
    try:
        ssl.create_default_context(cadata=certificate.decode("ascii"))
    except (UnicodeError, ssl.SSLError):
        raise PreflightError("The approved MLflow CA must be a PEM certificate bundle") from None
    rendered = list(yaml.safe_load_all(kubectl("kustomize", str(PROFILE))))
    namespace = site["namespace"]
    require(
        len({(doc["kind"], doc["metadata"]["name"]) for doc in rendered}) == len(rendered),
        "Duplicate identity in Production template",
    )
    operations = {doc["metadata"]["name"] for doc in rendered if doc["kind"] == "Deployment"}
    require(
        operations == WORKLOADS
        and {doc["metadata"]["name"] for doc in rendered if doc["kind"] == "Job"} == {"ml-migrate"}
        and {doc["kind"] for doc in rendered}
        <= {
            "Namespace",
            "ServiceAccount",
            "Deployment",
            "Job",
            "ConfigMap",
            "NetworkPolicy",
            "Service",
            "Role",
            "RoleBinding",
        },
        "Unexpected resource in Production template",
    )
    admission = object_keys(site["admission"], {"images"}, "Serving admission")
    approved_images = admission["images"]
    require(
        isinstance(approved_images, list)
        and 1 <= len(approved_images) <= 16
        and all(
            isinstance(item, str)
            and item.startswith(match[1] + "@")
            and re.fullmatch(IMAGE, item)
            and not item.endswith("sha256:" + "0" * 64)
            for item in approved_images
        )
        and image in approved_images
        and len(approved_images) == len(set(approved_images)),
        "Enroll the current and explicitly approved retained immutable Serving images",
    )
    config = next(
        doc["data"]
        for doc in rendered
        if doc["kind"] == "ConfigMap" and doc["metadata"]["name"] == "ml-runtime"
    )
    require(
        config.get("ML_MODEL_ENVIRONMENT") == "prod"
        and config.get("ML_SERVING_BACKEND") == "kubernetes"
        and config.get("ML_TRAINING_BACKEND") == "pod"
        and config.get("ML_RUNTIME_HOME_ROOT") == "/tmp"
        and config.get("ML_DATABRICKS_ENABLED") == "false"
        and json.loads(config.get("ML_INGESTION_FILE_ROOTS_JSON", "{}")) == {}
        and "ML_EBM_QUALITY_POLICY_JSON" not in config,
        "Production template must select the native release profile",
    )
    config.update(
        ML_CODE_REVISION=revision,
        ML_IMAGE_DIGEST=match[2],
        ML_SERVING_IMAGE_REPOSITORY=match[1],
        ML_SERVING_NAMESPACE=namespace,
        ML_TRAINING_NAMESPACE=namespace,
        ML_TRACKING_URI=site["tracking_uri"],
        MLFLOW_TRACKING_URI=site["tracking_uri"],
    )
    private = {role: role_environment(config, directory, role) for role in ROLES}
    ports = validate_principals(private)
    ports.update(dependency_ports(private, site["tracking_uri"]))
    require(
        not any(doc["kind"] == "NetworkPolicy" for doc in rendered),
        "Production template cannot inherit shared network allow rules",
    )
    egress = network_policies(
        site["egress"], site["network"], namespace, ports, enrollment=enrollment
    )
    stages = {"common": egress, "migration": [], "workloads": []}
    for doc in rendered:
        kind, meta = doc["kind"], doc["metadata"]
        if kind == "Namespace":
            # Namespace and retained storage are enrolled by the site.
            continue
        meta["namespace"] = namespace
        if kind == "RoleBinding":
            for subject in doc["subjects"]:
                if subject["kind"] == "ServiceAccount":
                    subject["namespace"] = namespace
        if kind in {"Job", "Deployment"}:
            pod = doc["spec"]["template"]["spec"]
            for container in pod.get("initContainers", []) + pod["containers"]:
                container["image"] = image
                role = container["name"]
                container["resources"] = site["resources"][
                    "init" if role.startswith("prepare-") else role
                ]
            stages["migration" if kind == "Job" else "workloads"].append(doc)
        else:
            stages["common"].append(doc)
    # The pinned init program is executable Python, which can contain the same
    # operators and words as the placeholder syntax used for deployment values.
    program = (ROOT / "deploy/k8s/base/files/prepare_runtime.py").read_text()
    for documents in stages.values():
        for doc in documents:
            data = doc.get("data", {})
            if doc["kind"] == "ConfigMap" and data.get("prepare_runtime.py") == program:
                checked = {**doc, "data": {**data, "prepare_runtime.py": ""}}
            else:
                checked = doc
            require(
                not PLACEHOLDER.search(yaml.safe_dump(checked)),
                "Unresolved rendered production settings",
            )
    stages["common"].extend(
        role_secret(role, values, namespace) for role, values in private.items()
    )
    stages["common"].append(
        {
            "apiVersion": "v1",
            "kind": "ConfigMap",
            "metadata": {"name": "mlflow-ca", "namespace": namespace},
            "data": {"ca.crt": certificate.decode("ascii")},
        }
    )
    project_enrollment(stages, enrollment, namespace)
    ha = site.get("ha", {})
    configure_availability(stages, ha)
    check_runtime_separation(stages, namespace, ha, web="frontend" in enrollment)
    check_workload_references(stages)
    identities = [
        (doc["kind"], doc["metadata"]["name"]) for stage in stages.values() for doc in stage
    ]
    require(len(set(identities)) == len(identities), "Duplicate resource in production plan")
    migration = release_migration(
        stages["migration"][0], revision, image, site["migration_execution"]
    )
    live = live_preflight(site, context) if context is not None else "NOT_RUN"
    result = {
        "offline": "PASSED",
        "live_storage": live,
        "production_accepted": False,
        "namespace": namespace,
        "context": site["context"],
        "admission_enforcement": "NOT_RUN",
        "migration": migration,
    }
    if enrollment:
        result["enrollment"] = {
            scope: {"approval": config["approval"]} for scope, config in enrollment.items()
        }
        if "ebm" in enrollment:
            policy = enrollment["ebm"]["policy"]
            result["enrollment"]["ebm"].update(
                policy_version=policy["policy_version"],
                policy_digest=sha256(
                    json.dumps(policy, sort_keys=True, separators=(",", ":")).encode()
                ),
            )
        if "frontend" in enrollment:
            web = enrollment["frontend"]
            result["enrollment"]["frontend"].update(
                origin=web["origin"],
                exporter_image=web["exporter_image"],
                resources=web["resources"],
            )
    admission_yaml = yaml.safe_dump_all(
        list(serving_admission(namespace, approved_images)), sort_keys=False
    )

    def serialize():
        return {
            **{
                name + ".yaml": yaml.safe_dump_all(docs, sort_keys=False)
                for name, docs in stages.items()
            },
            "admission.yaml": admission_yaml,
            "preflight.json": json.dumps(result, indent=2) + "\n",
        }

    if backend_plan is not None and contracts is not None:
        files = plan_files(backend_plan)
        prior = json.loads(files["preflight.json"], object_pairs_hook=_pairs)
        require(
            prior.get("live_storage") in {"NOT_RUN", "BOUND_CSI_CONTRACT_MATCHED"},
            "Backend plan storage evidence is invalid",
        )
        result["live_storage"] = prior["live_storage"]
        require(
            {name: content.encode() for name, content in serialize().items()} == files,
            "Frontend release must derive from the exact approved backend plan",
        )
        result["live_storage"] = live
        result["frontend"] = frontend_release(directory, contracts, site, plan_digest(files))
        add_frontend(stages, namespace, enrollment["frontend"], result["frontend"])
        check_workload_references(
            {"common": stages["common"], "migration": [], "workloads": stages["workloads"][-1:]}
        )
    output.mkdir(mode=0o700, exist_ok=False)
    for name, content in serialize().items():
        private_write(output / name, content)
    return result


def verify_migration(output, context, job_uid, observed_schema):
    """Read the recorded Job and its Pod; compare an independently observed SQL head."""
    output = checked_directory(output, existing=True)
    plan = json.loads(read_site_file(output / "preflight.json", 8192))
    manifest = yaml.safe_load(read_site_file(output / "migration.yaml", 32768))
    return verify_prepared_migration(plan, manifest, context, job_uid, observed_schema)


def verify_prepared_migration(plan, manifest, context, job_uid, observed_schema):
    """Verify migration against an already loaded release plan."""
    require(context == plan["context"], "Explicit context does not match the approved target")
    require(
        isinstance(job_uid, str)
        and re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", job_uid),
        "Supply the recorded UID from the newly created migration Job",
    )
    namespace, expected = plan["namespace"], plan["migration"]
    require(
        observed_schema == expected["expected_schema"],
        "Observed SQL schema differs from the release head",
    )

    def get(*args):
        return json.loads(
            kubectl("--context", context, "-n", namespace, "get", *args, "-o", "json")
        )

    job = get("job", expected["job"])
    annotations = {
        "ml-system/release": expected["source_revision"],
        "ml-system/schema": expected["expected_schema"],
    }
    status = job.get("status", {})
    conditions = {item["type"] for item in status.get("conditions", []) if item["status"] == "True"}
    require(
        job["metadata"]["name"] == expected["job"]
        and job["metadata"]["namespace"] == namespace
        and job["metadata"]["uid"] == job_uid
        and not job["metadata"].get("deletionTimestamp")
        and all(job["metadata"].get("annotations", {}).get(k) == v for k, v in annotations.items())
        and "Complete" in conditions
        and "Failed" not in conditions
        and status.get("succeeded") == 1
        and not status.get("failed"),
        "Expected migration execution has no exact successful Job evidence",
    )
    pods = get("pods", "-l", f"batch.kubernetes.io/controller-uid={job_uid}")["items"]
    require(len(pods) == 1, "Expected migration execution must have exactly one recorded Pod")
    pod = pods[0]
    parents = [p for p in pod["metadata"].get("ownerReferences", []) if p.get("controller")]
    digest = expected["image"].rsplit("@", 1)[1]
    template = manifest["spec"]["template"]["spec"]

    def matches_container(spec_key, status_key):
        declared = template[spec_key]
        actual = pod["spec"][spec_key]
        history = pod["status"].get(status_key, [])
        return (
            len(declared) == len(actual) == len(history) == 1
            and history[0]["name"] == actual[0]["name"]
            and declared[0]["image"] == expected["image"]
            and all(
                actual[0].get(key, []) == declared[0].get(key, [])
                for key in ("name", "image", "command", "args")
            )
            and history[0].get("imageID", "").rsplit("@", 1)[-1] == digest
            and history[0].get("state", {}).get("terminated", {}).get("exitCode") == 0
        )

    require(
        manifest["metadata"]["name"] == expected["job"]
        and pod["metadata"]["namespace"] == namespace
        and len(parents) == 1
        and (parents[0]["kind"], parents[0]["name"], parents[0]["uid"])
        == ("Job", expected["job"], job_uid)
        and all(pod["metadata"].get("annotations", {}).get(k) == v for k, v in annotations.items())
        and pod["status"]["phase"] == "Succeeded"
        and matches_container("initContainers", "initContainerStatuses")
        and matches_container("containers", "containerStatuses"),
        "Expected migration execution has no exact successful Pod and image evidence",
    )
    return {
        **expected,
        "job_uid": job_uid,
        "pod_uid": pod["metadata"]["uid"],
        "schema": observed_schema,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--backend-plan", type=Path)
    parser.add_argument("--contracts", type=Path)
    parser.add_argument("--verify-migration", action="store_true")
    parser.add_argument("--job-uid", help="UID captured when the new migration Job was created")
    parser.add_argument(
        "--observed-schema", help="Head observed by the approved read-only SQL check"
    )
    parser.add_argument(
        "--live-context", help="Perform read-only checks in exactly the approved context"
    )
    args = parser.parse_args()
    try:
        if args.verify_migration:
            require(
                bool(args.live_context and args.job_uid and args.observed_schema)
                and args.output is None
                and args.backend_plan is None
                and args.contracts is None,
                "Migration verification needs an explicit context, "
                "recorded Job UID and observed SQL head",
            )
            result = verify_migration(
                args.input, args.live_context, args.job_uid, args.observed_schema
            )
        else:
            require(
                args.output is not None and args.job_uid is None and args.observed_schema is None,
                "Provide a new private output directory for preparation",
            )
            result = prepare(
                args.input,
                args.output,
                context=args.live_context,
                backend_plan=args.backend_plan,
                contracts=args.contracts,
            )
    except PreflightError as error:
        parser.exit(2, f"Production preflight rejected: {error}\n")
    except (
        OSError,
        KeyError,
        ValueError,
        TypeError,
        RecursionError,
        subprocess.SubprocessError,
        yaml.YAMLError,
    ):
        parser.exit(2, "Production preflight rejected malformed or inaccessible inputs\n")
    print(
        json.dumps(
            {
                key: value
                for key, value in result.items()
                if key not in {"context", "enrollment", "frontend"}
            }
        )
    )


if __name__ == "__main__":
    main()
