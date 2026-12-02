"""Recording finished searches, and deleting old ones (D-072).

Each way a search ends is one atomic step in Redis that succeeds once, so recording
right after it writes one row per search. A search that ends without such a step (its
Redis key expired, or Redis was lost) isn't recorded. These are analytics, so a failed
write is logged and the search is simply missing from the counts (owner decision): it
never stops a match, a refund, or a message.
"""

import logging
from datetime import UTC, datetime, timedelta

from redis.asyncio import Redis
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from backend.core.logging import exception_summary
from backend.modules.matching.models import FinishedSearch
from backend.modules.matching.queue import parse_search

logger = logging.getLogger(__name__)

# How long finished searches are kept (owner decision), like the days users were active.
KEPT = timedelta(days=400)


def is_paid(search_id: str) -> bool:
    """Whether a search id is a paid search's (D-050)."""
    return parse_search(search_id).wants is not None


def record(
    session: AsyncSession, paid: bool, started_at: float, ended_at: datetime, outcome: str
) -> None:
    """Add the row for a search that ended; the caller commits. `started_at` is its
    queue score (a Unix time)."""
    started = min(datetime.fromtimestamp(started_at, UTC), ended_at)
    session.add(FinishedSearch(paid=paid, started_at=started, ended_at=ended_at, outcome=outcome))


async def record_with(
    session: AsyncSession, paid: bool, started_at: float, ended_at: datetime, outcome: str
) -> None:
    """Record a search that ended inside the caller's transaction, in a savepoint: the
    row commits with the caller's work, so it is written once, and a failure undoes only
    the row. Used for a match, which must never fail because of its record."""
    try:
        async with session.begin_nested():
            record(session, paid, started_at, ended_at, outcome)
    except Exception as exc:
        logger.warning("could not record a finished search", extra=exception_summary(exc))


async def record_in(
    session: AsyncSession, paid: bool, started_at: float, ended_at: datetime, outcome: str
) -> None:
    """Record a search that ended in the caller's session, and commit. A failure is
    logged and rolled back rather than raised, so it never stops what the user asked
    for; the caller has committed its own work first."""
    try:
        record(session, paid, started_at, ended_at, outcome)
        await session.commit()
    except Exception as exc:
        await session.rollback()
        logger.warning("could not record a finished search", extra=exception_summary(exc))


async def record_now(
    sessions: async_sessionmaker[AsyncSession],
    paid: bool,
    started_at: float,
    ended_at: datetime,
    outcome: str,
) -> None:
    """Record a search that ended, in its own transaction. The search has ended either
    way, so a failure is logged rather than raised."""
    try:
        async with sessions() as session:
            record(session, paid, started_at, ended_at, outcome)
            await session.commit()
    except Exception as exc:
        logger.warning("could not record a finished search", extra=exception_summary(exc))


# --- Retention ----------------------------------------------------------------------

RUN_KEY = "retention:match_searches:last_run"
RUN_INTERVAL = timedelta(days=1)
RETRY_INTERVAL = timedelta(hours=1)
BATCH_SIZE = 5_000


async def delete_old(session: AsyncSession, before: datetime, limit: int) -> int:
    """Delete up to `limit` searches that ended before `before`; returns how many."""
    old = select(FinishedSearch.id).where(FinishedSearch.ended_at < before).limit(limit)
    result = await session.execute(delete(FinishedSearch).where(FinishedSearch.id.in_(old)))
    return int(result.rowcount or 0)  # type: ignore[attr-defined]


class SearchRetention:
    """Deletes finished searches older than KEPT, once a day, like the other retention
    jobs (D-046, D-053)."""

    def __init__(self, redis: Redis, sessions: async_sessionmaker[AsyncSession]) -> None:
        self._redis = redis
        self._sessions = sessions

    async def tick(self, now: datetime) -> int | None:
        due = await self._redis.set(
            RUN_KEY, now.isoformat(), nx=True, ex=int(RETRY_INTERVAL.total_seconds())
        )
        if not due:
            return None
        deleted = await self.run(now)
        await self._redis.set(RUN_KEY, now.isoformat(), ex=int(RUN_INTERVAL.total_seconds()))
        return deleted

    async def run(self, now: datetime) -> int:
        total = 0
        while True:
            async with self._sessions() as session:
                deleted = await delete_old(session, now - KEPT, BATCH_SIZE)
                await session.commit()
            total += deleted
            if deleted < BATCH_SIZE:
                break
            # Still going: keep this run's hold, so a long cleanup isn't started again by
            # another worker meanwhile.
            await self._redis.set(RUN_KEY, now.isoformat(), ex=int(RETRY_INTERVAL.total_seconds()))
        logger.info("deleted old finished searches", extra={"count": total})
        return total
