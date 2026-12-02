"""Coin economy and matching analytics for admins (D-072)."""

from datetime import datetime, time, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from backend.modules.admin.models import AdminAuditEntry
from backend.modules.analytics.periods import ZONE
from backend.modules.chat.models import Conversation
from backend.modules.coins.models import TRANSACTION_KINDS, CoinTransaction
from backend.modules.matching.models import FinishedSearch
from tests.support.moderation import ADMIN, ALICE, MODERATOR, Panel, api_now
from tests.support.webapp import authorization

Sessions = async_sessionmaker[AsyncSession]
DAY = timedelta(days=1)
MINUTE = timedelta(minutes=1)


def _get(panel: Panel, as_user: int = ADMIN, **params: Any) -> Any:
    return panel.client.get(
        "/api/moderation/analytics/economy",
        params=params,
        headers=authorization(as_user, api_now()),
    )


async def _ledger(sessions: Sessions, user_id: int, *entries: tuple[str, int, datetime]) -> None:
    async with sessions() as session:
        for kind, amount, at in entries:
            session.add(
                CoinTransaction(
                    user_id=user_id,
                    amount=amount,
                    kind=kind,
                    idempotency_key=f"test:{user_id}:{kind}:{at.isoformat()}",
                    note="test" if kind.startswith("admin_") else None,
                    created_at=at,
                )
            )
        await session.commit()


async def _chat(sessions: Sessions, started: datetime, length: timedelta | None) -> None:
    async with sessions() as session:
        session.add(
            Conversation(
                started_at=started,
                last_activity_at=started,
                ended_at=None if length is None else started + length,
                end_reason=None if length is None else "idle",
            )
        )
        await session.commit()


async def _search(
    sessions: Sessions, outcome: str, ended: datetime, wait: timedelta, paid: bool = False
) -> None:
    async with sessions() as session:
        session.add(
            FinishedSearch(paid=paid, started_at=ended - wait, ended_at=ended, outcome=outcome)
        )
        await session.commit()


async def test_only_admins_see_economy_analytics(panel: Panel, people: dict[str, int]) -> None:
    assert _get(panel, MODERATOR, period="7d").status_code == 403
    assert _get(panel, ALICE, period="7d").status_code == 403
    assert _get(panel, period="1y").status_code == 422
    assert _get(panel).status_code == 422


async def test_economy_and_matching_figures(
    panel: Panel, people: dict[str, int], session_factory: Sessions, frozen_now: datetime
) -> None:
    now = frozen_now
    today = now.astimezone(ZONE).date()
    alice, bob = people["alice"], people["bob"]
    await _ledger(
        session_factory,
        alice,
        ("welcome_bonus", 50, now),
        ("daily_reward", 5, now - DAY),
        ("paid_match", -2, now),
        ("direct_message", -3, now - 2 * DAY),
        ("admin_correction", -10, now),
        ("welcome_bonus", 50, now - 10 * DAY),  # before the period
    )
    await _ledger(
        session_factory, bob, ("coin_purchase", 100, now - 3 * DAY), ("referral_reward", 20, now)
    )
    # Chats: two started in the period and ended, one started before it and ended in
    # it, and one still open.
    # Started today (India), even when the test runs just after midnight.
    midnight = datetime.combine(today, time(), ZONE)
    first_start = max(midnight, now - 10 * MINUTE)
    await _chat(session_factory, first_start, now - first_start)
    await _chat(session_factory, now - 2 * DAY, 30 * MINUTE)
    await _chat(session_factory, now - 10 * DAY, 7 * DAY)
    await _chat(session_factory, max(midnight, now - MINUTE), None)
    # Searches that ended in the period, and one before it.
    await _search(session_factory, "matched", now, timedelta(seconds=30), paid=True)
    await _search(session_factory, "matched", now, timedelta(seconds=90))
    await _search(session_factory, "timed_out", now - DAY, timedelta(seconds=120))
    await _search(session_factory, "cancelled", now - 2 * DAY, timedelta(seconds=5), paid=True)
    await _search(session_factory, "matched", now - 10 * DAY, timedelta(seconds=600))

    response = _get(panel, period="7d")

    assert response.status_code == 200, response.text
    data = response.json()
    assert (data["period"], data["bucket_days"], len(data["buckets"])) == ("7d", 1, 7)
    by_day = {bucket["start"]: bucket for bucket in data["buckets"]}

    def day(days_ago: int) -> dict[str, Any]:
        found: dict[str, Any] = by_day[(today - timedelta(days=days_ago)).isoformat()]
        return found

    none = {kind: 0 for kind in TRANSACTION_KINDS}
    assert day(0)["coins"] == {
        **none,
        "welcome_bonus": 50,
        "paid_match": 2,
        "admin_correction": 10,
        "referral_reward": 20,
    }
    assert day(1)["coins"] == {**none, "daily_reward": 5}
    assert day(2)["coins"] == {**none, "direct_message": 3}
    assert day(3)["coins"] == {**none, "coin_purchase": 100}
    assert data["coins"] == {
        **none,
        "welcome_bonus": 50,
        "daily_reward": 5,
        "paid_match": 2,
        "direct_message": 3,
        "admin_correction": 10,
        "coin_purchase": 100,
        "referral_reward": 20,
    }
    # Every entry ever, the one before the period included.
    assert data["circulating"] == 50 + 5 - 2 - 3 - 10 + 50 + 100 + 20

    assert (day(0)["chats"], day(2)["chats"]) == (2, 1)
    assert sum(bucket["chats"] for bucket in data["buckets"]) == 3
    # Up to 10 minutes, 30 minutes, and 7 days.
    lengths = [(now - first_start).total_seconds(), 1800, 7 * 86400]
    found = data["chat_lengths"]
    assert (found["count"], found["median_seconds"]) == (3, 1800)
    assert abs(found["average_seconds"] - sum(lengths) / 3) < 0.001

    outcomes = {"matched": 0, "timed_out": 0, "cancelled": 0, "ended": 0}
    assert day(0)["searches"] == {**outcomes, "matched": 2}
    assert day(1)["searches"] == {**outcomes, "timed_out": 1}
    assert day(2)["searches"] == {**outcomes, "cancelled": 1}
    assert data["paid_searches"] == 2
    assert data["waits"] == {"count": 2, "average_seconds": 60, "median_seconds": 60}


async def test_nothing_after_today_is_counted(
    panel: Panel, people: dict[str, int], session_factory: Sessions, frozen_now: datetime
) -> None:
    later = frozen_now + 2 * DAY
    await _ledger(session_factory, people["alice"], ("welcome_bonus", 50, later))
    await _chat(session_factory, later - DAY, MINUTE)
    await _search(session_factory, "matched", later, timedelta(seconds=30), paid=True)
    data = _get(panel, period="7d").json()
    assert data["coins"]["welcome_bonus"] == 0
    assert data["chat_lengths"]["count"] == 0
    assert (data["paid_searches"], data["waits"]["count"]) == (0, 0)


async def test_viewing_economy_analytics_is_audited(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    assert _get(panel, period="30d").status_code == 200
    async with session_factory() as session:
        rows = (
            await session.execute(
                select(AdminAuditEntry.actor_user_id, AdminAuditEntry.new_value).where(
                    AdminAuditEntry.action == "analytics_viewed"
                )
            )
        ).all()
    assert [tuple(row) for row in rows] == [(people["admin"], "economy 30d")]
