"""Funnel, engagement, and invite analytics for admins (D-072).

Like the other services, these take an AsyncSession and leave committing to the
caller. Days are India calendar days. Every figure is a total: no individual is
returned.

* The funnel follows the accounts that signed up in the period and still exist
  (owner decision): deletion erases the onboarding record, so a deleted account
  can't be followed through it.
* How often people come back counts the days they used RealChat (`user_activity_days`),
  which are recorded from a known first day; accounts that signed up before it are
  "not measured" (owner decision).
* Time in chats is from conversations: each person's time in a chat runs from its
  start to its end (or now, if it is still open), on the day it started. It is time
  spent chatting in RealChat, not time in Telegram, which bots can't see.
"""

from dataclasses import dataclass
from datetime import date, datetime, timedelta

from sqlalchemy import Subquery, and_, exists, func, literal, literal_column, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ColumnElement

from backend.modules.analytics.periods import Period, Window, india_day
from backend.modules.chat.models import Conversation, ConversationParticipant
from backend.modules.coins.models import CoinTransaction, Referral
from backend.modules.moderation.review import audit
from backend.modules.payments.models import StarsPayment
from backend.modules.users.models import Profile, User, UserActivityDay

# Groups of days active in a user's first 7 and first 30 days, as (label, lowest, highest).
DAYS_7 = (("0", 0, 0), ("1", 1, 1), ("2-3", 2, 3), ("4-7", 4, 7))
DAYS_30 = (("0", 0, 0), ("1", 1, 1), ("2-3", 2, 3), ("4-7", 4, 7), ("8-14", 8, 14), ("15+", 15, 30))
# Groups of minutes spent in chats on a day, as (label, lowest, below).
MINUTES = (
    ("under 10", 0, 10),
    ("10-30", 10, 30),
    ("30-60", 30, 60),
    ("60-120", 60, 120),
    ("120+", 120, None),
)
# Came back within this many days of signing up.
RETURN_DAYS = (1, 7, 30)


@dataclass(frozen=True)
class Funnel:
    signed_up: int
    onboarded: int
    chatted: int
    purchased: int  # a Stars purchase that wasn't refunded


@dataclass(frozen=True)
class FirstDays:
    """Days active in a user's first N days, for sign-ups whose first N days are over."""

    users: int
    groups: dict[str, int]
    average: float | None


@dataclass(frozen=True)
class Returned:
    days: int
    users: int  # sign-ups whose first `days` days after signing up are over
    returned: int  # of those, active on any of those days


@dataclass(frozen=True)
class Frequency:
    measured_since: date | None  # the first day activity was recorded; None if never
    not_measured: int  # sign-ups in the period from before that day
    first_7_days: FirstDays
    first_30_days: FirstDays
    returned: list[Returned]


@dataclass(frozen=True)
class Habit:
    """Average daily active users over the last 30 days (or since recording began),
    and how many were active at all in that time."""

    days: int
    average_daily: float | None
    active: int


@dataclass(frozen=True)
class ChatTime:
    """Each user's time in chats on a day they chatted, over the period."""

    user_days: int  # days someone chatted, one per person per day
    # Of those, the days since activity began to be recorded: the share of active days
    # with a chat compares these with `active_user_days`, which can't go back further.
    recorded_user_days: int
    active_user_days: int  # days someone used RealChat at all
    average_seconds: float | None
    median_seconds: float | None
    groups: dict[str, int]  # user-days by minutes in chats


@dataclass(frozen=True)
class Bucket:
    start: date  # the first India day in the bucket
    chat_user_days: int
    chat_seconds: int


@dataclass(frozen=True)
class Invites:
    used: int  # invite links used to start the bot in the period
    onboarded: int  # of those, invitees who have finished onboarding
    rewarded: int  # rewards settled in the period
    not_rewarded: int
    coins_paid: int


@dataclass(frozen=True)
class Engagement:
    period: str
    bucket_days: int
    buckets: list[Bucket]
    funnel: Funnel
    frequency: Frequency
    habit: Habit
    chat_time: ChatTime
    invites: Invites


