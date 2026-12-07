"""add audit_viewed audit action: an admin reading the audit log (D-072)

Revision ID: ad50ad0645cb
Revises: c7732e3d5ab6
Create Date: 2026-12-05 19:52:44.700510+00:00

"""

from collections.abc import Sequence

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "ad50ad0645cb"
down_revision: str | Sequence[str] | None = "c7732e3d5ab6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


OLD_ACTIONS = (
    "'role_changed', 'setting_changed', 'coins_adjusted', 'purchase_refunded', "
    "'payment_recorded', 'report_closed', 'account_warned', 'account_suspended', "
    "'account_banned', 'restriction_lifted', 'report_viewed', 'media_viewed', "
    "'account_looked_up', 'account_viewed', 'chats_listed', 'chat_opened', 'users_listed', "
    "'analytics_viewed'"
)
NEW_ACTIONS = OLD_ACTIONS + ", 'audit_viewed'"


def _actions(actions: str) -> None:
    op.drop_constraint(op.f("ck_admin_audit_log_action"), "admin_audit_log", type_="check")
    op.create_check_constraint(
        op.f("ck_admin_audit_log_action"), "admin_audit_log", f"action IN ({actions})"
    )


def upgrade() -> None:
    _actions(NEW_ACTIONS)


def downgrade() -> None:
    # The audit log is append-only: this fails while any audit_viewed entry exists.
    _actions(OLD_ACTIONS)
