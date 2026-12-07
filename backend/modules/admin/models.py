"""Runtime settings and the admin audit log (D-034, D-035)."""

from datetime import datetime

from sqlalchemy import BigInteger, CheckConstraint, DateTime, ForeignKey, Identity, String, func
from sqlalchemy.orm import Mapped, mapped_column

from backend.database.engine import Base

AUDIT_ACTIONS = (
    "role_changed",
    "setting_changed",
    "coins_adjusted",
    "purchase_refunded",
    "payment_recorded",
    # Moderation actions (D-071), one per action kind.
    "report_closed",
    "account_warned",
    "account_suspended",
    "account_banned",
    "restriction_lifted",
    # Moderators opening a report, and media sent to them from one (D-071).
    "report_viewed",
    "media_viewed",
    # Account lookup (D-071): finding an account, and an admin listing or opening its
    # stored chats, with the reason they gave.
    "account_looked_up",
    "account_viewed",
    "chats_listed",
    "chat_opened",
    # An admin listing users in the admin panel (D-072); the filters used go in `reason`.
    "users_listed",
    # An admin opening the analytics dashboard (D-072); `new_value` names the view.
    "analytics_viewed",
    # An admin reading this log in the admin panel (D-072); the filters go in `reason`.
    "audit_viewed",
)
# The most an admin's typed reason can hold.
REASON_MAX_LENGTH = 300


class AppSetting(Base):
    """A runtime setting changed by an admin. A missing row means the default applies.

    Keys and allowed ranges are defined in `backend.modules.admin.settings`, so a new
    setting needs no migration. Every change is also written to the audit log.
    """

    __tablename__ = "app_settings"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[int] = mapped_column(BigInteger)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class AdminAuditEntry(Base):
    """Append-only record of administrative changes. Rows are never updated or deleted."""

    __tablename__ = "admin_audit_log"
    __table_args__ = (
        CheckConstraint(f"action IN ({', '.join(repr(a) for a in AUDIT_ACTIONS)})", name="action"),
    )

    id: Mapped[int] = mapped_column(BigInteger, Identity(), primary_key=True)
    # NULL means the server-side admin CLI, which has no RealChat account.
    actor_user_id: Mapped[int | None] = mapped_column(BigInteger, ForeignKey("users.id"))
    action: Mapped[str] = mapped_column(String(32))
    target_user_id: Mapped[int | None] = mapped_column(BigInteger, ForeignKey("users.id"))
    setting_key: Mapped[str | None] = mapped_column(String(64))
    old_value: Mapped[str | None] = mapped_column(String(64))
    new_value: Mapped[str | None] = mapped_column(String(64))
    # Why an admin opened stored chats from an account lookup (D-071).
    reason: Mapped[str | None] = mapped_column(String(REASON_MAX_LENGTH))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