async def engagement(
    session: AsyncSession, actor_user_id: int, period: Period, now: datetime
) -> Engagement:
    """The funnel, engagement, and invite figures for `period`, ending today (India).
    The view is audited."""
    window = Window.of(period, now)
    since = await session.scalar(select(func.min(UserActivityDay.day)))
    per_day = _chat_user_days(window, now)
    figures = Engagement(
        period=period.value,
        bucket_days=window.size,
        buckets=await _buckets(session, window, per_day),
        funnel=await _funnel(session, window),
        frequency=await _frequency(session, window, since),
        habit=await _habit(session, window.today, since),
        chat_time=await _chat_time(session, window, per_day, since),
        invites=await _invites(session, window),
    )
    session.add(audit(actor_user_id, "analytics_viewed", None, f"engagement {period.value}"))
    return figures


def _cohort(window: Window) -> Subquery:
    """The accounts that signed up in the window and still exist, with their sign-up day."""
    day = india_day(User.created_at)
    return (
        select(User.id.label("user_id"), day.label("day"))
        .where(window.covers(User.created_at), User.status != "deleted")
        .subquery()
    )


async def _funnel(session: AsyncSession, window: Window) -> Funnel:
    cohort = _cohort(window)
    onboarded = exists().where(
        Profile.user_id == cohort.c.user_id, Profile.onboarding_completed_at.is_not(None)
    )
    chatted = exists().where(ConversationParticipant.user_id == cohort.c.user_id)
    purchased = exists().where(
        StarsPayment.user_id == cohort.c.user_id, StarsPayment.status == "paid"
    )
    signed_up, onboarded_count, chatted_count, purchased_count = (
        await session.execute(
            select(
                func.count(),
                func.count().filter(onboarded),
                func.count().filter(chatted),
                func.count().filter(purchased),
            ).select_from(cohort)
        )
    ).one()
    return Funnel(int(signed_up), int(onboarded_count), int(chatted_count), int(purchased_count))


async def _frequency(session: AsyncSession, window: Window, since: date | None) -> Frequency:
    if since is None:
        empty_7 = FirstDays(0, {label: 0 for label, _, _ in DAYS_7}, None)
        empty_30 = FirstDays(0, {label: 0 for label, _, _ in DAYS_30}, None)
        cohort_size = await session.scalar(select(func.count()).select_from(_cohort(window)))
        return Frequency(
            None,
            int(cohort_size or 0),
            empty_7,
            empty_30,
            [Returned(days, 0, 0) for days in RETURN_DAYS],
        )
    cohort = _cohort(window)
    activity = UserActivityDay
    offset = activity.day - cohort.c.day

    def active_within(first: int, last: int) -> ColumnElement[int]:
        return func.count(activity.day).filter(offset >= first, offset <= last)

    per_user = (
        select(
            cohort.c.user_id,
            cohort.c.day,
            active_within(0, 6).label("first_7"),
            active_within(0, 29).label("first_30"),
            *(active_within(1, days).label(f"back_{days}") for days in RETURN_DAYS),
        )
        .select_from(cohort)
        .outerjoin(
            activity,
            and_(activity.user_id == cohort.c.user_id, activity.day >= cohort.c.day),
        )
        .where(cohort.c.day >= since)
        .group_by(cohort.c.user_id, cohort.c.day)
        .subquery()
    )
    today = window.today
    rows = (await session.execute(select(per_user))).all()
    not_measured = await session.scalar(
        select(func.count()).select_from(cohort).where(cohort.c.day < since)
    )

    def first_days(column: str, days: int, groups: tuple[tuple[str, int, int], ...]) -> FirstDays:
        # Only those whose first `days` days are over, today included.
        counted = [
            getattr(row, column) for row in rows if row.day + timedelta(days=days - 1) <= today
        ]
        return FirstDays(
            users=len(counted),
            groups={
                label: sum(1 for value in counted if low <= value <= high)
                for label, low, high in groups
            },
            average=sum(counted) / len(counted) if counted else None,
        )

    returned = []
    for days in RETURN_DAYS:
        eligible = [row for row in rows if row.day + timedelta(days=days) <= today]
        back = sum(1 for row in eligible if getattr(row, f"back_{days}") > 0)
        returned.append(Returned(days, len(eligible), back))
    return Frequency(
        measured_since=since,
        not_measured=int(not_measured or 0),
        first_7_days=first_days("first_7", 7, DAYS_7),
        first_30_days=first_days("first_30", 30, DAYS_30),
        returned=returned,
    )


