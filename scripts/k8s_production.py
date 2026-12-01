"""Prepare a private Production foundation plan. Cluster checks are read-only."""

from __future__ import annotations

import argparse
import base64
import ipaddress
import json
import os
import re
import ssl
import stat
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

import yaml
from aio_pika.connection import make_url as make_amqp_url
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
from bootstrap.ml_config import MLSettings
from scripts.k8s_foundation import NAMESPACES, ROOT, private_write

PROFILE = ROOT / "deploy/k8s/overlays/production"
PRIVATE_ROOT = ROOT / "var"
ROLES = tuple(role for role in REQUIRED if role != "operator")
WORKLOADS = {"ml-" + role for role in ROLES if role not in {"serving", "migrate"}}
SCOPE = {"sql", "rabbitmq", "redis", "mongo", "mlflow", "kubernetes_api"}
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


def resource_review(resources):
    object_keys(resources, set(ROLES) | {"init"}, "resource budget")
    for budget in resources.values():
        object_keys(budget, {"requests", "limits"}, "resource budget")
        for values in budget.values():
            object_keys(values, {"cpu", "memory", "ephemeral-storage"}, "resource quantities")
        for key, request in budget["requests"].items():
            require(
                amount(request, key) <= amount(budget["limits"][key], key),
                "A resource request exceeds its limit",
            )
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
    ports["mongo"] = set()
    for config in private.values():
        if "APP_MONGO_URI" not in config:
            continue
        uri = urlsplit(config["APP_MONGO_URI"])
        if uri.scheme == "mongodb":  # SRV targets and their ports are approved by the site.
            for seed in uri.netloc.rsplit("@", 1)[-1].split(","):
                endpoint = urlsplit("mongodb://" + seed)
                require(bool(endpoint.hostname) and endpoint.port != 0, "Invalid MongoDB seed")
                ports["mongo"].add(endpoint.port or 27017)
    return ports


def network_policies(egress, namespace, ports):
    object_keys(egress, SCOPE, "network egress")
    rules = {}
    for name, value in egress.items():
        object_keys(value, {"cidrs", "ports"}, "network egress")
        cidrs, selected_ports = value["cidrs"], value["ports"]
        require(
            isinstance(cidrs, list)
            and 0 < len(cidrs) <= 32
            and all(isinstance(cidr, str) for cidr in cidrs)
            and isinstance(selected_ports, list)
            and 0 < len(selected_ports) <= 16
            and all(type(port) is int and 1 <= port <= 65535 for port in selected_ports),
            "Network egress needs bounded destination CIDRs and TCP ports",
        )
        networks = [ipaddress.ip_network(cidr) for cidr in cidrs]
        require(all(net.prefixlen > 0 for net in networks), "Unrestricted egress is forbidden")
        require(
            ports.get(name, set()) <= set(selected_ports), "Egress omits a configured endpoint port"
        )
        rules[name] = {
            "to": [{"ipBlock": {"cidr": str(net)}} for net in networks],
            "ports": [{"protocol": "TCP", "port": port} for port in sorted(set(selected_ports))],
        }
    return [
        {
            "apiVersion": "networking.k8s.io/v1",
            "kind": "NetworkPolicy",
            "metadata": {"name": name, "namespace": namespace},
            "spec": {"podSelector": selector, "policyTypes": ["Egress"], "egress": access},
        }
        for name, selector, access in (
            (
                "production-dependency-egress",
                {"matchLabels": {"app.kubernetes.io/part-of": "ml-system"}},
                [rules[key] for key in sorted(SCOPE - {"kubernetes_api"})],
            ),
            (
                "production-kubernetes-api",
                {
                    "matchExpressions": [
                        {
                            "key": "app.kubernetes.io/name",
                            "operator": "In",
                            "values": ["ml-control", "ml-supervisor"],
                        }
                    ]
                },
                [rules["kubernetes_api"]],
            ),
        )
    ]


def live_preflight(site, context):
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
        and not claim["metadata"].get("deletionTimestamp"),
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
        for container in pod["initContainers"] + pod["containers"]:
            require(
                all(mount["name"] in volumes for mount in container["volumeMounts"]),
                "A workload mount references an unknown volume",
            )


def check_runtime_separation(stages, namespace):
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
            spec["replicas"] == 1
            and spec["strategy"]["type"] == "Recreate"
            and spec["selector"] == {"matchLabels": {"app.kubernetes.io/name": name}}
            and labels.get("app.kubernetes.io/name") == name
            and labels.get("app.kubernetes.io/part-of") == "ml-system"
            and [item["name"] for item in pod["initContainers"]] == ["prepare-" + role]
            and [item["name"] for item in pod["containers"]] == [role],
            f"Production {role.capitalize()} must have an independent singleton Pod template",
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
            + ([{"name": "ML_WAIT_FOR_SCHEMA", "value": "true"}] if is_init else []),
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


def prepare(directory: Path, output: Path, *, context: str | None = None):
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
            "mongo_database",
            "storage",
            "resources",
            "egress",
        },
        "site configuration",
    )
    require(not PLACEHOLDER.search(json.dumps(site)), "Unresolved production setting")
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
    require(
        isinstance(site["mongo_database"], str)
        and re.fullmatch(r"[a-zA-Z0-9_-]{1,63}", site["mongo_database"]),
        "Supply the approved MongoDB Identity database",
    )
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
        APP_MONGO_DATABASE=site["mongo_database"],
    )
    private = {role: role_environment(config, directory, role) for role in ROLES}
    ports = validate_principals(private)
    ports.update(dependency_ports(private, site["tracking_uri"]))
    egress = network_policies(site["egress"], namespace, ports)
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
            for container in pod["initContainers"] + pod["containers"]:
                container["image"] = image
                role = container["name"]
                container["resources"] = site["resources"][
                    "init" if role.startswith("prepare-") else role
                ]
            stages["migration" if kind == "Job" else "workloads"].append(doc)
        else:
            stages["common"].append(doc)
    require(
        not PLACEHOLDER.search(yaml.safe_dump(stages)), "Unresolved rendered production settings"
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
    check_workload_references(stages)
    check_runtime_separation(stages, namespace)
    live = live_preflight(site, context) if context is not None else "NOT_RUN"
    output.mkdir(mode=0o700, exist_ok=False)
    for name, docs in stages.items():
        private_write(output / (name + ".yaml"), yaml.safe_dump_all(docs, sort_keys=False))
    result = {"offline": "PASSED", "live_storage": live, "production_accepted": False}
    private_write(output / "preflight.json", json.dumps(result, indent=2) + "\n")
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--live-context", help="Perform read-only checks in exactly the approved context"
    )
    args = parser.parse_args()
    try:
        result = prepare(args.input, args.output, context=args.live_context)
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
    print(json.dumps(result))


if __name__ == "__main__":
    main()
