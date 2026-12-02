"""Coin economy and matching analytics for admins (D-072).

Like the other services, these take an AsyncSession and leave committing to the
caller. Days are India calendar days. Coins come from the ledger, which is never
changed, so every figure can be counted again. Chats come from conversations, and
searches from `match_searches`, recorded from when that table was added.
"""

from dataclasses import dataclass
from datetime import date, datetime
from typing import Any

from sqlalchemy import ColumnElement, func, literal_column, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import InstrumentedAttribute

from backend.modules.analytics.periods import Period, Window, india_day
from backend.modules.chat.models import Conversation
from backend.modules.coins.models import TRANSACTION_KINDS, CoinTransaction
from backend.modules.matching.models import OUTCOMES, FinishedSearch
from backend.modules.moderation.review import audit


@dataclass(frozen=True)
class Bucket:
    start: date  # the first India day in the bucket
    coins: dict[str, int]  # coins moved, by ledger kind, as positive amounts (every kind)
    chats: int  # chats started (by a match or a chat request)
    searches: dict[str, int]  # searches that ended, by outcome (every outcome)


@dataclass(frozen=True)
class Durations:
    count: int
    average_seconds: float | None
    median_seconds: float | None


@dataclass(frozen=True)
class Economy:
    period: str
    bucket_days: int
    buckets: list[Bucket]
    coins: dict[str, int]  # the period's coins by kind, as positive amounts
    circulating: int  # coins users hold now, all accounts together
    chat_lengths: Durations  # chats that ended in the period
    paid_searches: int  # of the searches that ended in the period
    waits: Durations  # searches that ended in a match in the period


def _seconds(
    end: InstrumentedAttribute[datetime] | InstrumentedAttribute[datetime | None],
    start: InstrumentedAttribute[datetime],
) -> ColumnElement[Any]:
    """Seconds from `start` to `end`."""
    return func.extract("epoch", end - start)


async def economy(
    session: AsyncSession, actor_user_id: int, period: Period, now: datetime
) -> Economy:
    """The coin and matching figures for `period`, ending today (India). The view is
    audited."""
    window = Window.of(period, now)
    coins = await _coins(session, window)
    chats = await _chats(session, window)
    searches = await _searches(session, window)
    buckets = [
        Bucket(
            start=start,
            coins={kind: coins.get(start, {}).get(kind, 0) for kind in TRANSACTION_KINDS},
            chats=chats.get(start, 0),
            searches={outcome: searches.get(start, {}).get(outcome, 0) for outcome in OUTCOMES},
        )
        for start in window.starts
    ]
    totals = {kind: sum(bucket.coins[kind] for bucket in buckets) for kind in TRANSACTION_KINDS}
    circulating = await session.scalar(select(func.coalesce(func.sum(CoinTransaction.amount), 0)))
    figures = Economy(
        period=period.value,
        bucket_days=window.size,
        buckets=buckets,
        coins=totals,
        circulating=int(circulating or 0),
        chat_lengths=await _chat_lengths(session, window),
        paid_searches=await _paid_searches(session, window),
        waits=await _waits(session, window),
    )
    session.add(audit(actor_user_id, "analytics_viewed", None, f"economy {period.value}"))
    return figures


async def _coins(session: AsyncSession, window: Window) -> dict[date, dict[str, int]]:
    day = india_day(CoinTransaction.created_at)
    rows = await session.execute(
        select(window.bucket(day), CoinTransaction.kind, func.sum(func.abs(CoinTransaction.amount)))
        .where(window.contains(day))
        .group_by(literal_column("1"), CoinTransaction.kind)
    )
    found: dict[date, dict[str, int]] = {}
    for start, kind, amount in rows.all():
        found.setdefault(start, {})[kind] = int(amount)
    return found


async def _chats(session: AsyncSession, window: Window) -> dict[date, int]:
    day = india_day(Conversation.started_at)
    rows = await session.execute(
        select(window.bucket(day), func.count())
        .where(window.contains(day))
        .group_by(literal_column("1"))
    )
    return {row[0]: int(row[1]) for row in rows.all()}


async def _searches(session: AsyncSession, window: Window) -> dict[date, dict[str, int]]:
    day = india_day(FinishedSearch.ended_at)
    rows = await session.execute(
        select(window.bucket(day), FinishedSearch.outcome, func.count())
        .where(window.contains(day))
        .group_by(literal_column("1"), FinishedSearch.outcome)
    )
    found: dict[date, dict[str, int]] = {}
    for start, outcome, count in rows.all():
        found.setdefault(start, {})[outcome] = int(count)
    return found


async def _durations(
    session: AsyncSession, seconds: ColumnElement[Any], *where: ColumnElement[bool]
) -> Durations:
    count, average, median = (
        await session.execute(
            select(
                func.count(),
                func.avg(seconds),
                func.percentile_cont(0.5).within_group(seconds),
            ).where(*where)
        )
    ).one()
    return Durations(
        count=int(count),
        average_seconds=None if average is None else float(average),
        median_seconds=None if median is None else float(median),
    )


async def _chat_lengths(session: AsyncSession, window: Window) -> Durations:
    return await _durations(
        session,
        _seconds(Conversation.ended_at, Conversation.started_at),
        Conversation.ended_at.is_not(None),
        window.contains(india_day(Conversation.ended_at)),
    )


async def _paid_searches(session: AsyncSession, window: Window) -> int:
    found = await session.scalar(
        select(func.count()).where(
            FinishedSearch.paid, window.contains(india_day(FinishedSearch.ended_at))
        )
    )
    return int(found or 0)


async def _waits(session: AsyncSession, window: Window) -> Durations:
    return await _durations(
        session,
        _seconds(FinishedSearch.ended_at, FinishedSearch.started_at),
        FinishedSearch.outcome == "matched",
        window.contains(india_day(FinishedSearch.ended_at)),
    )
