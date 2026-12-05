"""Poll durable DatasetBuilder work outside HTTP and training processes."""

import argparse
import json
import logging
import os
import signal
import sys
import time
from pathlib import Path

from bootstrap.dataset_build_wiring import build_worker
from bootstrap.ml_config import MLSettings
from bootstrap.ml_telemetry import configure_telemetry
from bootstrap.runtime_logging import runtime_lifecycle
from src.domain.ml import Forbidden, Unavailable
from src.infrastructure.ml_identity import MongoActiveActorResolver
from src.infrastructure.persistence.dataset_build_jobs import SQLDatasetBuildJobs
from src.infrastructure.persistence.ml_database import Database

# Keep application handlers when invoked through python -m (__name__ is __main__).
logger = logging.getLogger("bootstrap.dataset_build_worker")


def _interrupt(_signum: int, _frame: object) -> None:
    raise KeyboardInterrupt


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="Claim at most one job and exit")
    mode.add_argument(
        "--health", action="store_true", help="Check schema and find-only Identity access"
    )
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, _interrupt)
    try:
        configure_telemetry("dataset-build-worker")
        settings = MLSettings.from_env()
        database = Database(settings.database_url)
        try:
            database.ready()
            identity = MongoActiveActorResolver(
                os.environ["APP_MONGO_URI"], os.environ.get("APP_MONGO_DATABASE", "backend")
            )
            try:
                if args.health:
                    # Empty IDs cannot identify an enrolled principal. A successful lookup
                    # with zero matches proves the worker can use its actual find privilege.
                    try:
                        identity.resolve_active("", "")
                    except Forbidden:
                        print('{"ready":true}')
                        return
                    raise ValueError("Invalid empty Identity principal")
                worker = build_worker(
                    settings,
                    SQLDatasetBuildJobs(database),
                    Path(os.environ.get("ML_RAW_SNAPSHOT_ROOT", "var/raw-snapshots")),
                    identity.resolve_active,
                )
                with runtime_lifecycle("dataset.build.worker") as health:
                    while True:
                        try:
                            job_id = worker.run_once()
                            health.completed(int(job_id is not None))
                            if args.once:
                                print(json.dumps({"job_id": job_id} if job_id else {"idle": True}))
                                return
                        except Unavailable:
                            logger.warning(
                                "dataset.build.cycle.failed",
                                extra={"event": "dataset.build.cycle.failed"},
                            )
                            health.completed(failed=True)
                            if args.once:
                                raise
                        time.sleep(1)
            finally:
                identity.close()
        finally:
            database.close()
    except KeyboardInterrupt:
        return
    except Exception:
        logger.error(
            "Dataset build worker failed",
            exc_info=True,
            extra={"event": "dataset.build.worker.failed"},
        )
        print('{"error":"DATASET_BUILD_WORKER_FAILED"}', file=sys.stderr)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
