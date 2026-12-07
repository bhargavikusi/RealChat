"""Admin settings in the admin panel (D-072), through the same rules as the bot (D-035)."""

import asyncio
from datetime import UTC, datetime
from typing import Any

import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from backend.modules.admin import service
from backend.modules.admin.models import AdminAuditEntry
from backend.modules.admin.settings import GROUPS, SPECS, SettingKey, load_values
from backend.modules.users import service as users
from backend.modules.users.models import Profile, User
from tests.support.db import wait_until_blocked
from tests.support.moderation import ADMIN, ALICE, MODERATOR, Panel, make_person
from tests.support.webapp import authorization

Sessions = async_sessionmaker[AsyncSession]
KEY = SettingKey.PAID_MATCH_COINS  # default 2, from 1 to 1,000


def _get(panel: Panel, path: str = "", as_user: int = ADMIN) -> Any:
    return panel.client.get(
        f"/api/moderation/settings{path}", headers=authorization(as_user, datetime.now(UTC))
    )


def _post(panel: Panel, key: str, body: dict[str, Any], as_user: int = ADMIN) -> Any:
    return panel.client.post(
        f"/api/moderation/settings/{key}",
        json=body,
        headers=authorization(as_user, datetime.now(UTC)),
    )


async def _value(sessions: Sessions, key: SettingKey = KEY) -> int:
    async with sessions() as session:
        return (await load_values(session))[key]


async def _audit(sessions: Sessions) -> list[tuple[Any, ...]]:
    async with sessions() as session:
        rows = await session.execute(
            select(
                AdminAuditEntry.actor_user_id,
                AdminAuditEntry.setting_key,
                AdminAuditEntry.old_value,
                AdminAuditEntry.new_value,
                AdminAuditEntry.reason,
            )
            .where(AdminAuditEntry.action == "setting_changed")
            .order_by(AdminAuditEntry.id)
        )
        return [tuple(row) for row in rows.all()]


def test_every_setting_is_in_exactly_one_group() -> None:
    listed = [key for _, keys in GROUPS for key in keys]
    assert sorted(listed) == sorted(SPECS)
    assert len(listed) == len(set(listed))


async def test_only_admins_see_and_change_settings(panel: Panel, people: dict[str, int]) -> None:
    for user in (MODERATOR, ALICE):
        assert _get(panel, as_user=user).status_code == 403
        assert _get(panel, f"/{KEY.value}/history", as_user=user).status_code == 403
        assert _post(panel, KEY.value, {"value": 3, "expected": 2}, as_user=user).status_code == 403
    assert _get(panel, "/no_such_setting/history").status_code == 422
    assert _post(panel, "no_such_setting", {"value": 3, "expected": 2}).status_code == 422


