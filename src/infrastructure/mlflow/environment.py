"""Explicit external network and identity settings for MLflow clients."""

from collections.abc import Mapping
from urllib.parse import urlsplit

PROXY_KEYS = (
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
)
NETWORK_KEYS = (
    *PROXY_KEYS,
    "REQUESTS_CA_BUNDLE",
    "SSL_CERT_FILE",
    "MLFLOW_TRACKING_SERVER_CERT_PATH",
    "MLFLOW_HTTP_REQUEST_TIMEOUT",
)
AUTH_KEYS = ("MLFLOW_TRACKING_USERNAME", "MLFLOW_TRACKING_PASSWORD", "MLFLOW_TRACKING_TOKEN")
PROCESS_KEYS = ("PATH", "PYTHONPATH", "LANG", "LC_ALL", "LD_LIBRARY_PATH")
_SERVING_AUTH_KEYS = dict(
    zip(
        ("ML_SERVING_MLFLOW_USERNAME", "ML_SERVING_MLFLOW_PASSWORD", "ML_SERVING_MLFLOW_TOKEN"),
        AUTH_KEYS,
        strict=True,
    )
)


def static_authentication(source: Mapping[str, str]) -> dict[str, str]:
    auth = {key: source[key] for key in AUTH_KEYS if source.get(key)}
    username, password, token = (key in auth for key in AUTH_KEYS)
    if (
        username != password
        or (token and username)
        or any(not value.strip() for value in auth.values())
        or any(char.isspace() for char in auth.get("MLFLOW_TRACKING_TOKEN", ""))
    ):
        raise ValueError("Exactly one complete credential mechanism is required")
    return auth


def serving_authentication(parent: Mapping[str, str]) -> dict[str, str]:
    return {
        target: parent[source]
        for source, target in _SERVING_AUTH_KEYS.items()
        if parent.get(source)
    }


def http_timeout(environment: Mapping[str, str]) -> int:
    try:
        timeout = int(environment.get("MLFLOW_HTTP_REQUEST_TIMEOUT", "5"))
        if timeout > 0:
            return min(timeout, 5)
    except ValueError:
        pass
    raise ValueError("Invalid setting MLFLOW_HTTP_REQUEST_TIMEOUT") from None


def network_environment(parent: Mapping[str, str]) -> dict[str, str]:
    return {key: parent[key] for key in NETWORK_KEYS if parent.get(key)}


def validate_production_network(environment: Mapping[str, str]) -> None:
    for lower, upper in zip(PROXY_KEYS[:4], PROXY_KEYS[4:], strict=True):
        if environment.get(lower) and environment.get(upper):
            if environment[lower] != environment[upper]:
                raise ValueError(f"Conflicting proxy settings {lower} and {upper}")
        value = environment.get(lower) or environment.get(upper)
        if not value or lower == "no_proxy":
            continue
        try:
            uri = urlsplit(value)
            if (
                uri.scheme in {"http", "https"}
                and uri.hostname
                and uri.port != 0
                and uri.username is None
                and uri.password is None
                and uri.path in {"", "/"}
                and not uri.query
                and not uri.fragment
                and not any(c.isspace() for c in value)
            ):
                continue
        except ValueError:
            pass
        raise ValueError(f"Invalid proxy setting {upper}") from None
    for key in ("REQUESTS_CA_BUNDLE", "SSL_CERT_FILE"):
        if environment.get(key) and environment[key] != environment.get(
            "MLFLOW_TRACKING_SERVER_CERT_PATH"
        ):
            raise ValueError(f"Conflicting TLS setting {key}")


def tracking_endpoint(uri: str) -> str:
    parsed = urlsplit(uri)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or any(char.isspace() for char in uri)
    ):
        raise ValueError(
            "MLflow requires an explicit HTTP(S) tracking endpoint without credentials"
        )
    _ = parsed.port
    return uri.rstrip("/")


def proxied_artifact(uri: str) -> bool:
    parsed = urlsplit(uri)
    return (
        parsed.scheme == "mlflow-artifacts"
        and not parsed.netloc
        and parsed.path.startswith("/")
        and not parsed.path.startswith("//")
        and not parsed.query
        and not parsed.fragment
    )
