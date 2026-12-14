"""The audit log viewer in the admin panel (D-072)."""

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from backend.modules.admin.audit_log import PAGE_SIZE
from backend.modules.admin.models import AdminAuditEntry
from backend.modules.users import service as users
from backend.modules.users.models import Profile, User
from tests.support.moderation import ADMIN, ALICE, BOB, CAROL, MODERATOR, Panel
from tests.support.webapp import authorization

Sessions = async_sessionmaker[AsyncSession]
NOW = datetime(2026, 12, 4, 6, 30, tzinfo=UTC)  # noon India time


def _get(panel: Panel, path: str = "", as_user: int = ADMIN, **params: Any) -> Any:
    return panel.client.get(
        f"/api/moderation/audit{path}",
        params=params,
        headers=authorization(as_user, datetime.now(UTC)),
    )


async def _entry(
    sessions: Sessions,
    action: str,
    actor: int | None,
    target: int | None = None,
    at: datetime = NOW,
    **fields: Any,
) -> int:
    async with sessions() as session:
        entry = AdminAuditEntry(
            actor_user_id=actor, action=action, target_user_id=target, created_at=at, **fields
        )
        session.add(entry)
        await session.commit()
        return entry.id


def _actions(response: Any) -> list[str]:
    return [entry["action"] for entry in response.json()["entries"]]


async def _public_id(sessions: Sessions, user_id: int) -> str:
    async with sessions() as session:
        return (await users.get_profile(session, user_id)).public_id


async def test_only_admins_read_the_log(panel: Panel, people: dict[str, int]) -> None:
    for user in (MODERATOR, ALICE):
        assert _get(panel, as_user=user).status_code == 403
        assert _get(panel, "/actors", as_user=user).status_code == 403
    for params in ({"action": "nothing"}, {"before": 0}, {"actor": 0}, {"page": 1}):
        assert _get(panel, **params).status_code == 422
    # Read-only: there is nothing to write to.
    assert panel.client.post("/api/moderation/audit", json={}).status_code == 405


