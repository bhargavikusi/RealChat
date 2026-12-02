"""Database helpers for tests: concurrency, and the finished-search records."""

import asyncio

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker


async def wait_until_blocked(
    sessions: async_sessionmaker[AsyncSession], within_seconds: float = 5
) -> None:
    """Wait until another connection to this database is waiting on a lock.

    Concurrency tests use it to be sure the second transaction really reached the
    lock held by the first, instead of sleeping and hoping it got there.
    """
    loop = asyncio.get_running_loop()
    deadline = loop.time() + within_seconds
    async with sessions() as session:
        while True:
            blocked = await session.scalar(
                text(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
                )
            )
            await session.rollback()
            if blocked:
                return
            if loop.time() > deadline:
                raise AssertionError("no transaction reached the lock in time")
            await asyncio.sleep(0.01)


async def finished_searches(sessions: async_sessionmaker[AsyncSession]) -> list[tuple[str, bool]]:
    """(outcome, paid) of each finished search recorded (D-072), oldest first."""
    from backend.modules.matching.models import FinishedSearch

    async with sessions() as session:
        rows = await session.execute(
            select(FinishedSearch.outcome, FinishedSearch.paid).order_by(FinishedSearch.id)
        )
        return [(outcome, paid) for outcome, paid in rows.all()]
