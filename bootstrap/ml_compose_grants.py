"""Apply the local Compose grants as the fixed migration owner."""

import os
import subprocess
from pathlib import Path

from sqlalchemy.engine import make_url

from src.config.identity import identity_database_url

DEPLOY = Path(__file__).resolve().parents[1] / "deploy"


def main() -> None:
    url = make_url(identity_database_url(os.environ["ML_DATABASE_URL"], setting="ML_DATABASE_URL"))
    if url.username != "ml_db_migrator" or url.database != "ml" or url.query:
        raise ValueError("Local grants require the enrolled ML migration owner")
    env = {
        **{key: value for key, value in os.environ.items() if not key.startswith("PG")},
        "PGHOST": url.host or "",
        "PGPORT": str(url.port or 5432),
        "PGUSER": url.username,
        "PGPASSWORD": url.password or "",
        "PGDATABASE": url.database,
    }
    for script, variables in (
        ("ml-compose-runtime-grants.sql", ()),
        (
            "identity-grants.sql",
            (
                "management_role=ml_identity_management",
                "operator_role=ml_identity_operator",
                "gateway_role=ml_identity_gateway",
                "serving_role=ml_identity_serving",
                "builder_role=ml_identity_builder",
            ),
        ),
    ):
        command = ["psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", str(DEPLOY / script)]
        for variable in variables:
            command += ["-v", variable]
        subprocess.run(command, env=env, check=True, timeout=30)


if __name__ == "__main__":
    main()
