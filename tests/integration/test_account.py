"""Account deletion and the access gate for restricted users (D-016, D-025, D-026)."""

from datetime import UTC, datetime, timedelta

import pytest
from aiogram.types import PhotoSize
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from apps.bot import account as ac
from apps.bot import onboarding as ob
from apps.bot import profile as pr
from apps.bot.legal import CONTINUE_BUTTON as CONTINUE
from apps.bot.menu import HELP_TEXT
from apps.bot.payments import vip_date
from backend.modules.users import service
from backend.modules.users.models import Profile, ProfileChange, TermsAcceptance, User
from backend.modules.users.terms import TERMS_VERSION
from tests.support.chat import (
    TERMS,
    UPDATED_TERMS_PARTS,
    USER_ID,
    Chat,
    complete_onboarding,
    complete_required_steps,
    load_profile,
)
from tests.support.telegram import message_update

Sessions = async_sessionmaker[AsyncSession]
NOW = datetime(2026, 11, 2, 9, 30, tzinfo=UTC)


async def _user(sessions: Sessions, telegram_id: int = USER_ID) -> User:
    async with sessions() as session:
        user = (
            await session.execute(select(User).where(User.telegram_user_id == telegram_id))
        ).scalar_one()
        return user


async def _set_status(sessions: Sessions, status: str) -> None:
    async with sessions() as session:
        await session.execute(
            update(User).where(User.telegram_user_id == USER_ID).values(status=status)
        )
        await session.commit()


async def _count(sessions: Sessions, model: type[ProfileChange] | type[TermsAcceptance]) -> int:
    async with sessions() as session:
        return await session.scalar(select(func.count()).select_from(model)) or 0


# --- Service ---------------------------------------------------------------------------


@pytest.fixture
async def full_user_id(session_factory: Sessions) -> int:
    """A user with every profile field set, accepted terms, and a change history row."""
    async with session_factory() as session:
        user = await service.get_or_create_user(session, USER_ID)
        profile = await service.get_profile(session, user.id)
        service.set_nickname(profile, "Night Owl")
        service.set_age(profile, 24, minimum_age=18, today=NOW.date())
        service.set_gender(profile, "female")
        service.set_country(profile, "IN")
        service.set_city(profile, "Hyderabad")
        service.set_bio(profile, "Night walks")
        service.set_photo(profile, "AgAC-photo")
        profile.onboarding_completed_at = NOW
        await service.accept_terms(session, user.id, TERMS_VERSION)
        session.add(
            ProfileChange(
                user_id=user.id,
                field="gender",
                old_value="male",
                new_value="female",
                changed_at=NOW,
            )
        )
        await session.commit()
        return user.id


async def _database_now(sessions: Sessions) -> datetime:
    async with sessions() as session:
        found: datetime | None = await session.scalar(select(func.clock_timestamp()))
        assert found is not None
        return found


async def test_delete_account_erases_personal_data_and_keeps_a_minimal_record(
    session_factory: Sessions, full_user_id: int
) -> None:
    before = await _database_now(session_factory)
    async with session_factory() as session:
        await service.delete_account(session, full_user_id, NOW)
        await session.commit()
    after = await _database_now(session_factory)

    async with session_factory() as session:
        profile = await service.get_profile(session, full_user_id)
    erased = (
        profile.nickname,
        profile.age_at_entry,
        profile.age_entered_on,
        profile.gender,
        profile.country_code,
        profile.city,
        profile.bio,
        profile.photo_file_id,
        profile.onboarding_completed_at,
    )
    assert erased == (None,) * len(erased)
    assert profile.visibility == "visible"
    assert await _count(session_factory, ProfileChange) == 0
    assert await _count(session_factory, TermsAcceptance) == 0

    user = await _user(session_factory)
    assert (user.id, user.status) == (full_user_id, "deleted")
    # Dated by the database's clock, not the `now` passed in (D-075).
    assert user.deleted_at is not None and before <= user.deleted_at <= after


async def test_deleting_a_restricted_account_keeps_the_restriction(
    session_factory: Sessions, full_user_id: int
) -> None:
    await _set_status(session_factory, "banned")

    async with session_factory() as session:
        await service.delete_account(session, full_user_id, NOW)
        await session.commit()

    user = await _user(session_factory)
    assert (user.status, user.deleted_at is not None) == ("banned", True)
    assert (await load_profile(session_factory)).nickname is None


async def test_accepting_terms_reactivates_only_a_deleted_account(
    session_factory: Sessions, full_user_id: int
) -> None:
    async with session_factory() as session:
        await service.delete_account(session, full_user_id, NOW)
        await service.accept_terms(session, full_user_id, TERMS_VERSION)
        await session.commit()
    assert (await _user(session_factory)).status == "active"

    await _set_status(session_factory, "banned")
    async with session_factory() as session:
        await service.accept_terms(session, full_user_id, TERMS_VERSION)
        await session.commit()
    assert (await _user(session_factory)).status == "banned"


