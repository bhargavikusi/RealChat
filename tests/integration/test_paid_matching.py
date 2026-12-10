"""Paid matching with a chosen gender (D-050)."""

import asyncio
import time
from datetime import UTC, datetime, timedelta

import pytest
from aiogram.methods import SendPhoto
from redis.asyncio import Redis
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from apps.bot import chat as ch
from apps.bot import onboarding as ob
from apps.bot.endings import MEET_PROMPT, RANDOM_BUTTON, PaidSearchAction
from apps.bot.keyboards import NEW_CHAT, main_keyboard
from apps.bot.legal import CONTINUE_BUTTON as CONTINUE
from backend.config.settings import BotSettings
from backend.modules.admin import service as admin
from backend.modules.admin.models import AppSetting
from backend.modules.admin.settings import SettingKey
from backend.modules.chat import service as chat_service
from backend.modules.chat.models import Conversation
from backend.modules.coins import service as coins
from backend.modules.coins.models import CoinHold, CoinTransaction
from backend.modules.matching import history
from backend.modules.matching.queue import Search, SearchQueue
from backend.modules.users.models import Profile, User
from tests.support.chat import TERMS, USER_ID, Chat
from tests.support.db import finished_searches, wait_until_blocked
from tests.support.world import World, onboarded_world, text_of

Sessions = async_sessionmaker[AsyncSession]
CARL_ID = 7171
MEN = "👨 Men · 2 coins"
WOMEN = "👩 Women · 2 coins"


async def onboard_as(chat: Chat, gender: str) -> None:
    assert await chat.send("/start") == TERMS
    assert await chat.send(CONTINUE) == ob.PROMPTS["nickname"]
    assert await chat.send(f"User {chat.user_id}") == ob.PROMPTS["age"]
    assert await chat.send("30") == ob.PROMPTS["gender"]
    assert await chat.press(gender) == ob.PROMPTS["country"]
    assert await chat.send("india") == ob.COUNTRY_PICK
    assert await chat.press("India") == ob.PROMPTS["city"]
    assert await chat.press("Skip") == ob.PROMPTS["photo"]
    assert await chat.press("Skip") == ob.ONBOARDING_COMPLETE


@pytest.fixture
async def world(bot_settings: BotSettings, redis: Redis, session_factory: Sessions) -> World:
    # Alice and Bob are women; both start with the 10-coin welcome bonus.
    return await onboarded_world(bot_settings, redis, session_factory)


@pytest.fixture
async def carl(bot_settings: BotSettings, redis: Redis, session_factory: Sessions) -> Chat:
    chat = Chat(bot_settings, redis, session_factory, user_id=CARL_ID)
    await onboard_as(chat, "Male")
    return chat


async def choose(chat: Chat, button: str) -> str:
    assert await chat.send(NEW_CHAT) == MEET_PROMPT
    return await chat.press(button)


async def balance(sessions: Sessions, telegram_id: int) -> coins.Balance:
    async with sessions() as session:
        user_id = await session.scalar(select(User.id).where(User.telegram_user_id == telegram_id))
        assert user_id is not None
        return await coins.balance(session, user_id)


async def open_chats(sessions: Sessions) -> int:
    async with sessions() as session:
        rows = await session.execute(select(Conversation).where(Conversation.ended_at.is_(None)))
        return len(rows.all())


async def paid_entries(sessions: Sessions) -> list[int]:
    async with sessions() as session:
        rows = await session.execute(
            select(CoinTransaction.amount).where(CoinTransaction.kind == "paid_match")
        )
        return list(rows.scalars())


# --- Starting a paid search ------------------------------------------------------------


