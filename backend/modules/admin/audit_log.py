"""Reading the admin audit log in the admin panel (D-072).

Like the other services, these take an AsyncSession and leave committing to the
caller. The log is append-only (database triggers refuse changes), and nothing here
writes to it except the entry recording that it was read. Telegram ids are never
returned: people are shown by nickname and RealChat ID, only while lookup can find
their account.
"""

from dataclasses import dataclass
from datetime import date, datetime, time, timedelta

from sqlalchemy import and_, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased
from sqlalchemy.sql.elements import ColumnElement

from backend.modules.admin.models import AdminAuditEntry
from backend.modules.analytics.periods import ZONE
from backend.modules.moderation.lookup import USERID_PREFIX
from backend.modules.moderation.review import audit
from backend.modules.users import public_ids
from backend.modules.users.models import Profile, User

PAGE_SIZE = 50

# Entries that record someone looking at something, rather than changing it. The
# viewer leaves them out unless asked (owner decision).
VIEW_ACTIONS = (
    "report_viewed",
    "media_viewed",
    "account_looked_up",
    "account_viewed",
    "chats_listed",
    "chat_opened",
    "users_listed",
    "analytics_viewed",
    "audit_viewed",
)


@dataclass(frozen=True)
class Filters:
    """What to list. None means no filter on that field."""

    actor_user_id: int | None = None
    cli: bool = False  # only entries by the server CLI (no account)
    action: str | None = None
    target: str | None = None  # a RealChat ID, as typed
    from_day: date | None = None  # India dates, both included
    to_day: date | None = None
    views: bool = False  # include entries that only record a view
    before: int | None = None  # only entries older than this one (for "Load older")

    def describe(self) -> str:
        """The filters used, for the audit log (at most 300 characters)."""
        parts = [
            f"{name}={value}"
            for name, value in self.__dict__.items()
            if value not in (None, False) and name != "before"
        ]
        return ", ".join(parts)[:300]


@dataclass(frozen=True)
class Person:
    """Who acted, or was acted on."""

    id: int | None  # the internal id, for opening the account view; None for the CLI
    nickname: str | None  # None once the account is deleted, or before one is chosen
    public_id: str | None
    cli: bool  # the server CLI, which has no account
    deleted: bool  # the account has since been deleted
    findable: bool  # whether the account view can open it (the lookup rule)


@dataclass(frozen=True)
class Entry:
    id: int
    at: datetime
    action: str
    actor: Person
    target: Person | None
    setting_key: str | None
    old_value: str | None
    new_value: str | None
    reason: str | None


@dataclass(frozen=True)
class Page:
    entries: list[Entry]
    # Pass as `before` to load older entries; None when there are none.
    older: int | None


@dataclass(frozen=True)
class Actor:
    """Someone with entries, for the "who acted" filter."""

    id: int | None  # None for the server CLI
    nickname: str | None  # None once the account is deleted, or before one is chosen
    public_id: str | None
    cli: bool
    deleted: bool


def _day_start(day: date) -> datetime:
    return datetime.combine(day, time(), ZONE)


