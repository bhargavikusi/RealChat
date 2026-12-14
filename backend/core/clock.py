"""The database's clock, for times compared with times the database sets (D-075)."""

from datetime import datetime

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession


async def database_now(session: AsyncSession) -> datetime:
    """The database's current time (`clock_timestamp()`, not the transaction's start)."""
    found: datetime | None = await session.scalar(select(func.clock_timestamp()))
    if found is None:
        raise RuntimeError("the database returned no time")
    return found
