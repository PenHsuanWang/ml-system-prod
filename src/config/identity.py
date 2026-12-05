"""Validation for a scoped ML Identity database connection."""

import re
from urllib.parse import parse_qs, urlsplit


def identity_database_url(value: str, *, setting: str = "APP_IDENTITY_DATABASE_URL") -> str:
    try:
        uri = urlsplit(value)
        if (
            uri.scheme == "postgresql+psycopg"
            and uri.hostname
            and re.fullmatch(r"[a-zA-Z0-9._:-]+", uri.hostname)
            and not any(c.isspace() or c == "\x00" for c in value)
            and uri.username
            and uri.port != 0
            and uri.path not in ("", "/")
            and not uri.fragment
            and not {
                "user",
                "password",
                "dbname",
                "database",
                "service",
                "servicefile",
                "host",
                "hostaddr",
                "port",
                "dsn",
                "conninfo",
            }
            & parse_qs(uri.query, keep_blank_values=True).keys()
        ):
            return value
    except ValueError:
        pass
    raise ValueError(f"{setting} requires an explicit scoped PostgreSQL connection") from None
