"""Background worker: matching, idle chats, Private mode, retention, and direct messages.

Run with: uv run python -m apps.worker.main

It uses the bot's configuration, because it sends Telegram messages (match
announcements, ended searches, and idle-chat warnings and endings). Only one matcher
runs at a time, even with several workers, thanks to a Redis lock; idle chats are
locked row by row in PostgreSQL, so each is warned and ended once (D-027, D-032,
D-039). Jobs that call Telegram or can run long have loops of their own, so they never
hold up matching: ending Private mode sessions whose chat ended or that reached the
time limit, and telling both users (D-047); deleting Private mode messages from
Telegram; deleting expired chat messages and direct messages (D-046, D-057) and expired
profile visits (D-053) about once a day; and failing direct messages left pending by an
interrupted Send, releasing their held coins (D-057); and settling chat requests that
were not answered in time or were interrupted, telling the users (D-058); and firing or
refunding activity alerts, telling the buyers (D-059); and sending daily reward
reminders that are due (D-060); and retrying refunds of Stars payments still owed
(D-061); and sending what moderation actions owe people and lifting suspensions that
have ended, and alerting moderators and admins to urgent reports and the day's open
reports (D-071).
"""

import asyncio
import logging
import signal
from collections.abc import Awaitable, Callable
from contextlib import suppress
from datetime import UTC, datetime

from apps.bot.activity_alerts import AlertNotices
from apps.bot.avatars import Avatars
from apps.bot.chat import ChatNotifier
from apps.bot.chat_requests import RequestNotices
from apps.bot.main import create_bot
from apps.bot.moderation import ModerationNotices, StaffAlerts
from apps.bot.payments import RefundRetries
from apps.bot.private import PrivateModeNotifier, TelegramDeletions
from apps.bot.reminders import ReminderMessages
from backend.config.settings import load_bot_settings
from backend.core.logging import configure_logging, exception_summary
from backend.core.redis import create_redis
from backend.database.engine import create_engine, create_session_factory
from backend.modules.activity_alerts.service import AlertJobs
from backend.modules.admin.settings import RuntimeSettings
from backend.modules.analytics.growth import ActivityRetention
from backend.modules.chat.idle import IdleChats
from backend.modules.chat.private import PrivateModeJob
from backend.modules.chat.retention import ChatRetention
from backend.modules.chat_requests.service import RequestJobs
from backend.modules.direct_messages.service import PendingSweep
from backend.modules.matching.history import SearchRetention
from backend.modules.matching.matcher import Matcher
from backend.modules.people.visits import VisitRetention
from backend.modules.reminders.service import ReminderJob
from backend.modules.users.terms import TERMS_VERSION

logger = logging.getLogger(__name__)

TICK_SECONDS = 1.0
# The retention job does its work once a day; this is only how often it checks.
RETENTION_CHECK_SECONDS = 60.0
DELETIONS_SECONDS = 1.0
PRIVATE_MODE_SECONDS = 1.0
# Direct messages left pending by an interrupted Send (D-057).
PENDING_SWEEP_SECONDS = 60.0
# Expiring chat requests and busy senders' time to switch (D-058).
CHAT_REQUESTS_SECONDS = 5.0
# Firing and refunding activity alerts (D-059).
ACTIVITY_ALERTS_SECONDS = 5.0
# Daily reward reminders that are due (D-060).
REMINDERS_SECONDS = 60.0
# Refunds of Stars payments still owed (D-061); each has its own retry time.
REFUNDS_SECONDS = 60.0
# Moderation notices and ended suspensions (D-071).
MODERATION_SECONDS = 5.0

Job = Callable[[datetime], Awaitable[object]]


async def _repeat(jobs: tuple[tuple[str, Job], ...], every: float, stop: asyncio.Event) -> None:
    """Run `jobs` in turn every `every` seconds until `stop` is set. A failed job is
    logged and the next round runs as usual."""
    while not stop.is_set():
        for name, job in jobs:
            try:
                await job(datetime.now(UTC))
            except Exception as exc:
                logger.error(f"{name} tick failed", extra=exception_summary(exc))
        with suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), timeout=every)


