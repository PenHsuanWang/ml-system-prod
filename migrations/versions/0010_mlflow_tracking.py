"""Persist MLflow mutation evidence and run synchronization obligations."""

import sqlalchemy as sa
from alembic import op

revision = "0010_mlflow_tracking"
down_revision = "0009_dataset_build_jobs"
branch_labels = depends_on = None


def upgrade() -> None:
    op.create_table(
        "mlflow_tracking_operations",
        sa.Column(
            "attempt_id", sa.String(64), sa.ForeignKey("training_attempts.id"), primary_key=True
        ),
        sa.Column("kind", sa.String(16), primary_key=True),
        sa.Column("store_id", sa.String(64), nullable=False),
        sa.Column("state", sa.String(24), nullable=False),
        sa.Column("identity", sa.String(64)),
        sa.Column("remote_id", sa.String(128)),
        sa.Column("evidence", sa.Text),
        sa.Column("tries", sa.Integer, nullable=False, server_default="0"),
        sa.Column("next_at", sa.Float, nullable=False, server_default="0"),
        sa.Column("lease_token", sa.String(64)),
        sa.Column("lease_until", sa.Float, nullable=False, server_default="0"),
        sa.Column("last_error", sa.String(64)),
    )
    op.create_index(
        "ix_mlflow_sync_due", "mlflow_tracking_operations", ["kind", "store_id", "state", "next_at"]
    )


def downgrade() -> None:
    pending = (
        op.get_bind()
        .execute(
            sa.text(
                "SELECT 1 FROM mlflow_tracking_operations "
                "WHERE kind <> 'FINISH' OR state <> 'DONE' LIMIT 1"
            )
        )
        .first()
    )
    if pending:
        raise RuntimeError(
            "Downgrade would discard retained MLflow mutation or synchronization evidence"
        )
    op.drop_index("ix_mlflow_sync_due", table_name="mlflow_tracking_operations")
    op.drop_table("mlflow_tracking_operations")