async def test_the_menu_offers_paid_chats_at_the_set_price(
    world: World, session_factory: Sessions
) -> None:
    async with session_factory() as session:
        session.add(AppSetting(key=SettingKey.PAID_MATCH_COINS.value, value=5))
        await session.commit()
    assert await world.alice.send(NEW_CHAT) == MEET_PROMPT
    assert list(world.alice.session.last_buttons()) == [
        RANDOM_BUTTON,
        "👨 Men · 5 coins",
        "👩 Women · 5 coins",
        "🧑 Other genders · 5 coins",
    ]


async def test_a_paid_search_holds_the_price(world: World, session_factory: Sessions) -> None:
    reply = await choose(world.alice, MEN)
    assert reply == ch.SEARCHING_FOR.format(who="a man", price="2 coins")
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 2)


async def test_not_enough_coins_starts_nothing(world: World, session_factory: Sessions) -> None:
    async with session_factory() as session:
        await admin.adjust_coins(session, USER_ID, -9, "test")
        await session.commit()
    reply = await choose(world.alice, MEN)
    assert reply == ch.NOT_ENOUGH_COINS.format(price="2 coins", available="1 coin")
    assert await world.queue.current(await world.user_id(USER_ID)) is None
    assert (await balance(session_factory, USER_ID)).held == 0


async def test_a_second_tap_keeps_one_search_and_one_hold(
    world: World, session_factory: Sessions
) -> None:
    await choose(world.alice, MEN)
    assert await choose(world.alice, MEN) == ch.ALREADY_SEARCHING
    assert await choose(world.alice, RANDOM_BUTTON) == ch.ALREADY_SEARCHING
    assert (await balance(session_factory, USER_ID)).held == 2


async def test_an_unknown_choice_does_nothing(world: World, session_factory: Sessions) -> None:
    await world.alice.press_data(PaidSearchAction(wants="robots").pack())
    assert await world.queue.current(await world.user_id(USER_ID)) is None


# --- Matching --------------------------------------------------------------------------


async def test_a_paid_search_meets_a_fitting_free_searcher_and_only_the_payer_pays(
    world: World, carl: Chat, session_factory: Sessions
) -> None:
    await choose(world.alice, MEN)
    assert await choose(carl, RANDOM_BUTTON) == ch.SEARCHING
    await world.tick()
    assert await open_chats(session_factory) == 1
    assert await paid_entries(session_factory) == [-2]
    assert await balance(session_factory, USER_ID) == coins.Balance(8, 0)
    assert await balance(session_factory, CARL_ID) == coins.Balance(10, 0)
    cards = [m for m in world.worker.requests if isinstance(m, SendPhoto)]
    to_alice = next(m for m in cards if int(m.chat_id) == USER_ID)
    to_carl = next(m for m in cards if int(m.chat_id) == CARL_ID)
    assert text_of(to_alice).startswith(f"{ch.MATCHED}\n{ch.COINS_USED.format(coins='2 coins')}")
    assert "coins" not in text_of(to_carl).split("\n\n")[0]  # Carl never learns who paid


async def test_a_paid_search_never_meets_the_wrong_gender(
    world: World, carl: Chat, session_factory: Sessions
) -> None:
    await choose(world.alice, MEN)
    await choose(world.bob, RANDOM_BUTTON)  # a woman
    await world.tick()
    assert await open_chats(session_factory) == 0
    await choose(carl, RANDOM_BUTTON)
    await world.tick()
    assert await open_chats(session_factory) == 1
    assert await balance(session_factory, USER_ID) == coins.Balance(8, 0)


async def test_each_must_fit_the_others_choice(
    world: World, carl: Chat, session_factory: Sessions
) -> None:
    await choose(world.alice, MEN)  # Alice, a woman, wants a man
    await choose(carl, "👨 Men · 2 coins")  # Carl, a man, also wants a man
    await world.tick()
    assert await open_chats(session_factory) == 0


async def test_when_both_chose_both_pay(
    world: World, carl: Chat, session_factory: Sessions
) -> None:
    await choose(world.alice, MEN)
    await choose(carl, WOMEN)
    await world.tick()
    assert await open_chats(session_factory) == 1
    assert sorted(await paid_entries(session_factory)) == [-2, -2]


