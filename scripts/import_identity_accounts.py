"""Validate and import one frozen, private Mongo Identity account export."""

import argparse
import re
from datetime import datetime
from pathlib import Path

from bson.json_util import JSONOptions, loads
from sqlalchemy import select

from bootstrap.init_files import SetupError, read_regular
from bootstrap.ml_identity import identity_sql
from src.application.identity.service import IdentityService
from src.domain.identity.errors import IdentityError
from src.infrastructure.persistence.identity_schema import login_attempts, sessions, users
from src.infrastructure.persistence.identity_sql import IdentitySQL


def accounts(path: Path) -> list[dict]:
    records = loads(read_regular(path, private=True), json_options=JSONOptions(tz_aware=True))
    if not isinstance(records, list):
        raise ValueError("Expected an account export array")
    account_ids = set()
    account_names = set()
    result = []
    for row in records:
        uid, tenant, name, password = (
            row[key] for key in ("_id", "tenant_id", "username", "password_hash")
        )
        permissions, enabled, created = (
            row[key] for key in ("permissions", "active", "created_at")
        )
        if (
            not all(
                isinstance(item, str) and item and "\x00" not in item
                for item in (uid, tenant, name, password)
            )
            or re.fullmatch(r"[0-9a-f]{32}", uid) is None
            or not isinstance(permissions, list)
            or not all(isinstance(item, str) for item in permissions)
            or type(enabled) is not bool
            or not isinstance(created, datetime)
            or created.utcoffset() is None
        ):
            raise ValueError("Account fields are incompatible with existing Identity")
        username = IdentityService._validate_name(tenant, name)
        grants = frozenset(permissions)
        IdentityService._validate_permissions(grants)
        if uid in account_ids or (tenant, username) in account_names:
            raise ValueError("Duplicate account identifier or normalized username")
        account_ids.add(uid)
        account_names.add((tenant, username))
        result.append(
            dict(
                user_id=uid,
                tenant_id=tenant,
                username=username,
                password_hash=password,
                permissions=sorted(grants),
                active=enabled,
                created_at=created,
            )
        )
    return result


def import_accounts(sql: IdentitySQL, rows: list[dict], *, apply: bool) -> int:
    with sql.transaction() as connection:
        connection.exec_driver_sql("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE")
        for relation in (sessions, login_attempts):
            if connection.execute(select(relation).limit(1)).first() is not None:
                raise ValueError("Destination already has live-authority evidence")
        existing = {row.user_id: dict(row._mapping) for row in connection.execute(select(users))}
        if existing and existing != {row["user_id"]: row for row in rows}:
            raise ValueError("Destination accounts differ from the validated export")
        if apply and not existing and rows:
            connection.execute(users.insert(), rows)
    return len(rows)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("file", type=Path, help="Private Extended JSON array of identity_users")
    parser.add_argument(
        "--apply", action="store_true", help="Write while both authorities are quiesced"
    )
    args = parser.parse_args()
    try:
        rows = accounts(args.file)
        sql = identity_sql("management")
        try:
            count = import_accounts(sql, rows, apply=args.apply)
        finally:
            sql.close()
    except (IdentityError, KeyError, OSError, SetupError, TypeError, ValueError):
        parser.exit(
            1, "Identity account validation/import failed; check the private cutover inputs.\n"
        )
    print(f"{'APPLIED' if args.apply else 'VALIDATED'} accounts={count}")


if __name__ == "__main__":
    main()
