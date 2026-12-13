"""Check the complete ingress slice without weakening the repository's typing rules."""

import subprocess
import sys
from pathlib import Path

PRODUCTION = [
    "server.py",
    "src/api/routers.py",
    "src/domain/ml.py",
    "src/domain/pagination.py",
    "src/api/collection_schemas.py",
    "src/domain/ingestion",
    "src/domain/catalog",
    "src/application/catalog",
    "src/infrastructure/catalog",
    "src/api/catalog",
    "bootstrap/catalog_wiring.py",
    "src/application/ingestion",
    "src/infrastructure/ingestion",
    "src/infrastructure/databricks",
    "src/api/ingestion",
    "bootstrap/ingestion_wiring.py",
    "bootstrap/ingestion_enrollment.py",
    "bootstrap/ingestion_cli.py",
    "bootstrap/ml_api.py",
    "migrations/env.py",
    "migrations/versions/0006_ingestion.py",
    "migrations/versions/0009_dataset_build_jobs.py",
]


def main() -> int:
    root = Path(__file__).resolve().parents[1]
    checks = [
        [
            sys.executable,
            "-m",
            "ruff",
            "check",
            *PRODUCTION,
            "tests/ml/ingestion",
            "tests/ml/catalog",
        ],
        [
            sys.executable,
            "-m",
            "ruff",
            "format",
            "--check",
            *PRODUCTION,
            "tests/ml/ingestion",
            "tests/ml/catalog",
        ],
        [sys.executable, "-m", "mypy", "--follow-imports=skip", *PRODUCTION],
    ]
    for command in checks:
        result = subprocess.run(command, cwd=root, check=False)
        if result.returncode:
            return result.returncode
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