async def run_jobs(
    main: tuple[tuple[str, Job], ...],
    separate: tuple[tuple[str, Job, float], ...],
    stop: asyncio.Event,
) -> None:
    """Run `main` in turn every tick, and each of `separate` in a loop of its own at its
    own interval, until `stop` is set. A slow separate job never holds up the main
    loop (they share only the database)."""
    loops = [
        asyncio.create_task(_repeat(((name, job),), every, stop)) for name, job, every in separate
    ]
    try:
        await _repeat(main, TICK_SECONDS, stop)
    finally:
        # Each of their batches commits on its own, so stopping midway loses nothing.
        for task in loops:
            task.cancel()
        for task in loops:
            with suppress(asyncio.CancelledError):
                await task


async def run() -> None:
    settings = load_bot_settings()
    configure_logging(settings.log_level)
    redis = create_redis(settings.redis_url.get_secret_value())
    engine = create_engine(settings.database_url.get_secret_value())
    sessions = create_session_factory(engine)
    bot = create_bot(settings)
    runtime_settings = RuntimeSettings()
    notifier = ChatNotifier(bot, sessions, Avatars(redis))
    matcher = Matcher(redis, sessions, runtime_settings, notifier, TERMS_VERSION)
    idle_chats = IdleChats(sessions, runtime_settings, notifier)
    retention = ChatRetention(redis, sessions, runtime_settings)
    visit_retention = VisitRetention(redis, sessions, runtime_settings)
    activity_retention = ActivityRetention(redis, sessions)
    search_retention = SearchRetention(redis, sessions)
    pending_messages = PendingSweep(sessions)
    chat_requests = RequestJobs(sessions, runtime_settings, RequestNotices(bot, sessions))
    activity_alerts = AlertJobs(
        sessions, runtime_settings, AlertNotices(bot, sessions, runtime_settings)
    )
    reminders = ReminderJob(sessions, runtime_settings, ReminderMessages(bot), TERMS_VERSION)
    private_mode = PrivateModeJob(sessions, runtime_settings, PrivateModeNotifier(bot, sessions))
    deletions = TelegramDeletions(bot, sessions)
    refunds = RefundRetries(bot, sessions)
    moderation = ModerationNotices(bot, sessions, settings)
    staff_alerts = StaffAlerts(bot, sessions, settings, runtime_settings)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        # Not available on every platform (e.g. Windows); asyncio.run still stops on
        # Ctrl+C there, just without the clean shutdown message.
        with suppress(NotImplementedError):
            loop.add_signal_handler(signum, stop.set)
    try:
        logger.info("worker starting")
        await run_jobs(
            (("matcher", matcher.tick), ("idle chats", idle_chats.tick)),
            (
                ("private mode", private_mode.tick, PRIVATE_MODE_SECONDS),
                ("private mode deletions", deletions.tick, DELETIONS_SECONDS),
                ("chat retention", retention.tick, RETENTION_CHECK_SECONDS),
                ("visit retention", visit_retention.tick, RETENTION_CHECK_SECONDS),
                ("activity retention", activity_retention.tick, RETENTION_CHECK_SECONDS),
                ("search retention", search_retention.tick, RETENTION_CHECK_SECONDS),
                ("pending direct messages", pending_messages.tick, PENDING_SWEEP_SECONDS),
                ("chat requests", chat_requests.tick, CHAT_REQUESTS_SECONDS),
                ("activity alerts", activity_alerts.tick, ACTIVITY_ALERTS_SECONDS),
                ("daily reward reminders", reminders.tick, REMINDERS_SECONDS),
                ("payment refunds", refunds.tick, REFUNDS_SECONDS),
                ("moderation", moderation.tick, MODERATION_SECONDS),
                ("staff alerts", staff_alerts.tick, MODERATION_SECONDS),
            ),
            stop,
        )
        logger.info("worker stopped")
    finally:
        await bot.session.close()
        await engine.dispose()
        await redis.aclose()


if __name__ == "__main__":
    asyncio.run(run())
