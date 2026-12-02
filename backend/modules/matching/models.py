"""Finished searches, for matching analytics (D-072).

The search queue itself stays in Redis (D-027): it needs speed, and losing it loses
no match. When a search ends, one row records how it went, so admins can see how
matching works. The row names no one: no user id, no search id, and no choices
beyond whether it was paid.
"""

from datetime import datetime

from sqlalchemy import BigInteger, Boolean, CheckConstraint, DateTime, Identity, Index, String
from sqlalchemy.orm import Mapped, mapped_column

from backend.database.engine import Base

# How a search ended: a match, the time limit, the user's Cancel, or another way (a
# chat request connected them, or they could no longer be matched).
OUTCOMES = ("matched", "timed_out", "cancelled", "ended")


class FinishedSearch(Base):
    __tablename__ = "match_searches"
    __table_args__ = (
        CheckConstraint(f"outcome IN ({', '.join(repr(o) for o in OUTCOMES)})", name="outcome"),
        CheckConstraint("ended_at >= started_at", name="order"),
        # Serves the daily counts and the retention cleanup.
        Index("ix_match_searches_ended_at", "ended_at"),
    )

    id: Mapped[int] = mapped_column(BigInteger, Identity(), primary_key=True)
    paid: Mapped[bool] = mapped_column(Boolean)
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    ended_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    outcome: Mapped[str] = mapped_column(String(16))