# --- Bot: deletion ---------------------------------------------------------------------


async def _open_delete_confirmation(chat: Chat) -> None:
    await chat.send("/profile")
    assert await chat.press(ac.ADVANCED_SETTINGS) == ac.ADVANCED_SETTINGS_TEXT
    assert await chat.press(ac.DELETE_BUTTON) == ac.DELETE_CONFIRM.format(coins="10 coins", vip="")


async def test_delete_account_from_the_profile_and_start_again(
    chat: Chat, session_factory: Sessions
) -> None:
    await complete_onboarding(chat)
    await _open_delete_confirmation(chat)
    assert list(chat.session.last_buttons()) == [ac.KEEP_BUTTON]

    assert await chat.send(ac.CONFIRM_WORD) == ac.DELETED
    assert (await load_profile(session_factory)).nickname is None
    assert (await _user(session_factory)).status == "deleted"
    assert await _count(session_factory, TermsAcceptance) == 0

    # A returning user starts a fresh onboarding, terms included.
    await complete_required_steps(chat)
    assert (await _user(session_factory)).status == "active"
    assert (await load_profile(session_factory)).nickname == "Night Owl"


async def test_cancelled_or_superseded_confirmations_delete_nothing(
    chat: Chat, session_factory: Sessions
) -> None:
    await complete_onboarding(chat)
    await _open_delete_confirmation(chat)
    first_cancel = chat.session.last_buttons()[ac.KEEP_BUTTON]

    # Asking again replaces the first request.
    await chat.press_data(ac.AccountAction(action="delete").pack())
    await chat.press_data(first_cancel)
    assert chat.session.callback_answers()[-1] == ac.EXPIRED

    assert await chat.press(ac.KEEP_BUTTON) == ac.KEPT
    # Cancelled: the word no longer deletes anything.
    await chat.send(ac.CONFIRM_WORD)

    assert (await load_profile(session_factory)).nickname == "Night Owl"
    assert (await _user(session_factory)).status == "active"


async def test_old_buttons_cannot_delete_without_the_current_terms(
    chat: Chat, session_factory: Sessions, monkeypatch: pytest.MonkeyPatch
) -> None:
    await complete_onboarding(chat)
    await chat.send("/profile")
    settings = chat.session.last_buttons()[ac.ADVANCED_SETTINGS]
    await chat.press(ac.ADVANCED_SETTINGS)
    delete = chat.session.last_buttons()[ac.DELETE_BUTTON]
    await chat.press(ac.DELETE_BUTTON)

    monkeypatch.setattr(ob, "TERMS_VERSION", "draft-99")  # the terms change
    sent = len(chat.session.sent_texts())
    await chat.send(ac.CONFIRM_WORD)
    assert (
        chat.session.sent_texts()[sent:] == UPDATED_TERMS_PARTS
    )  # the update notice, nothing else
    for data in (settings, delete):
        sent = len(chat.session.sent_texts())
        await chat.press_data(data)
        assert chat.session.sent_texts()[sent:] == UPDATED_TERMS_PARTS

    assert (await load_profile(session_factory)).nickname == "Night Owl"
    assert (await _user(session_factory)).status == "active"


@pytest.mark.parametrize("reply", ["delete", "Delete", " DELETE", "DELETE.", "yes"])
async def test_any_other_reply_keeps_the_account(
    chat: Chat, session_factory: Sessions, reply: str
) -> None:
    await complete_onboarding(chat)
    await _open_delete_confirmation(chat)
    assert await chat.send(reply) == ac.NOT_CONFIRMED
    # The request is over: the word alone now deletes nothing.
    await chat.send(ac.CONFIRM_WORD)
    assert (await _user(session_factory)).status == "active"
    assert (await load_profile(session_factory)).nickname == "Night Owl"


async def test_a_photo_reply_keeps_the_account(chat: Chat, session_factory: Sessions) -> None:
    await complete_onboarding(chat)
    await _open_delete_confirmation(chat)
    assert await chat.send_photo("photo-1") == ac.NOT_CONFIRMED
    assert (await _user(session_factory)).status == "active"


async def test_an_old_one_tap_confirm_button_has_expired(
    chat: Chat, session_factory: Sessions
) -> None:
    await complete_onboarding(chat)
    await _open_delete_confirmation(chat)
    await chat.press_data(ac.AccountAction(action="confirm", request="0123abcd").pack())
    assert chat.session.callback_answers()[-1] == ac.EXPIRED
    assert (await _user(session_factory)).status == "active"


