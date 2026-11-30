"""Enroll one independently qualified historical SQL result for MLflow synchronization."""

import argparse

from bootstrap.ml_config import MLSettings
from bootstrap.ml_wiring import build_components
from src.domain.ml import MLError
from src.infrastructure.mlflow.finalization import MLflowFinalization
from src.infrastructure.mlflow.tracking import MLflowExperimentTracker


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--print-store-id", action="store_true")
    parser.add_argument("--job-id")
    parser.add_argument("--evaluation-id")
    parser.add_argument("--approved-store-id")
    args = parser.parse_args()
    settings = MLSettings.from_env()
    if settings.tracker_backend != "mlflow":
        parser.error("The operator must select an approved MLflow backend")
    tracker = MLflowExperimentTracker(settings.tracking_uri)
    if args.print_store_id:
        print(tracker.store_id)
        return
    if not all((args.job_id, args.evaluation_id, args.approved_store_id)):
        parser.error("Job, evaluation and independently approved store identity are required")
    components = build_components(settings)
    try:
        MLflowFinalization(tracker, components.training).enroll_historical(
            args.job_id, args.evaluation_id, args.approved_store_id
        )
    except MLError as error:
        parser.exit(1, f"Tracking reconciliation refused ({error.code})\n")
    finally:
        components.database.close()
    print("Tracking synchronization evidence verified")


if __name__ == "__main__":
    main()