# --- Coins back when there is no match -------------------------------------------------


async def test_cancelling_returns_the_coins(world: World, session_factory: Sessions) -> None:
    await choose(world.alice, MEN)
    assert await world.alice.press(ch.CANCEL_BUTTON) == f"{ch.SEARCH_CANCELLED} {ch.COINS_RETURNED}"
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)
    assert await finished_searches(session_factory) == [("cancelled", True)]


async def test_a_failed_search_record_still_returns_the_coins(
    world: World, session_factory: Sessions, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Analytics never stop a refund or a message (D-072).
    def fail(*args: object) -> None:
        raise RuntimeError("simulated database failure")

    monkeypatch.setattr(history, "record", fail)
    await choose(world.alice, MEN)
    assert await world.alice.press(ch.CANCEL_BUTTON) == f"{ch.SEARCH_CANCELLED} {ch.COINS_RETURNED}"
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)
    assert await finished_searches(session_factory) == []


async def test_a_search_that_finds_no_one_returns_the_coins(
    world: World, session_factory: Sessions
) -> None:
    await choose(world.alice, MEN)
    await world.matcher.tick(datetime.now(UTC) + timedelta(minutes=3))
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)
    expired = [text_of(m) for m in world.worker.sent_to(USER_ID)]
    assert f"{ch.NO_ONE_FOUND} {ch.COINS_RETURNED}\n\n{MEET_PROMPT}" in expired


async def test_a_searcher_who_is_no_longer_eligible_gets_the_coins_back(
    world: World, session_factory: Sessions
) -> None:
    await choose(world.alice, MEN)
    async with session_factory() as session:
        await session.execute(
            update(User).where(User.telegram_user_id == USER_ID).values(status="suspended")
        )
        await session.commit()
    await world.tick()
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)


async def test_no_match_is_made_if_the_coins_cannot_be_taken(
    world: World, carl: Chat, session_factory: Sessions
) -> None:
    await choose(world.alice, MEN)
    async with session_factory() as session:  # the hold was released meanwhile
        hold = (await session.execute(select(CoinHold))).scalar_one()
        await coins.release(session, hold.id, datetime.now(UTC))
        await session.commit()
    await choose(carl, RANDOM_BUTTON)
    await world.tick()
    assert await open_chats(session_factory) == 0
    assert await paid_entries(session_factory) == []
    # Alice's search ended; Carl is still searching.
    assert await world.queue.current(await world.user_id(USER_ID)) is None
    assert await world.queue.current(await world.user_id(CARL_ID)) is not None


async def test_stale_holds_are_released(world: World, session_factory: Sessions) -> None:
    alice = await world.user_id(USER_ID)
    async with session_factory() as session:  # held, but its search never started
        await coins.hold(session, alice, 2, "paid_match", "search:orphan")
        await session.commit()
    await world.matcher.tick(datetime.now(UTC) + timedelta(minutes=5))
    assert (await balance(session_factory, USER_ID)).held == 2  # not stale yet
    await world.matcher.tick(datetime.now(UTC) + timedelta(minutes=13))
    assert (await balance(session_factory, USER_ID)).held == 0


async def test_free_matching_is_unchanged(world: World, session_factory: Sessions) -> None:
    await choose(world.alice, RANDOM_BUTTON)
    await choose(world.bob, RANDOM_BUTTON)
    await world.tick()
    assert await open_chats(session_factory) == 1
    assert await paid_entries(session_factory) == []  # both free


# --- Review follow-ups -----------------------------------------------------------------


async def test_buttons_sent_before_paid_chats_still_work(world: World) -> None:
    # The random-chat button's data as it was before paid chats existed.
    assert await world.alice.press_data_reply("search:start:") == ch.SEARCHING