async def test_the_warning_shows_vip_days_left(chat: Chat, session_factory: Sessions) -> None:
    await complete_onboarding(chat)
    until = datetime.now(UTC) + timedelta(days=41, hours=3)
    async with session_factory() as session:
        await session.execute(
            update(User).where(User.telegram_user_id == USER_ID).values(vip_until=until)
        )
        await session.commit()
    await chat.send("/profile")
    await chat.press(ac.ADVANCED_SETTINGS)
    assert await chat.press(ac.DELETE_BUTTON) == ac.DELETE_CONFIRM.format(
        coins="10 coins", vip=ac.VIP_LOST.format(days="42 days", until=vip_date(until))
    )


def test_vip_days_left_counts_a_part_day() -> None:
    now = datetime(2026, 11, 19, tzinfo=UTC)
    assert ac.vip_days_left(now + timedelta(days=2), now) == 2
    assert ac.vip_days_left(now + timedelta(days=2, seconds=1), now) == 3
    assert ac.vip_days_left(now + timedelta(seconds=1), now) == 1


# --- Bot: access gate ------------------------------------------------------------------


@pytest.mark.parametrize("status", ["suspended", "banned"])
async def test_restricted_users_are_stopped_but_keep_help_and_deletion(
    chat: Chat, session_factory: Sessions, status: str
) -> None:
    await complete_onboarding(chat)
    await chat.send("/profile")
    await chat.press(pr.BUTTON_LABELS[pr.ProfileField.NICKNAME])  # an edit in progress
    await _set_status(session_factory, status)
    notice = ac.restriction_notice(status)

    assert await chat.send("Moon Child") == notice
    assert await chat.send("/profile") == notice
    assert await chat.send("/start") == notice
    for data in (
        pr.EditField(field=pr.ProfileField.BIO).pack(),
        ac.AccountAction(action="settings").pack(),
    ):
        sent = len(chat.session.sent_texts())
        await chat.press_data(data)
        assert chat.session.sent_texts()[sent:] == [notice]  # a new notice, nothing else
    assert (await load_profile(session_factory)).nickname == "Night Owl"

    assert await chat.send("/help") == HELP_TEXT
    # In a caption too, as the command filter reads it.
    await chat.send_content(
        photo=[PhotoSize(file_id="photo-3", file_unique_id="h", width=90, height=90)],
        caption="/help",
    )
    assert chat.last() == HELP_TEXT
    assert await chat.send("/help@RealChatTestBot") == HELP_TEXT
    assert await chat.send("/help@SomeOtherBot") == notice

    # The notice offers deletion, which erases the profile but keeps the restriction.
    await chat.send("/profile")
    assert await chat.press(ac.DELETE_BUTTON) == ac.DELETE_CONFIRM.format(coins="10 coins", vip="")
    # While the warning waits, commands are still stopped; a reply gets through. A photo
    # ends the request, like any other reply.
    assert await chat.send("/vip") == notice
    # A command in a caption is still a command.
    await chat.send_content(
        photo=[PhotoSize(file_id="photo-2", file_unique_id="p", width=90, height=90)],
        caption="/vip",
    )
    assert chat.last() == notice
    assert await chat.send_photo("photo-1") == ac.NOT_CONFIRMED
    await chat.send("/profile")
    await chat.press(ac.DELETE_BUTTON)
    assert await chat.send(ac.CONFIRM_WORD) == ac.DELETED_RESTRICTED
    assert (await load_profile(session_factory)).nickname is None
    assert (await _user(session_factory)).status == status

    # Starting again is not possible while restricted.
    assert await chat.send("/start") == notice


async def test_unrestricted_users_are_not_affected(chat: Chat) -> None:
    assert await chat.send("/start") == TERMS
    assert await chat.send(CONTINUE) == ob.PROMPTS["nickname"]


async def test_restricted_users_get_no_notice_in_groups(
    chat: Chat, session_factory: Sessions
) -> None:
    await complete_onboarding(chat)
    await _set_status(session_factory, "banned")
    before = len(chat.session.sent_texts())

    await chat.dispatcher.feed_update(
        chat.bot, message_update(9401, USER_ID, "/profile", chat_type="group")
    )

    assert len(chat.session.sent_texts()) == before


async def test_profile_rows_are_never_duplicated_by_deletion(
    chat: Chat, session_factory: Sessions
) -> None:
    await complete_onboarding(chat)
    await _open_delete_confirmation(chat)
    await chat.send(ac.CONFIRM_WORD)

    async with session_factory() as session:
        assert await session.scalar(select(func.count()).select_from(Profile)) == 1