async def list_entries(session: AsyncSession, actor_user_id: int, filters: Filters) -> Page:
    """A page of the log, newest first, with the filters applied. The reading is
    audited, with the filters in the entry's reason."""
    actor_user, target_user = aliased(User), aliased(User)
    actor_profile, target_profile = aliased(Profile), aliased(Profile)

    def findable(user: type[User], profile: type[Profile]) -> ColumnElement[bool]:
        # The lookup rule (`lookup.FINDABLE`), for these aliases.
        return and_(user.status != "deleted", profile.onboarding_completed_at.is_not(None))

    conditions: list[ColumnElement[bool]] = []
    if filters.cli:
        conditions.append(AdminAuditEntry.actor_user_id.is_(None))
    elif filters.actor_user_id is not None:
        conditions.append(AdminAuditEntry.actor_user_id == filters.actor_user_id)
    if filters.action is not None:
        conditions.append(AdminAuditEntry.action == filters.action)
    elif not filters.views:
        conditions.append(AdminAuditEntry.action.not_in(VIEW_ACTIONS))
    if filters.target is not None:
        # As typed, or as the bot shows it (/userid_<id>), like account lookup.
        public_id = public_ids.normalize(USERID_PREFIX.sub("", filters.target.strip()))
        target_id = (
            None
            if public_id is None
            else select(Profile.user_id).where(Profile.public_id == public_id).scalar_subquery()
        )
        if target_id is None:
            return await _audited(session, actor_user_id, filters, Page([], None))
        conditions.append(AdminAuditEntry.target_user_id == target_id)
    if filters.from_day is not None:
        conditions.append(AdminAuditEntry.created_at >= _day_start(filters.from_day))
    if filters.to_day is not None:
        conditions.append(
            AdminAuditEntry.created_at < _day_start(filters.to_day + timedelta(days=1))
        )
    if filters.before is not None:
        conditions.append(AdminAuditEntry.id < filters.before)

    rows = (
        await session.execute(
            select(
                AdminAuditEntry,
                actor_profile.nickname,
                actor_profile.public_id,
                findable(actor_user, actor_profile),
                actor_user.status == "deleted",
                target_profile.nickname,
                target_profile.public_id,
                findable(target_user, target_profile),
                target_user.status == "deleted",
            )
            .outerjoin(actor_user, actor_user.id == AdminAuditEntry.actor_user_id)
            .outerjoin(actor_profile, actor_profile.user_id == actor_user.id)
            .outerjoin(target_user, target_user.id == AdminAuditEntry.target_user_id)
            .outerjoin(target_profile, target_profile.user_id == target_user.id)
            .where(*conditions)
            # By id: the order entries were written in.
            .order_by(AdminAuditEntry.id.desc())
            .limit(PAGE_SIZE + 1)
        )
    ).all()
    entries = [
        Entry(
            id=entry.id,
            at=entry.created_at,
            action=entry.action,
            actor=_person(
                entry.actor_user_id, actor_nickname, actor_public_id, actor_found, actor_gone
            ),
            target=None
            if entry.target_user_id is None
            else _person(
                entry.target_user_id, target_nickname, target_public_id, target_found, target_gone
            ),
            setting_key=entry.setting_key,
            old_value=entry.old_value,
            new_value=entry.new_value,
            reason=entry.reason,
        )
        for (
            entry,
            actor_nickname,
            actor_public_id,
            actor_found,
            actor_gone,
            target_nickname,
            target_public_id,
            target_found,
            target_gone,
        ) in rows[:PAGE_SIZE]
    ]
    older = entries[-1].id if len(rows) > PAGE_SIZE else None
    return await _audited(session, actor_user_id, filters, Page(entries, older))


def _person(
    user_id: int | None,
    nickname: str | None,
    public_id: str | None,
    found: bool | None,
    gone: bool | None,
) -> Person:
    if user_id is None:
        return Person(
            id=None, nickname=None, public_id=None, cli=True, deleted=False, findable=False
        )
    # A deleted account keeps an empty profile with a new RealChat ID: never shown.
    deleted = bool(gone)
    return Person(
        id=user_id,
        nickname=None if deleted else nickname,
        public_id=None if deleted else public_id,
        cli=False,
        deleted=deleted,
        findable=bool(found),
    )


async def _audited(session: AsyncSession, actor_user_id: int, filters: Filters, page: Page) -> Page:
    value = "older" if filters.before is not None else "newest"
    session.add(audit(actor_user_id, "audit_viewed", None, value, filters.describe() or None))
    return page


async def actors(session: AsyncSession) -> list[Actor]:
    """Everyone with entries in the log, by nickname, then the server CLI if it has any."""
    deleted = func.coalesce(User.status == "deleted", False)
    rows = await session.execute(
        select(AdminAuditEntry.actor_user_id, Profile.nickname, Profile.public_id, deleted)
        .outerjoin(User, User.id == AdminAuditEntry.actor_user_id)
        # Named until deleted: a deleted account keeps an empty profile with a new ID.
        .outerjoin(Profile, and_(Profile.user_id == User.id, User.status != "deleted"))
        .group_by(AdminAuditEntry.actor_user_id, Profile.nickname, Profile.public_id, deleted)
    )
    found = [
        Actor(
            id=user_id,
            nickname=nickname,
            public_id=public_id,
            cli=user_id is None,
            deleted=bool(gone),
        )
        for user_id, nickname, public_id, gone in rows.all()
    ]
    return sorted(found, key=lambda actor: (actor.cli, (actor.nickname or "\uffff").lower()))