async def test_a_paid_tap_during_a_free_search_explains_and_holds_nothing(
    world: World, session_factory: Sessions
) -> None:
    await choose(world.alice, RANDOM_BUTTON)
    assert await choose(world.alice, MEN) == ch.ALREADY_SEARCHING_FREE
    assert (await balance(session_factory, USER_ID)).held == 0


async def test_a_repeat_paid_tap_says_already_searching_even_with_no_coins_left(
    world: World, session_factory: Sessions
) -> None:
    async with session_factory() as session:
        await admin.adjust_coins(session, USER_ID, -8, "test")  # 2 left
        await session.commit()
    await choose(world.alice, MEN)  # holds the last 2
    assert await choose(world.alice, MEN) == ch.ALREADY_SEARCHING


async def test_the_wording_fits_a_one_coin_price(world: World, session_factory: Sessions) -> None:
    async with session_factory() as session:
        session.add(AppSetting(key=SettingKey.PAID_MATCH_COINS.value, value=1))
        await session.commit()
    reply = await choose(world.alice, "👨 Men · 1 coin")
    assert reply == ch.SEARCHING_FOR.format(who="a man", price="1 coin")
    assert "1 coin will be held" in reply


async def test_a_partner_whose_gender_changed_is_not_charged_for(
    world: World, carl: Chat, session_factory: Sessions, monkeypatch: pytest.MonkeyPatch
) -> None:
    await choose(world.alice, MEN)
    await choose(carl, RANDOM_BUTTON)
    carl_id = await world.user_id(CARL_ID)
    async with session_factory() as session:  # Carl's gender changes after it was read
        await session.execute(
            update(Profile).where(Profile.user_id == carl_id).values(gender="female")
        )
        await session.commit()
    real = chat_service.genders

    async def stale(
        session: AsyncSession, user_ids: object, *, lock: bool = False
    ) -> dict[int, str]:
        found = await real(session, user_ids, lock=lock)  # type: ignore[arg-type]
        return found if lock else {**found, carl_id: "male"}

    monkeypatch.setattr(chat_service, "genders", stale)
    await world.tick()
    assert await open_chats(session_factory) == 0
    assert await paid_entries(session_factory) == []
    # Both are still searching, Alice's coins still held for her search.
    assert await world.queue.current_search(await world.user_id(USER_ID)) is not None
    assert await world.queue.current_search(carl_id) is not None
    assert (await balance(session_factory, USER_ID)).held == 2