async def _habit(session: AsyncSession, today: date, since: date | None) -> Habit:
    if since is None:
        return Habit(0, None, 0)
    first = max(today - timedelta(days=29), since)
    days = (today - first).days + 1
    user_days, active = (
        await session.execute(
            select(func.count(), func.count(func.distinct(UserActivityDay.user_id))).where(
                UserActivityDay.day >= first, UserActivityDay.day <= today
            )
        )
    ).one()
    return Habit(days, int(user_days) / days, int(active))


def _chat_user_days(window: Window, now: datetime) -> Subquery:
    """Each person's time in chats per India day, for chats started in the window."""
    day = india_day(Conversation.started_at)
    seconds = func.extract(
        "epoch", func.coalesce(Conversation.ended_at, now) - Conversation.started_at
    )
    return (
        select(
            ConversationParticipant.user_id.label("user_id"),
            day.label("day"),
            func.sum(seconds).label("seconds"),
        )
        .join(Conversation, Conversation.id == ConversationParticipant.conversation_id)
        .where(window.covers(Conversation.started_at))
        .group_by(ConversationParticipant.user_id, day)
        .subquery()
    )


async def _buckets(session: AsyncSession, window: Window, per_day: Subquery) -> list[Bucket]:
    rows = await session.execute(
        select(window.bucket(per_day.c.day), func.count(), func.sum(per_day.c.seconds)).group_by(
            literal_column("1")
        )
    )
    found = {row[0]: (int(row[1]), int(row[2] or 0)) for row in rows.all()}
    return [Bucket(start, *found.get(start, (0, 0))) for start in window.starts]


async def _chat_time(
    session: AsyncSession, window: Window, per_day: Subquery, since: date | None
) -> ChatTime:
    minutes = per_day.c.seconds / 60
    groups = [
        func.count().filter(minutes >= low, *(() if high is None else (minutes < high,)))
        for _, low, high in MINUTES
    ]
    recorded = func.count().filter(per_day.c.day >= since) if since is not None else literal(0)
    count, recorded_count, average, median, *grouped = (
        await session.execute(
            select(
                func.count(),
                recorded,
                func.avg(per_day.c.seconds),
                func.percentile_cont(0.5).within_group(per_day.c.seconds),
                *groups,
            ).select_from(per_day)
        )
    ).one()
    active_user_days = await session.scalar(
        select(func.count()).where(window.contains(UserActivityDay.day))
    )
    return ChatTime(
        user_days=int(count),
        recorded_user_days=int(recorded_count),
        active_user_days=int(active_user_days or 0),
        average_seconds=None if average is None else float(average),
        median_seconds=None if median is None else float(median),
        groups={label: int(value) for (label, _, _), value in zip(MINUTES, grouped, strict=True)},
    )


async def _invites(session: AsyncSession, window: Window) -> Invites:
    created = window.covers(Referral.created_at)
    settled = window.covers(Referral.settled_at)
    onboarded = exists().where(
        Profile.user_id == Referral.invitee_user_id, Profile.onboarding_completed_at.is_not(None)
    )
    used, onboarded_count, rewarded, not_rewarded = (
        await session.execute(
            select(
                func.count().filter(created),
                func.count().filter(created, onboarded),
                func.count().filter(settled, Referral.status == "rewarded"),
                func.count().filter(settled, Referral.status == "not_rewarded"),
            )
        )
    ).one()
    coins_paid = await session.scalar(
        select(func.coalesce(func.sum(CoinTransaction.amount), 0)).where(
            CoinTransaction.kind == "referral_reward",
            window.covers(CoinTransaction.created_at),
        )
    )
    return Invites(
        int(used), int(onboarded_count), int(rewarded), int(not_rewarded), int(coins_paid or 0)
    )
