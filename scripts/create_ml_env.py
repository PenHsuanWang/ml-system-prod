"""Create private local credentials without displaying or overwriting them."""

import os
import secrets
from pathlib import Path

LOCAL_PASSWORDS = (
    "ML_DB_PASSWORD", "ML_DB_MIGRATOR_PASSWORD", "ML_DB_RUNTIME_PASSWORD",
    "ML_IDENTITY_MANAGEMENT_PASSWORD", "ML_IDENTITY_OPERATOR_PASSWORD",
    "ML_IDENTITY_GATEWAY_PASSWORD", "ML_IDENTITY_SERVING_PASSWORD", "ML_IDENTITY_BUILDER_PASSWORD",
    "MLFLOW_DB_PASSWORD", "ML_MQ_PASSWORD", "ML_S3_PASSWORD", "ML_ACCEPTANCE_SQL_PASSWORD",
)


def operator_identity_url(values: dict[str, str]) -> str:
    password = values["ML_IDENTITY_OPERATOR_PASSWORD"]
    return f"postgresql+psycopg://ml_identity_operator:{password}@postgres:5432/ml"


def publisher_identity_environment(values: dict[str, str]) -> dict[str, str]:
    password = values["ML_IDENTITY_GATEWAY_PASSWORD"]
    return {
        "APP_IDENTITY_DATABASE_URL": f"postgresql+psycopg://ml_identity_gateway:{password}@postgres:5432/ml",
        "APP_JWT_SECRET": values["APP_JWT_SECRET"],
    }


def main() -> None:
    values = {name: secrets.token_hex(24) for name in LOCAL_PASSWORDS}
    values.update(
        APP_JWT_SECRET=secrets.token_hex(32), ML_UID=str(os.getuid()), ML_GID=str(os.getgid())
    )
    descriptor = os.open(".env.ml", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w") as stream:
        stream.write("\n".join(f"{key}={value}" for key, value in values.items()) + "\n")
    Path("var").mkdir(mode=0o700, exist_ok=True)
    print("Created private .env.ml and local var directory")


if __name__ == "__main__":
    main()