async def test_a_choice_that_changed_is_checked_again(
    world: World, session_factory: Sessions, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Alice's search is for a man, but the matcher read it as a free one; Bob is a woman.
    await choose(world.alice, MEN)
    await choose(world.bob, RANDOM_BUTTON)
    alice_id = await world.user_id(USER_ID)
    real = world.queue.searches

    async def stale(user_ids: list[int]) -> dict[int, Search]:
        found = await real(user_ids)
        if alice_id in found:
            found[alice_id] = Search(found[alice_id].token, None)
        return found

    monkeypatch.setattr(world.matcher._queue, "searches", stale)
    await world.tick()
    assert await open_chats(session_factory) == 0
    assert await paid_entries(session_factory) == []


async def test_coins_returned_by_the_safety_sweep_are_still_reported(
    world: World, session_factory: Sessions
) -> None:
    await choose(world.alice, MEN)
    now = datetime.now(UTC)
    async with session_factory() as session:  # the sweep got there first
        await coins.release_stale(session, "paid_match", now + timedelta(seconds=1), now)
        await session.commit()
    await world.matcher.tick(now + timedelta(minutes=3))
    expired = [text_of(m) for m in world.worker.sent_to(USER_ID)]
    assert f"{ch.NO_ONE_FOUND} {ch.COINS_RETURNED}\n\n{MEET_PROMPT}" in expired


async def test_a_gender_change_in_progress_is_waited_for(
    world: World, carl: Chat, session_factory: Sessions
) -> None:
    await choose(world.alice, MEN)
    await choose(carl, RANDOM_BUTTON)
    carl_id = await world.user_id(CARL_ID)
    async with session_factory() as changing:
        # A gender change locks the profile for update, then saves the new gender.
        await changing.execute(select(Profile).where(Profile.user_id == carl_id).with_for_update())
        await changing.execute(
            update(Profile).where(Profile.user_id == carl_id).values(gender="female")
        )
        ticking = asyncio.create_task(world.tick())
        await wait_until_blocked(session_factory)  # the match waits for the change
        await changing.commit()
        await ticking
    assert await open_chats(session_factory) == 0
    assert await paid_entries(session_factory) == []


# --- A search that can't go back in the queue after a failed match (#124) --------------


def refuse_match(monkeypatch: pytest.MonkeyPatch, before: object) -> None:
    """The database refuses the match, after `before` ran while both searches were held."""

    async def refused(session: AsyncSession, first: int, second: int) -> int:
        await before()  # type: ignore[operator]
        raise IntegrityError("insert", {}, Exception("simulated unique violation"))

    monkeypatch.setattr(chat_service, "start_conversation", refused)


def fail_database(monkeypatch: pytest.MonkeyPatch, before: object) -> None:
    """The database fails while the match is checked, after `before` ran."""
    real = chat_service.eligible_for_matching

    async def failing(*args: object, lock: bool = False, **kwargs: object) -> set[int]:
        if lock:
            await before()  # type: ignore[operator]
            raise ConnectionError("simulated database outage")
        return await real(*args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(chat_service, "eligible_for_matching", failing)


def cancels(world: World, user_id: int) -> object:
    """The user's Cancel while the matcher holds the search. Straight to the queue: the
    bot's handler would wait for the user row the match has locked, which in this single
    event loop never comes free."""

    async def cancel() -> None:
        search_id = await world.queue.current_search(user_id)
        assert await world.queue.cancel(user_id, str(search_id)) is None

    return cancel


async def stopped_messages(world: World, telegram_id: int) -> list[str]:
    return [
        text_of(m)
        for m in world.worker.sent_to(telegram_id)
        if ch.SEARCH_CANCELLED in text_of(m) or ch.SEARCH_STOPPED in text_of(m)
    ]


async def hold_states(sessions: Sessions) -> list[str]:
    async with sessions() as session:
        return list((await session.execute(select(CoinHold.status))).scalars())


async def test_a_paid_search_cancelled_during_a_refused_match_gets_its_coins_back_at_once(
    world: World, carl: Chat, session_factory: Sessions, monkeypatch: pytest.MonkeyPatch
) -> None:
    await choose(world.alice, MEN)
    await choose(carl, RANDOM_BUTTON)
    refuse_match(monkeypatch, cancels(world, await world.user_id(USER_ID)))
    await world.tick()
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)
    assert await hold_states(session_factory) == ["released"]
    assert await paid_entries(session_factory) == []
    assert await stopped_messages(world, USER_ID) == [f"{ch.SEARCH_CANCELLED} {ch.COINS_RETURNED}"]
    told = world.worker.sent_to(USER_ID)[-1]
    assert told.reply_markup == main_keyboard()
    assert ("cancelled", True) in await finished_searches(session_factory)
    # Carl goes back in the queue and hears nothing.
    assert await world.queue.current_search(await world.user_id(CARL_ID)) is not None
    assert await stopped_messages(world, CARL_ID) == []

    # Later ticks and the stale-hold sweep change nothing more.
    monkeypatch.undo()
    await world.matcher.tick(datetime.now(UTC) + timedelta(minutes=30))
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)
    assert await stopped_messages(world, USER_ID) == [f"{ch.SEARCH_CANCELLED} {ch.COINS_RETURNED}"]


