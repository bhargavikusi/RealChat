"""Funnel, engagement, and invite analytics for admins (D-072)."""

from datetime import date, datetime, time, timedelta
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from backend.modules.admin.models import AdminAuditEntry
from backend.modules.analytics.periods import ZONE
from backend.modules.chat.models import Conversation, ConversationParticipant
from backend.modules.coins.models import CoinTransaction, Referral
from backend.modules.payments.models import StarsInvoice, StarsPayment
from backend.modules.users import service as users
from backend.modules.users.models import Profile, User, UserActivityDay
from tests.support.moderation import ADMIN, ALICE, MODERATOR, Panel, api_now, make_person
from tests.support.webapp import authorization

Sessions = async_sessionmaker[AsyncSession]
DAY = timedelta(days=1)


def _get(panel: Panel, as_user: int = ADMIN, **params: Any) -> Any:
    return panel.client.get(
        "/api/moderation/analytics/engagement",
        params=params,
        headers=authorization(as_user, api_now()),
    )


def _noon(day: date) -> datetime:
    """Noon India time on `day`: well inside that India day."""
    return datetime.combine(day, time(12), ZONE)


async def _signed_up(sessions: Sessions, user_id: int, day: date) -> None:
    async with sessions() as session:
        await session.execute(update(User).where(User.id == user_id).values(created_at=_noon(day)))
        await session.commit()


async def _active(sessions: Sessions, user_id: int, *days: date) -> None:
    async with sessions() as session:
        session.add_all([UserActivityDay(user_id=user_id, day=day) for day in days])
        await session.commit()


async def _chat(sessions: Sessions, started: datetime, length: timedelta | None, *who: int) -> None:
    async with sessions() as session:
        ended = None if length is None else started + length
        conversation = Conversation(
            started_at=started,
            last_activity_at=started,
            ended_at=ended,
            end_reason=None if ended is None else "idle",
        )
        session.add(conversation)
        await session.flush()
        session.add_all(
            [
                ConversationParticipant(
                    conversation_id=conversation.id, user_id=user, left_at=ended
                )
                for user in who
            ]
        )
        await session.commit()


async def _pay(sessions: Sessions, user_id: int, status: str) -> None:
    async with sessions() as session:
        invoice = StarsInvoice(user_id=user_id, product="coins", stars=50, coins=250)
        session.add(invoice)
        await session.flush()
        refunded = status == "refunded"
        session.add(
            StarsPayment(
                telegram_charge_id=f"charge-{invoice.id}",
                user_id=user_id,
                invoice_id=invoice.id,
                stars=50,
                status=status,
                refunded_at=api_now() if refunded else None,
                refund_reason="telegram" if refunded else None,
            )
        )
        await session.commit()


async def _referral(
    sessions: Sessions,
    inviter: int,
    invitee: int,
    created: date,
    settled: date | None = None,
    status: str = "pending",
) -> None:
    async with sessions() as session:
        session.add(
            Referral(
                inviter_user_id=inviter,
                invitee_user_id=invitee,
                status=status,
                created_at=_noon(created),
                settled_at=None if settled is None else _noon(settled),
            )
        )
        if status == "rewarded":
            assert settled is not None
            session.add(
                CoinTransaction(
                    user_id=inviter,
                    amount=20,
                    kind="referral_reward",
                    idempotency_key=f"test:referral:{invitee}",
                    created_at=_noon(settled),
                )
            )
        await session.commit()


async def test_only_admins_see_engagement_analytics(panel: Panel, people: dict[str, int]) -> None:
    assert _get(panel, MODERATOR, period="7d").status_code == 403
    assert _get(panel, ALICE, period="7d").status_code == 403
    assert _get(panel, period="all").status_code == 422
    assert _get(panel).status_code == 422


