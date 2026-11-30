"""Retain delivery scheduling and physical training evidence across restarts."""

import sqlalchemy as sa
from alembic import op

revision = "0011_training_liveness"
down_revision = "0010_mlflow_tracking"
branch_labels = depends_on = None


def upgrade() -> None:
    op.add_column("training_attempts", sa.Column("launch_intent", sa.Boolean()))
    op.add_column(
        "training_attempts",
        sa.Column("physical_stopped", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.add_column(
        "training_attempts",
        sa.Column("recovery_after", sa.Float(), nullable=False, server_default="0"),
    )
    op.add_column("outbox_events", sa.Column("delivery_due", sa.Float()))
    op.add_column(
        "outbox_events",
        sa.Column("delivery_settled", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.create_index("ix_outbox_delivery_due", "outbox_events", ["delivery_due"])
    # Legacy terminal state says nothing about Redis and broker settlement.
    # Keep terminal PUBLISHED and DEAD rows unscheduled pending qualification.
    op.execute(
        sa.text(
            "UPDATE outbox_events SET delivery_due = 0 WHERE state = 'PUBLISHED' AND "
            "job_id IN (SELECT id FROM training_jobs WHERE state NOT IN "
            "('SUCCEEDED', 'FAILED', 'CANCELLED'))"
        )
    )


def downgrade() -> None:
    pending = (
        op.get_bind()
        .execute(
            sa.text(
                "SELECT 1 FROM outbox_events WHERE delivery_due IS NOT NULL "
                "AND NOT delivery_settled LIMIT 1"
            )
        )
        .first()
    )
    if pending:
        raise RuntimeError("Downgrade would discard outstanding training delivery obligations")
    op.drop_index("ix_outbox_delivery_due", table_name="outbox_events")
    op.drop_column("outbox_events", "delivery_settled")
    op.drop_column("outbox_events", "delivery_due")
    op.drop_column("training_attempts", "recovery_after")
    op.drop_column("training_attempts", "physical_stopped")
    op.drop_column("training_attempts", "launch_intent")