async def test_a_paid_search_cancelled_during_a_database_failure_gets_its_coins_back(
    world: World, carl: Chat, session_factory: Sessions, monkeypatch: pytest.MonkeyPatch
) -> None:
    await choose(world.alice, MEN)
    await choose(carl, RANDOM_BUTTON)
    alice_cancels = cancels(world, await world.user_id(USER_ID))
    fail_database(monkeypatch, alice_cancels)
    with pytest.raises(ConnectionError):
        await world.tick()
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)
    assert await hold_states(session_factory) == ["released"]
    assert await stopped_messages(world, USER_ID) == [f"{ch.SEARCH_CANCELLED} {ch.COINS_RETURNED}"]
    assert await world.queue.current_search(await world.user_id(CARL_ID)) is not None


async def test_a_paid_claim_that_ran_out_gets_its_coins_back_and_the_menu(
    world: World,
    carl: Chat,
    session_factory: Sessions,
    redis: Redis,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await choose(world.alice, MEN)
    await choose(carl, RANDOM_BUTTON)
    alice = await world.user_id(USER_ID)

    async def claim_runs_out() -> None:
        await redis.delete(f"match:search:{alice}")

    refuse_match(monkeypatch, claim_runs_out)
    await world.tick()
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)
    assert await stopped_messages(world, USER_ID) == [
        f"{ch.SEARCH_STOPPED} {ch.COINS_RETURNED}\n\n{MEET_PROMPT}"
    ]
    assert ("ended", True) in await finished_searches(session_factory)


async def test_a_free_claim_that_ran_out_is_told_its_search_ended(
    world: World, carl: Chat, redis: Redis, monkeypatch: pytest.MonkeyPatch
) -> None:
    await choose(world.alice, RANDOM_BUTTON)
    await choose(carl, RANDOM_BUTTON)
    alice = await world.user_id(USER_ID)

    async def claim_runs_out() -> None:
        await redis.delete(f"match:search:{alice}")

    refuse_match(monkeypatch, claim_runs_out)
    await world.tick()
    assert await stopped_messages(world, USER_ID) == [f"{ch.SEARCH_STOPPED}\n\n{MEET_PROMPT}"]


async def test_a_free_search_cancelled_during_a_refused_match_gets_no_second_answer(
    world: World, carl: Chat, monkeypatch: pytest.MonkeyPatch
) -> None:
    await choose(world.alice, RANDOM_BUTTON)
    await choose(carl, RANDOM_BUTTON)
    alice_cancels = cancels(world, await world.user_id(USER_ID))
    refuse_match(monkeypatch, alice_cancels)
    await world.tick()
    assert await stopped_messages(world, USER_ID) == []


async def test_a_new_search_started_after_the_claim_ran_out_is_left_alone(
    world: World,
    carl: Chat,
    session_factory: Sessions,
    redis: Redis,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await choose(world.alice, MEN)
    await choose(carl, RANDOM_BUTTON)
    alice = await world.user_id(USER_ID)

    async def claim_runs_out_and_alice_searches_again() -> None:
        await redis.delete(f"match:search:{alice}")
        await world.queue.start(alice, time.time(), "abcd-female")

    refuse_match(monkeypatch, claim_runs_out_and_alice_searches_again)
    await world.tick()
    # The first search's coins are back; the new search runs on, unannounced.
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)
    assert await stopped_messages(world, USER_ID) == []
    assert await world.queue.current_search(alice) == "abcd-female"