async def test_changes_are_listed_newest_first_and_views_on_request(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    admin, bob = people["admin"], people["bob"]
    await _entry(
        session_factory,
        "setting_changed",
        admin,
        setting_key="paid_match_coins",
        old_value="2",
        new_value="5",
        reason="Weekend promo",
    )
    await _entry(session_factory, "account_viewed", people["moderator"], bob, new_value="account 1")
    await _entry(
        session_factory,
        "account_warned",
        people["moderator"],
        bob,
        old_value="active",
        new_value="spam",
    )

    response = _get(panel)
    assert response.status_code == 200, response.text
    assert _actions(response) == ["account_warned", "setting_changed"]
    first = response.json()["entries"][1]
    assert (first["setting_key"], first["old_value"], first["new_value"], first["reason"]) == (
        "paid_match_coins",
        "2",
        "5",
        "Weekend promo",
    )
    # Views too: including this viewer's own reading just now.
    assert _actions(_get(panel, views=True)) == [
        "audit_viewed",
        "account_warned",
        "account_viewed",
        "setting_changed",
    ]
    # A single kind, a view included, without the switch.
    assert _actions(_get(panel, action="account_viewed")) == ["account_viewed"]


async def test_people_are_shown_by_nickname_and_realchat_id_only(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    await _entry(
        session_factory, "account_banned", people["admin"], people["bob"], new_value="spam"
    )
    await _entry(
        session_factory,
        "role_changed",
        None,
        people["moderator"],
        old_value="user",
        new_value="moderator",
    )
    await _entry(
        session_factory, "account_warned", people["moderator"], people["carol"], new_value="spam"
    )
    async with session_factory() as session:
        await users.delete_account(session, people["carol"], datetime.now(UTC))
        await session.commit()

    response = _get(panel)
    entries = response.json()["entries"]
    warned, role, banned = entries
    assert warned["actor"] == {
        "id": people["moderator"],
        "nickname": "Mod Max",
        "public_id": await _public_id(session_factory, people["moderator"]),
        "cli": False,
        "deleted": False,
        "findable": True,
    }
    # Carol deleted her account: unnamed, and her new RealChat ID is never shown.
    assert warned["target"] == {
        "id": people["carol"],
        "nickname": None,
        "public_id": None,
        "cli": False,
        "deleted": True,
        "findable": False,
    }
    assert role["actor"] == {
        "id": None,
        "nickname": None,
        "public_id": None,
        "cli": True,
        "deleted": False,
        "findable": False,
    }
    assert banned["target"]["nickname"] == "Moon Child"
    # No Telegram ids anywhere.
    for telegram_id in (ADMIN, MODERATOR, ALICE, BOB, CAROL):
        assert str(telegram_id) not in response.text


async def test_filters_by_who_acted_and_who_was_acted_on(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    admin, moderator, bob, alice = (people[name] for name in ("admin", "moderator", "bob", "alice"))
    await _entry(session_factory, "account_warned", moderator, bob, new_value="spam")
    await _entry(session_factory, "account_banned", admin, bob, new_value="spam")
    await _entry(session_factory, "account_warned", admin, alice, new_value="spam")
    await _entry(
        session_factory, "role_changed", None, moderator, old_value="user", new_value="moderator"
    )

    assert _actions(_get(panel, actor=admin)) == ["account_warned", "account_banned"]
    assert _actions(_get(panel, cli=True)) == ["role_changed"]
    bob_id = await _public_id(session_factory, bob)
    found = _get(panel, target=bob_id.upper())  # as typed, any letter case
    assert [entry["target"]["id"] for entry in found.json()["entries"]] == [bob, bob]
    assert _actions(_get(panel, target=f"/userid_{bob_id}", actor=admin)) == ["account_banned"]
    assert _actions(_get(panel, action="account_warned", actor=admin)) == ["account_warned"]
    # An ID that finds no one, or isn't one, lists nothing.
    assert _get(panel, target="zzzzzzz").json() == {"entries": [], "older": None}
    assert _get(panel, target="not an id!").json() == {"entries": [], "older": None}


async def test_dates_are_india_days(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    admin = people["admin"]
    # 23:59 and 00:01 India time, either side of midnight between 3 and 4 December.
    await _entry(
        session_factory,
        "account_warned",
        admin,
        at=datetime(2026, 12, 3, 18, 29, tzinfo=UTC),
        new_value="late",
    )
    await _entry(
        session_factory,
        "account_warned",
        admin,
        at=datetime(2026, 12, 3, 18, 31, tzinfo=UTC),
        new_value="early",
    )

    def values(**params: Any) -> list[str]:
        return [entry["new_value"] for entry in _get(panel, **params).json()["entries"]]

    assert values(from_day="2026-12-04") == ["early"]
    assert values(to_day="2026-12-03") == ["late"]
    assert values(from_day="2026-12-03", to_day="2026-12-04") == ["early", "late"]
    assert values(from_day="2026-12-05") == []


async def test_older_entries_load_page_by_page(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    admin = people["admin"]
    async with session_factory() as session:
        session.add_all(
            [
                AdminAuditEntry(
                    actor_user_id=admin,
                    action="account_warned",
                    new_value=str(n),
                    created_at=NOW + timedelta(seconds=n),
                )
                for n in range(PAGE_SIZE * 2 + 20)
            ]
        )
        await session.commit()

    pages = []
    before = None
    while True:
        params: dict[str, Any] = {} if before is None else {"before": before}
        page = _get(panel, **params).json()
        pages.append([int(entry["new_value"]) for entry in page["entries"]])
        before = page["older"]
        if before is None:
            break
    assert [len(found) for found in pages] == [PAGE_SIZE, PAGE_SIZE, 20]
    everything = [n for found in pages for n in found]
    assert everything == list(range(PAGE_SIZE * 2 + 19, -1, -1))


async def test_exactly_one_page_has_nothing_older(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    async with session_factory() as session:
        session.add_all(
            [
                AdminAuditEntry(actor_user_id=people["admin"], action="account_warned")
                for _ in range(PAGE_SIZE)
            ]
        )
        await session.commit()
    page = _get(panel).json()
    assert (len(page["entries"]), page["older"]) == (PAGE_SIZE, None)


async def test_reading_the_log_is_audited(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    first = await _entry(session_factory, "account_warned", people["admin"])
    assert _get(panel, actor=people["moderator"], views=True).status_code == 200
    assert _get(panel, before=first + 1).status_code == 200
    async with session_factory() as session:
        rows = (
            await session.execute(
                select(
                    AdminAuditEntry.actor_user_id, AdminAuditEntry.new_value, AdminAuditEntry.reason
                )
                .where(AdminAuditEntry.action == "audit_viewed")
                .order_by(AdminAuditEntry.id)
            )
        ).all()
    admin = people["admin"]
    assert [tuple(row) for row in rows] == [
        (admin, "newest", f"actor_user_id={people['moderator']}, views=True"),
        (admin, "older", None),
    ]


async def test_who_acted_lists_everyone_with_entries(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    await _entry(session_factory, "account_warned", people["moderator"])
    await _entry(session_factory, "account_banned", people["admin"])
    await _entry(session_factory, "role_changed", None)
    await _entry(session_factory, "account_warned", people["moderator"])
    # Carol was staff once and has since deleted her account.
    await _entry(session_factory, "account_warned", people["carol"])
    async with session_factory() as session:
        await users.delete_account(session, people["carol"], datetime.now(UTC))
        await session.commit()
    found = _get(panel, "/actors").json()
    assert [(actor["nickname"], actor["deleted"], actor["cli"]) for actor in found] == [
        ("Admin Ann", False, False),
        ("Mod Max", False, False),
        (None, True, False),
        (None, False, True),
    ]
    assert found[0]["id"] == people["admin"]
    assert found[2]["public_id"] is None  # never the deleted account's new ID


@pytest.mark.parametrize("action", ["report_viewed", "users_listed", "audit_viewed"])
async def test_every_view_kind_is_hidden_by_default(
    panel: Panel, people: dict[str, int], session_factory: Sessions, action: str
) -> None:
    await _entry(session_factory, action, people["admin"])
    assert _actions(_get(panel)) == []


async def test_an_admin_still_onboarding_is_named_not_deleted(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    async with session_factory() as session:
        await session.execute(
            update(Profile)
            .where(Profile.user_id == people["admin"])
            .values(onboarding_completed_at=None)
        )
        await session.commit()
    await _entry(session_factory, "account_warned", people["admin"], new_value="spam")
    actor = _get(panel).json()["entries"][0]["actor"]
    # Named, but lookup can't open an account that hasn't finished onboarding.
    assert (actor["nickname"], actor["deleted"], actor["findable"]) == ("Admin Ann", False, False)


async def _delete(sessions: Sessions, user_id: int, at: datetime) -> None:
    async with sessions() as session:
        await users.delete_account(session, user_id, at)
        await session.commit()


async def _come_back(sessions: Sessions, user_id: int, nickname: str) -> None:
    """The person returns and onboards again: a new profile, under a new RealChat ID."""
    async with sessions() as session:
        await session.execute(update(User).where(User.id == user_id).values(status="active"))
        await session.execute(
            update(Profile)
            .where(Profile.user_id == user_id)
            .values(
                nickname=nickname,
                age_at_entry=25,
                age_entered_on=NOW.date(),
                gender="female",
                country_code="IN",
                onboarding_completed_at=NOW + timedelta(hours=1),
            )
        )
        await session.commit()


async def test_a_deleted_restricted_account_is_never_named(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    # Bob was banned, then deleted his account: it stays banned (so deleting can't
    # escape the ban), with an empty profile under a new RealChat ID.
    bob = people["bob"]
    await _entry(
        session_factory,
        "account_banned",
        people["admin"],
        bob,
        at=NOW - timedelta(days=1),
        new_value="spam",
    )
    async with session_factory() as session:
        await session.execute(update(User).where(User.id == bob).values(status="banned"))
        await session.commit()
    await _delete(session_factory, bob, NOW)
    response = _get(panel)
    target = response.json()["entries"][0]["target"]
    assert (target["nickname"], target["public_id"], target["deleted"], target["findable"]) == (
        None,
        None,
        True,
        False,
    )
    assert await _public_id(session_factory, bob) not in response.text


async def test_an_entry_from_before_a_deletion_stays_unnamed_after_a_return(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    bob = people["bob"]
    await _delete(session_factory, bob, NOW)
    async with session_factory() as session:
        # Dated by the database's clock (D-075), so the entries are placed around it.
        deleted_at = await session.scalar(select(User.deleted_at).where(User.id == bob))
    assert deleted_at is not None
    await _entry(
        session_factory,
        "account_warned",
        people["admin"],
        bob,
        at=deleted_at - timedelta(days=1),
        new_value="before",
    )
    await _come_back(session_factory, bob, "New Bob")
    await _entry(
        session_factory,
        "account_warned",
        people["admin"],
        bob,
        at=deleted_at + timedelta(hours=2),
        new_value="after",
    )
    entries = _get(panel).json()["entries"]
    named = {entry["new_value"]: entry["target"] for entry in entries}
    # The old action is never tied to who the account is now.
    assert (
        named["before"]["nickname"],
        named["before"]["deleted"],
        named["before"]["findable"],
    ) == (
        None,
        True,
        False,
    )
    assert (named["after"]["nickname"], named["after"]["deleted"], named["after"]["findable"]) == (
        "New Bob",
        False,
        True,
    )


async def test_who_acted_names_a_returned_account_but_not_a_deleted_one(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    moderator, carol = people["moderator"], people["carol"]
    await _entry(session_factory, "account_warned", moderator, at=NOW - timedelta(days=1))
    await _entry(session_factory, "account_warned", carol, at=NOW - timedelta(days=1))
    async with session_factory() as session:
        await session.execute(update(User).where(User.id == carol).values(status="suspended"))
        await session.commit()
    await _delete(session_factory, carol, NOW)  # stays suspended
    await _delete(session_factory, moderator, NOW)
    await _come_back(session_factory, moderator, "Back Again")
    found = {actor["id"]: actor for actor in _get(panel, "/actors").json()}
    assert (found[carol]["nickname"], found[carol]["public_id"], found[carol]["deleted"]) == (
        None,
        None,
        True,
    )
    assert (found[moderator]["nickname"], found[moderator]["deleted"]) == ("Back Again", False)


async def test_reading_who_acted_is_audited(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    assert _get(panel, "/actors").status_code == 200
    async with session_factory() as session:
        rows = (
            await session.execute(
                select(AdminAuditEntry.actor_user_id, AdminAuditEntry.new_value).where(
                    AdminAuditEntry.action == "audit_viewed"
                )
            )
        ).all()
    assert [tuple(row) for row in rows] == [(people["admin"], "actors")]
