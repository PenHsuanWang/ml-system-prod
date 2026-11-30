"""Enroll one independently qualified historical terminal delivery for SQL replay."""

import argparse

from bootstrap.ml_config import MLSettings
from bootstrap.ml_telemetry import configure_telemetry
from src.domain.ml import MLError
from src.infrastructure.messaging.ml_topology import training_command
from src.infrastructure.persistence.ml_database import Database
from src.infrastructure.persistence.ml_outbox import SQLOutboxRepository


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--command-id", required=True)
    parser.add_argument("--job-id", required=True)
    parser.add_argument("--attempt-id", required=True)
    parser.add_argument("--spec-digest", required=True)
    args = parser.parse_args()
    try:
        command = training_command(vars(args))
    except (TypeError, ValueError):
        parser.error("A valid exact command identity is required")
    settings = MLSettings.from_env()
    configure_telemetry(settings.role)
    database = Database(settings.database_url, runtime_bounds=True)
    try:
        SQLOutboxRepository(database).enroll_historical_terminal(command)
    except MLError as error:
        parser.exit(1, f"Delivery enrollment refused ({error.code})\n")
    finally:
        database.close()
    print("Historical terminal delivery scheduled")


if __name__ == "__main__":
    main()