async def test_a_concurrent_stale_hold_sweep_returns_the_coins_only_once(
    world: World, carl: Chat, session_factory: Sessions, monkeypatch: pytest.MonkeyPatch
) -> None:
    await choose(world.alice, MEN)
    await choose(carl, RANDOM_BUTTON)
    alice_cancels = cancels(world, await world.user_id(USER_ID))
    swept_at = datetime.now(UTC) + timedelta(hours=1)
    async with session_factory() as sweeping:
        # The sweep has released the hold but not committed yet when the matcher
        # tries to release it too.
        assert await coins.release_stale(sweeping, "paid_match", swept_at, swept_at) == 1
        refuse_match(monkeypatch, alice_cancels)
        ticking = asyncio.create_task(world.tick())
        await wait_until_blocked(session_factory)  # the matcher's release waits
        await sweeping.commit()
        await ticking
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)
    async with session_factory() as session:
        hold = (await session.execute(select(CoinHold))).scalar_one()
    assert (hold.status, hold.settled_at) == ("released", swept_at)  # settled by the sweep
    assert await paid_entries(session_factory) == []
    # Still reported as returned: they are back, whoever returned them.
    assert await stopped_messages(world, USER_ID) == [f"{ch.SEARCH_CANCELLED} {ch.COINS_RETURNED}"]


async def test_a_release_that_fails_during_a_database_failure_is_left_to_the_sweep(
    world: World, carl: Chat, session_factory: Sessions, monkeypatch: pytest.MonkeyPatch
) -> None:
    await choose(world.alice, MEN)
    await choose(carl, RANDOM_BUTTON)
    cancel = cancels(world, await world.user_id(USER_ID))

    async def alice_cancels() -> None:
        await cancel()  # type: ignore[operator]

        async def failing_release(*args: object) -> bool:
            raise ConnectionError("simulated release failure")

        monkeypatch.setattr(coins, "release", failing_release)

    fail_database(monkeypatch, alice_cancels)
    with pytest.raises(ConnectionError, match="outage"):  # the original failure
        await world.tick()
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 2)  # still held
    assert await stopped_messages(world, USER_ID) == [ch.SEARCH_CANCELLED]  # no coins promised

    monkeypatch.undo()
    await world.matcher.tick(datetime.now(UTC) + timedelta(minutes=13))
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)  # the sweep's


async def test_a_failed_message_never_stops_the_matcher(
    world: World, carl: Chat, session_factory: Sessions, monkeypatch: pytest.MonkeyPatch
) -> None:
    await choose(world.alice, MEN)
    await choose(carl, RANDOM_BUTTON)
    alice_cancels = cancels(world, await world.user_id(USER_ID))

    async def unreachable(*args: object) -> None:
        raise RuntimeError("simulated Telegram failure")

    refuse_match(monkeypatch, alice_cancels)
    monkeypatch.setattr(world.matcher._notifier, "search_stopped", unreachable)
    await world.tick()
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)
    # The matcher went on: Carl is back in the queue.
    assert await world.queue.current_search(await world.user_id(CARL_ID)) is not None


async def test_an_unreadable_search_state_never_hides_a_database_failure(
    world: World, carl: Chat, session_factory: Sessions, monkeypatch: pytest.MonkeyPatch
) -> None:
    await choose(world.alice, MEN)
    await choose(carl, RANDOM_BUTTON)
    cancel = cancels(world, await world.user_id(USER_ID))

    async def alice_cancels_then_redis_fails() -> None:
        await cancel()  # type: ignore[operator]

        async def unreadable(*args: object) -> str | None:
            raise RedisConnectionError("simulated Redis failure")

        monkeypatch.setattr(SearchQueue, "current", unreadable)

    fail_database(monkeypatch, alice_cancels_then_redis_fails)
    with pytest.raises(ConnectionError, match="database outage"):  # the original failure
        await world.tick()
    # Alice's search is over either way: her coins are back, recorded as ended, and as
    # it's unknown whether she cancelled or searches again, she is told nothing.
    assert await balance(session_factory, USER_ID) == coins.Balance(10, 0)
    assert ("ended", True) in await finished_searches(session_factory)
    assert await stopped_messages(world, USER_ID) == []
    # Carl was still put back.
    monkeypatch.undo()  # this check reads the queue too
    assert await world.queue.current_search(await world.user_id(CARL_ID)) is not None