async def test_settings_are_listed_by_group_with_their_values(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    async with session_factory() as session:
        await service.change_setting(session, people["admin"], KEY, 5)
        await session.commit()
    response = _get(panel)
    assert response.status_code == 200, response.text
    listed = response.json()
    assert [item["key"] for item in listed] == [key.value for _, keys in GROUPS for key in keys]
    found = {item["key"]: item for item in listed}
    assert found[KEY.value] == {
        "key": KEY.value,
        "group": "Paid features",
        "label": SPECS[KEY].label,
        "unit": SPECS[KEY].unit,
        "note": SPECS[KEY].note,
        "switch": False,
        "value": 5,
        "default": SPECS[KEY].default,
        "minimum": 1,
        "maximum": 1_000,
    }
    assert found[SettingKey.DAILY_REWARD_ON.value]["switch"] is True


async def test_a_change_is_validated_applied_and_audited(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    response = _post(panel, KEY.value, {"value": 4, "expected": 2, "reason": "  Weekend promo  "})
    assert response.status_code == 200, response.text
    assert response.json() == {"old": 2, "value": 4}
    assert await _value(session_factory) == 4
    # Without a reason; and an unchanged value is not logged.
    assert _post(panel, KEY.value, {"value": 3, "expected": 4, "reason": ""}).status_code == 200
    assert _post(panel, KEY.value, {"value": 3, "expected": 3}).status_code == 200
    admin = people["admin"]
    assert await _audit(session_factory) == [
        (admin, KEY.value, "2", "4", "Weekend promo"),
        (admin, KEY.value, "4", "3", None),
    ]


@pytest.mark.parametrize(
    "body",
    [
        {"value": 0, "expected": 2},  # below the range
        {"value": 1_001, "expected": 2},  # above it
        {"value": "3", "expected": 2},  # not a number
        {"value": 3.0, "expected": 2},
        {"value": 3},  # without the value seen
        {"value": 3, "expected": 2, "reason": "x" * 301},
        {"value": 3, "expected": 2, "extra": 1},
    ],
)
async def test_invalid_changes_are_refused(
    panel: Panel, people: dict[str, int], session_factory: Sessions, body: dict[str, Any]
) -> None:
    assert _post(panel, KEY.value, body).status_code == 422
    assert await _value(session_factory) == 2
    assert await _audit(session_factory) == []


async def test_a_change_made_meanwhile_is_not_overwritten(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    # Another admin, in the bot, changed it after this page was loaded.
    async with session_factory() as session:
        await service.change_setting(session, people["admin"], KEY, 7)
        await session.commit()
    response = _post(panel, KEY.value, {"value": 4, "expected": 2})
    assert response.status_code == 409
    assert response.json() == {"error": "changed"}
    assert await _value(session_factory) == 7


async def test_concurrent_changes_from_the_same_value_apply_once(
    people: dict[str, int], session_factory: Sessions
) -> None:
    admin = people["admin"]
    async with session_factory() as first:
        await service.change_setting(first, admin, KEY, 4, expected=2)

        async def second() -> None:
            async with session_factory() as session:
                await service.change_setting(session, admin, KEY, 9, expected=2)

        task = asyncio.create_task(second())
        await wait_until_blocked(session_factory)
        assert not task.done()  # waits for the first change's lock on the setting
        await first.commit()
        with pytest.raises(service.SettingChangedError):
            await task
    assert await _value(session_factory) == 4
    assert [row[2:4] for row in await _audit(session_factory)] == [("2", "4")]


async def test_a_revoked_admin_cannot_change_a_setting(
    people: dict[str, int], session_factory: Sessions
) -> None:
    async with session_factory() as session:
        await service.set_role(session, ADMIN, "user")
        await session.commit()
    async with session_factory() as session:
        with pytest.raises(service.NotAdminError):
            await service.change_setting(session, people["admin"], KEY, 4, expected=2)
    assert await _value(session_factory) == 2


async def test_the_history_matches_the_audit_log(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    async with session_factory() as session:
        # From the bot (no reason), then from the panel.
        await service.change_setting(session, people["admin"], KEY, 3)
        await session.commit()
    assert (
        _post(panel, KEY.value, {"value": 6, "expected": 3, "reason": "Testing prices"}).status_code
        == 200
    )
    async with session_factory() as session:
        # Another setting's change isn't listed.
        await service.change_setting(session, people["admin"], SettingKey.VIP_DAYS, 90)
        await session.commit()

    history = _get(panel, f"/{KEY.value}/history").json()
    assert [
        (item["nickname"], item["old_value"], item["new_value"], item["reason"]) for item in history
    ] == [("Admin Ann", "3", "6", "Testing prices"), ("Admin Ann", "2", "3", None)]
    async with session_factory() as session:
        times = (
            await session.scalars(
                select(AdminAuditEntry.created_at)
                .where(AdminAuditEntry.setting_key == KEY.value)
                .order_by(AdminAuditEntry.id.desc())
            )
        ).all()
    assert [datetime.fromisoformat(item["at"]) for item in history] == list(times)


async def test_a_deleted_admin_is_unnamed_in_the_history(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    former = await make_person(session_factory, 7103, "Old Admin", "admin")
    async with session_factory() as session:
        await service.change_setting(session, former, KEY, 3)
        await session.commit()
    async with session_factory() as session:
        await users.delete_account(session, former, datetime.now(UTC))
        await session.commit()
    history = _get(panel, f"/{KEY.value}/history").json()
    assert [(item["nickname"], item["deleted"], item["new_value"]) for item in history] == [
        (None, True, "3")
    ]


async def test_the_history_shows_the_latest_50(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    async with session_factory() as session:
        for value in range(3, 63):
            await service.change_setting(session, people["admin"], KEY, value)
        await session.commit()
    history = _get(panel, f"/{KEY.value}/history").json()
    assert len(history) == service.HISTORY_LIMIT == 50
    assert history[0]["new_value"] == "62"


async def test_the_history_follows_the_order_of_writing(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    # A change that waited for the setting's lock is written last, although its
    # transaction (and so its `created_at`) started first.
    async with session_factory() as session:
        started = datetime.now(UTC)
        for old, new, at in (("2", "3", started), ("3", "4", started.replace(year=2000))):
            session.add(
                AdminAuditEntry(
                    actor_user_id=people["admin"],
                    action="setting_changed",
                    setting_key=KEY.value,
                    old_value=old,
                    new_value=new,
                    created_at=at,
                )
            )
        await session.commit()
    history = _get(panel, f"/{KEY.value}/history").json()
    assert [item["new_value"] for item in history] == ["4", "3"]


async def test_an_admin_without_a_nickname_is_not_shown_as_deleted(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    async with session_factory() as session:
        await session.execute(
            update(Profile)
            .where(Profile.user_id == people["admin"])
            # Still onboarding, before choosing a nickname.
            .values(nickname=None, onboarding_completed_at=None)
        )
        await service.change_setting(session, people["admin"], KEY, 3)
        await session.commit()
    history = _get(panel, f"/{KEY.value}/history").json()
    assert [(item["nickname"], item["deleted"]) for item in history] == [(None, False)]


async def test_an_admin_still_onboarding_is_named_in_the_history(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    async with session_factory() as session:
        await session.execute(
            update(Profile)
            .where(Profile.user_id == people["admin"])
            .values(onboarding_completed_at=None)
        )
        await service.change_setting(session, people["admin"], KEY, 3)
        await session.commit()
    history = _get(panel, f"/{KEY.value}/history").json()
    assert [item["nickname"] for item in history] == ["Admin Ann"]


async def test_an_admin_deleted_while_restricted_is_unnamed_in_the_history(
    panel: Panel, people: dict[str, int], session_factory: Sessions
) -> None:
    former = await make_person(session_factory, 7104, "Banned Admin", "admin")
    async with session_factory() as session:
        await service.change_setting(session, former, KEY, 3)
        await session.commit()
    async with session_factory() as session:
        await session.execute(update(User).where(User.id == former).values(status="banned"))
        await session.commit()
    async with session_factory() as session:
        # Deleting keeps the ban; the profile is replaced by an empty one.
        await users.delete_account(session, former, datetime.now(UTC))
        await session.commit()
    history = _get(panel, f"/{KEY.value}/history").json()
    assert [(item["nickname"], item["deleted"]) for item in history] == [(None, True)]