async def test_engagement_figures(
    panel: Panel, people: dict[str, int], session_factory: Sessions, frozen_now: datetime
) -> None:
    now = frozen_now
    t = now.astimezone(ZONE).date()
    alice, bob, carol = people["alice"], people["bob"], people["carol"]
    moderator, admin = people["moderator"], people["admin"]
    dave = await make_person(session_factory, 6004, "Dave")
    # Erin signed up today: none of her days after signing up have come yet.
    erin = await make_person(session_factory, 6005, "Erin")
    async with session_factory() as session:
        await session.execute(update(User).where(User.id == erin).values(created_at=now))
        await session.commit()
    await _active(session_factory, erin, t)

    # Sign-ups: Alice before the 30 days; Admin in them but before activity was
    # recorded; Bob, Carol, and the moderator after; Dave, who then deletes his account.
    for user, days_ago in ((alice, 40), (admin, 25), (bob, 20), (carol, 10), (moderator, 2)):
        await _signed_up(session_factory, user, t - timedelta(days=days_ago))
    await _signed_up(session_factory, dave, t - timedelta(days=5))
    async with session_factory() as session:
        # The moderator never finished onboarding.
        await session.execute(
            update(Profile).where(Profile.user_id == moderator).values(onboarding_completed_at=None)
        )
        await session.commit()

    # Activity was first recorded 21 days ago (Alice). Bob's day 13 days ago is the
    # day after his first 7.
    await _active(session_factory, alice, t - timedelta(days=21))
    await _active(session_factory, bob, *(t - timedelta(days=n) for n in (20, 19, 15, 13, 5)))
    await _active(session_factory, carol, t - timedelta(days=10))
    await _active(session_factory, moderator, t - timedelta(days=2), t - timedelta(days=1))

    # Chats: Bob and Carol for 20 minutes five days ago; Alice and Bob since yesterday
    # noon, still open.
    await _chat(session_factory, _noon(t - timedelta(days=5)), timedelta(minutes=20), bob, carol)
    open_since = _noon(t - DAY)
    # And Alice and Carol for 5 minutes 25 days ago, before days of use were recorded.
    await _chat(session_factory, _noon(t - timedelta(days=25)), timedelta(minutes=5), alice, carol)
    await _chat(session_factory, open_since, None, alice, bob)

    # Purchases: Bob kept his; Carol's was refunded.
    await _pay(session_factory, bob, "paid")
    await _pay(session_factory, carol, "refunded")

    # Invites: Alice invited Bob (rewarded) and Carol (pending); Bob invited Dave (not
    # rewarded); and one from before the period.
    await _referral(
        session_factory, alice, bob, t - timedelta(days=20), t - timedelta(days=19), "rewarded"
    )
    await _referral(session_factory, alice, carol, t - timedelta(days=10))
    await _referral(
        session_factory, bob, dave, t - timedelta(days=5), t - timedelta(days=5), "not_rewarded"
    )
    await _referral(
        session_factory,
        moderator,
        alice,
        t - timedelta(days=40),
        t - timedelta(days=40),
        "rewarded",
    )

    async with session_factory() as session:
        await users.delete_account(session, dave, now)
        await session.commit()

    response = _get(panel, period="30d")

    assert response.status_code == 200, response.text
    data = response.json()
    assert (data["period"], data["bucket_days"], len(data["buckets"])) == ("30d", 1, 30)

    # Bob, Carol, the moderator, Admin, and Erin; Dave is deleted and Alice is too early.
    assert data["funnel"] == {"signed_up": 5, "onboarded": 4, "chatted": 2, "purchased": 1}

    frequency = data["frequency"]
    assert frequency["measured_since"] == (t - timedelta(days=21)).isoformat()
    assert frequency["not_measured"] == 1  # Admin
    # Bob (3 days in his first 7) and Carol (1); the moderator's first 7 aren't over.
    assert frequency["first_7_days"] == {
        "users": 2,
        "groups": {"0": 0, "1": 1, "2-3": 1, "4-7": 0},
        "average": 2.0,
    }
    assert frequency["first_30_days"]["users"] == 0
    assert frequency["first_30_days"]["average"] is None
    assert frequency["returned"] == [
        {"days": 1, "users": 3, "returned": 2},  # Bob and the moderator
        {"days": 7, "users": 2, "returned": 1},  # Bob
        {"days": 30, "users": 0, "returned": 0},
    ]

    # 10 active user-days over the 22 days since recording began, by 5 people.
    assert data["habit"] == {"days": 22, "average_daily": 10 / 22, "active": 5}

    still_open = (now - open_since).total_seconds()
    chat_time = data["chat_time"]
    # The chat 25 days ago counts in time, but not against the days of use recorded.
    assert (
        chat_time["user_days"],
        chat_time["recorded_user_days"],
        chat_time["active_user_days"],
    ) == (6, 4, 10)
    assert abs(chat_time["average_seconds"] - (2 * 300 + 2 * 1200 + 2 * still_open) / 6) < 0.001
    assert chat_time["median_seconds"] == 1200
    assert chat_time["groups"] == {"under 10": 2, "10-30": 2, "30-60": 0, "60-120": 0, "120+": 2}
    by_day = {bucket["start"]: bucket for bucket in data["buckets"]}
    assert by_day[(t - timedelta(days=5)).isoformat()] == {
        "start": (t - timedelta(days=5)).isoformat(),
        "chat_user_days": 2,
        "chat_seconds": 2400,
    }
    yesterday = by_day[(t - DAY).isoformat()]
    assert yesterday["chat_user_days"] == 2
    assert abs(yesterday["chat_seconds"] - 2 * still_open) <= 1

    assert data["invites"] == {
        "used": 3,
        "onboarded": 2,  # Bob and Carol; Dave's profile was erased
        "rewarded": 1,
        "not_rewarded": 1,
        "coins_paid": 20,
    }


async def test_nothing_is_measured_before_activity_is_recorded(
    panel: Panel, people: dict[str, int]
) -> None:
    frequency = _get(panel, period="7d").json()["frequency"]
    assert frequency["measured_since"] is None
    assert frequency["not_measured"] == 5
    assert frequency["first_7_days"]["users"] == 0


async def test_viewing_engagement_analytics_is_audited(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    assert _get(panel, period="90d").status_code == 200
    async with session_factory() as session:
        rows = (
            await session.execute(
                select(AdminAuditEntry.actor_user_id, AdminAuditEntry.new_value).where(
                    AdminAuditEntry.action == "analytics_viewed"
                )
            )
        ).all()
    assert [tuple(row) for row in rows] == [(people["admin"], "engagement 90d")]
