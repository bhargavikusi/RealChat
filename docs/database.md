# Database

PostgreSQL is the source of truth for durable state. The schema changes only through Alembic migrations in `migrations/versions/`. The application never creates or alters tables at startup. Models are in `backend/modules/*/models.py`, and each model module must be imported in `backend/database/models.py` so that migrations can see it.

All timestamps are `timestamptz` and stored in UTC. Constraint names follow the convention in `backend/database/engine.py`, for example `ck_profiles_gender` and `uq_users_telegram_user_id`.

## Tables

### `users`

There is one row per Telegram account.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | Internal primary key. Other tables reference this, never the Telegram ID. |
| `telegram_user_id` | bigint, unique | Telegram's stable numeric user ID. Usernames change and are never used as keys. |
| `status` | varchar(16) | One of `active`, `suspended`, `banned`, `deleted`. Defaults to `active`. A constraint requires `deleted_at` whenever the status is `deleted`. `suspended` and `banned` are set by moderation actions (D-071). |
| `created_at` | timestamptz | |
| `last_active_at` | timestamptz | When the user last used RealChat (D-051): updated by the bot for each private-chat update from an active account, at most once a minute. RealChat activity only, never Telegram online status. Set from the database's clock (D-075). |
| `deleted_at` | timestamptz, nullable | When the user last deleted their account (D-016). Kept if they return. Set from the database's clock once the account row is locked, since it is compared with times the database sets (D-075). |
| `vip_until` | timestamptz, nullable | VIP lasts until this time (D-062). The user is VIP while it is in the future, so expiry needs no job. A VIP pass sets it to the later of now and its current value, plus the pass's days. A refunded pass sets it to what the user's other standing passes give, never later than it was (D-065). Cleared on account deletion. |
| `ghost_mode` | boolean | Ghost mode (D-064), default true: while the user is VIP and it is on, opening a profile card records no visit. Set to true by a payment that starts a new VIP period and on account deletion; changed by the user only while VIP. |
| `coin_history_after_id` | bigint, nullable | Set at account deletion to the account's latest coin ledger entry, or 0 if it had none (not a real entry id): `/coins` lists only later entries, so a returning user sees a fresh history (D-055). NULL for accounts never deleted since this was added; those see their whole history. |
| `role` | varchar(16) | One of `user` (default), `moderator`, `admin` (D-034). Changed only by the admin CLI, except that account deletion resets it to `user`. |
| `suspended_until` | timestamptz, nullable | When a suspension ends by itself (D-071). Set only while the status is `suspended`, enforced by a constraint. A partial index on it where the status is `suspended` serves the worker's search for ended suspensions. NULL while suspended means the suspension lasts until lifted, as for suspensions set by hand before moderation tools. Kept on account deletion, like the status. |

### `profiles`

There is one row per user. The primary key is also a foreign key to `users.id`, with `ON DELETE CASCADE`. Fields stay NULL until the user provides them.

| Column | Type | Rule |
|---|---|---|
| `public_id` | varchar(7), unique | The RealChat ID on the card (D-054): 7 random characters from `abcdefghjkmnpqrstuvwxyz23456789`. Set when the profile row is created; a drawn ID that is taken is drawn again. A check constraint enforces the length and alphabet. Opening a card with `/userid` share-locks the account row, so it is serialized with account deletion; profile Block and Report rely on the account locks they take themselves instead. Account deletion replaces the profile row, so the account gets a new ID. |
| `nickname` | varchar(20) | 2–20 characters (D-012), with no leading or trailing spaces, so a blank nickname cannot be stored. |
| `age_at_entry` | smallint | 13–99 in the database. The eligibility minimum (D-009, currently 18) is a setting applied by the service. |
| `age_entered_on` | date | Set together with `age_at_entry`, enforced by a constraint. The current age is derived from both (D-010). |
| `gender` | varchar(8) | `male`, `female`, or `other` (D-011). |
| `country_code` | char(2) | Two uppercase letters. The service also checks it against ISO 3166-1. |
| `city` | varchar(60) | Optional. No leading or trailing spaces. Stored as entered otherwise; normalization comes with discovery work. |
| `bio` | varchar(300) | Optional. No leading or trailing spaces. |
| `photo_file_id` | text | Optional. A Telegram file identifier only; the application never downloads or stores image files. |
| `visibility` | varchar(8) | `visible` (default) or `hidden`. Nothing sets `hidden` yet: hiding the profile is a premium feature built with the VIP work (D-021). |
| `onboarding_completed_at` | timestamptz | A constraint allows this to be set only once nickname, age, gender, and country are present (D-013). |
| `created_at`, `updated_at` | timestamptz | |

### `terms_acceptances`

Records which terms version each user accepted, and when (D-015).

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `user_id` | bigint | References `users.id`, with `ON DELETE CASCADE`. |
| `terms_version` | varchar(32) | |
| `accepted_at` | timestamptz | |

`(user_id, terms_version)` is unique, so repeated acceptance of the same version keeps the first timestamp. That unique index also serves lookups by user.

### `profile_changes`

An append-only history of age and gender changes made after onboarding (D-024). The latest row for a field drives the change cooldown (D-019). Rows are never updated.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `user_id` | bigint | References `users.id`, with `ON DELETE CASCADE`. |
| `field` | varchar(16) | `age` or `gender`. |
| `old_value`, `new_value` | varchar(16) | For age, the displayed (current) age at the time of the change. For gender, the stored value. |
| `changed_at` | timestamptz | |

The index on `(user_id, field, changed_at)` serves the "latest change of this field" lookup. While a change is checked and written, the user's `profiles` row is locked (`SELECT ... FOR UPDATE`), so two simultaneous changes cannot both pass the cooldown. Account deletion (D-016) must erase these rows along with the rest of the profile data. Their retention period is otherwise still open (O-009).

### `notification_settings`

A user's notification settings (D-052). One row per user, created the first time they change a setting; a user without a row has every default. The notes below say what each setting is for. Every setting is in use: Silent mode (chat requests), visit and like alerts, reminders (daily reward reminders), and activity alerts about the user.

| Column | Type | Notes |
|---|---|---|
| `user_id` | bigint, primary key | References `users.id`, with `ON DELETE CASCADE`. |
| `silent_mode` | boolean | Default `false`. When on, nobody can send the user chat requests; direct messages still arrive. |
| `visit_alerts` | boolean | Default `true`. Notices when someone visits the profile. |
| `like_alerts` | boolean | Default `true`. Notices when someone likes the profile. |
| `reminders` | boolean | Default `true`. Reminders such as the daily reward. |
| `activity_alerts` | boolean | Default `true`. Others may buy activity alerts about the user (D-059); turned off, pending ones are refunded. |
| `updated_at` | timestamptz | |

A change is a single upsert that sets the chosen value, so a repeated or old button cannot flip a setting back. Account deletion removes the row.

### `profile_visits`

The latest time one user opened another's profile card (D-053). One row per pair, so Visited you lists each visitor once; each visit updates `last_visited_at`.

| Column | Type | Notes |
|---|---|---|
| `visitor_user_id` | bigint | References `users.id`, with `ON DELETE CASCADE`. Part of the primary key. |
| `visited_user_id` | bigint | References `users.id`, with `ON DELETE CASCADE`. Part of the primary key. |
| `last_visited_at` | timestamptz | The latest visit. A write never moves it back in time. |

A check constraint rejects self-visits. The index on `(visited_user_id, last_visited_at)` serves Visited you, and the one on `last_visited_at` the retention job, which deletes visits older than the admin setting `visits_days` (default 30) once a day in batches. Account deletion removes the user's rows on both sides.

### `direct_messages`

Direct messages and their free replies (D-057). The content is kept so the recipient can open it whatever the sender does with their copy.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `sender_user_id`, `recipient_user_id` | bigint | Reference `users.id`, with `ON DELETE CASCADE`; never the same (constraint). |
| `reply_to_id` | bigint, nullable | The paid message this is the free reply to. References `direct_messages.id`, with `ON DELETE SET NULL`. A partial unique index allows one reply per message. |
| `idempotency_key` | varchar(128), unique | `<sender id>:<draft>`: one message per Send, so a repeated or retried Send finds the same row. |
| `kind` | varchar(16) | `text`, `photo`, `video`, `animation`, `audio`, `voice`, `video_note`, `sticker`, or `document`. Text has `text` and no `file_id`; every other kind has a `file_id` (constraints). |
| `text` | text, nullable | The text or caption. |
| `entities` | jsonb, nullable | Its formatting, as Telegram message entities. |
| `file_id` | varchar(256), nullable | The Telegram file identifier of the media; the bot never downloads it. |
| `price` | integer | Coins it costs; 0 for a free reply. Only free replies have `reply_to_id` (constraint). |
| `hold_id` | bigint, nullable | References `coin_holds.id`: set exactly when `price` is above 0 (constraint). A partial unique index lets a hold pay for one message. |
| `status` | varchar(16) | `pending` (notice on its way; a paid message's coin is held), `delivered` (notice accepted; a paid message's coin is taken), `failed` (a paid message's hold is released), or `viewed` (opened). Free replies have no hold, so nothing is held, taken, or released for them. `delivered_at` is set exactly for `delivered` and `viewed`, and `viewed_at` exactly for `viewed` (constraints). |
| `failure_reason` | varchar(16), nullable | `unreachable`, `error`, or `interrupted`; set exactly when `failed` (constraint). |
| `created_at`, `delivered_at`, `viewed_at` | timestamptz | |

Each status change is a conditional update from the expected status, so it happens once even when tried twice at the same moment. Sending locks both account rows `FOR NO KEY UPDATE` first, as a visit does, so it never overlaps an account deletion. A partial index on `created_at` for `pending` rows serves the worker's sweep, which fails messages still pending after five minutes and releases their holds. The index on `created_at` serves the retention cleanup, which deletes messages older than the chat retention period (`chat_retention_days`) in the same daily run as chat messages; the ledger keeps the charge. Account deletion first locks the account's pending messages, sent or received, and releases their holds (so a sender's coin is returned when the recipient deletes), then removes the rows on both sides. Settling a delivery locks the sender's account row before the message, in the same order, so the two never deadlock.

### `chat_requests`

Chat requests (D-058). No message content is stored.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `sender_user_id`, `recipient_user_id` | bigint | Reference `users.id`, with `ON DELETE CASCADE`; never the same (constraint). |
| `idempotency_key` | varchar(128), unique | `<sender id>:<draft>`: one request per Send. |
| `price` | integer | Positive. |
| `hold_id` | bigint, unique | References `coin_holds.id`: the held price, captured on delivery and released if the notice fails. |
| `status` | varchar(16) | `pending` (held, notice on its way), `delivered` (price taken, waiting for an answer), `accepted` (accepted while the sender was busy, waiting for them to switch), `connected`, `declined`, `expired`, `lapsed` (the busy sender stayed or didn't answer), `closed` (the sender connected elsewhere, possibly while this request's notice was still on its way, in which case its hold is released; or someone could no longer chat), or `failed` (hold released). |
| `failure_reason` | varchar(16), nullable | `unreachable`, `error`, or `interrupted`; set exactly when `failed` (constraint). |
| `conversation_id` | bigint, nullable, unique | References `conversations.id`; set exactly when `connected` (constraint). |
| `created_at`, `delivered_at`, `accepted_at`, `settled_at` | timestamptz | `delivered_at` is unset for `pending` and `failed`, and set for `delivered` and every later state except `closed`, which may come before delivery; `accepted` needs `accepted_at`; `settled_at` is set exactly when it stopped waiting (constraints). |

A partial unique index on `(sender_user_id, recipient_user_id)` for waiting requests (`pending`, `delivered`, `accepted`) allows one per pair. Partial indexes on `created_at` (pending), `delivered_at` (delivered), and `accepted_at` (accepted) serve the worker, which fails interrupted sends after five minutes, expires unanswered requests after `chat_request_expiry_minutes`, and lapses unanswered switches after `chat_request_switch_seconds`. Each status change is a conditional update from the expected status. Sending locks both account rows (`FOR NO KEY UPDATE`, so one sender's requests are recorded one at a time); settling a delivery locks the sender's row first; connecting share-locks both account rows, then the request row, then ends any open chats and inserts the conversation (the open-participant unique index refuses a second chat for either user). That is the order account deletion uses, so none of them deadlock with it. Account deletion releases the holds of the account's pending requests and removes its rows on both sides.

### `daily_reminders`

Daily reward reminders (D-060): at most one per user per UTC day. The primary key is `(user_id, day)` (`user_id` references `users.id`, with `ON DELETE CASCADE`; `day` is the UTC day reminded about). `status` is `sending` (recorded before the message goes out, so a restart never sends it twice), `sent`, `unreachable` (the user blocked the bot or is gone), or `failed`. `created_at` is when the reminder was recorded, just before it was sent; it is the time used to keep two reminders at least 20 hours apart and to skip unreachable users until they use RealChat again. The row is recorded only after the user's account row is locked and every condition re-checked, so a claim or an account deletion made meanwhile wins. An index on `day` serves the worker's cleanup of rows older than 30 days. Account deletion removes the user's rows.

### `activity_alerts`

Activity alerts (D-059): one alert the next time someone uses RealChat.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `buyer_user_id`, `target_user_id` | bigint | Reference `users.id`, with `ON DELETE CASCADE`; never the same (constraint). |
| `idempotency_key` | varchar(128), unique | `<buyer id>:<draft>`: one alert per Buy. |
| `price` | integer | Positive; taken on Buy by an `activity_alert` ledger entry keyed `alert:<id>`. |
| `status` | varchar(16) | `active`, `fired`, `refunded`, or `cancelled` (by the buyer, without a refund). |
| `refund_reason` | varchar(16), nullable | `expired`, `blocked`, `opted_out`, or `unavailable`; set exactly when `refunded` (constraint). |
| `created_at`, `settled_at` | timestamptz | `settled_at` is set exactly when it is no longer `active` (constraint). `created_at` comes from the database's clock, as do `users.last_active_at` and `users.deleted_at`, which it is compared with (D-075). |

A partial unique index on `(buyer_user_id, target_user_id)` for active alerts allows one per pair; partial indexes on the person and on `created_at` serve the worker. Buying writes the alert and its charge in one savepoint, so neither exists without the other. Every change leaves `active` by a conditional update, so an alert fires, is refunded, or is cancelled once. The worker fires alerts whose person's `users.last_active_at` is after the purchase, within the period, unless a refund is due; then it refunds each due alert in its own transaction, locking the buyer's account row before the alert (the order account deletion uses) and crediting under a key, so a refund is made once. Account deletion removes the alerts the account bought; alerts about it stay until refunded.

### `profile_likes`

One user's like of another's profile (D-056). One row per pair, so a like is never counted twice. Unliking clears `liked_at` but keeps the row, so `notified_at` still spaces out like notices when the user likes again.

| Column | Type | Notes |
|---|---|---|
| `liker_user_id` | bigint | References `users.id`, with `ON DELETE CASCADE`. Part of the primary key. |
| `liked_user_id` | bigint | References `users.id`, with `ON DELETE CASCADE`. Part of the primary key. |
| `liked_at` | timestamptz, nullable | When the current like was given; NULL once unliked. |
| `notified_at` | timestamptz, nullable | When the liked user was last told of this pair's like. |

A check constraint rejects self-likes. The indexes on `(liked_user_id, liked_at)` and `(liker_user_id, liked_at)` serve Liked you and You liked. A like locks both account rows `FOR NO KEY UPDATE` first, as a visit does, so it never overlaps an account deletion. Liking is an upsert that only sets `liked_at` while it is NULL, and the notice is claimed by a conditional update of `notified_at` (NULL or older than the admin setting `like_notice_gap_hours`, default 1), so concurrent taps add one like and send at most one notice. Likes don't expire. Account deletion removes the user's rows on both sides.

### `app_settings`

Runtime settings changed by admins (D-035). A row exists only for a setting an admin has changed; any other setting uses its default. The known keys, defaults, and allowed ranges are defined in code (`backend/modules/admin/settings.py`), so adding a setting needs no migration. A stored value outside the allowed range is ignored in favour of the default.

| Column | Type | Notes |
|---|---|---|
| `key` | varchar(64), primary key | |
| `value` | bigint | All current settings are whole numbers. |
| `updated_at` | timestamptz | |

### `admin_audit_log`

An append-only record of administrative changes. Rows are never updated or deleted, including on account deletion. Triggers enforce this in the database: any `UPDATE`, `DELETE`, or `TRUNCATE` fails, including a `TRUNCATE ... CASCADE` from `users`. The integration tests switch the `TRUNCATE` guard off only while emptying the isolated test database. The triggers guard against mistakes in application code, but the table owner can disable them; full protection needs a restricted application database role (O-011).

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `actor_user_id` | bigint, nullable | References `users.id`. NULL means the server-side admin CLI. |
| `action` | varchar(32) | `role_changed`, `setting_changed`, `coins_adjusted` (an admin grant or correction; `new_value` is the amount), `purchase_refunded` (an admin refund of a Stars purchase, D-065; `new_value` is the `stars_payments` id), `payment_recorded` (a payment that was never recorded, recorded by an admin, D-068; `new_value` is the `stars_payments` id), or a moderation action (D-071): `report_closed` (`new_value` is `report <id>`), `account_warned` and `account_banned` (`new_value` is the rule), `account_suspended` (`new_value` is the rule and days, e.g. `spam 7d`), `restriction_lifted` (`new_value` is the status after), `report_viewed` (a moderator or admin opened a report; `new_value` is `report <id>`), `media_viewed` (media was sent to a moderator or admin; `new_value` is `report <id> <source> [<item id>]`, or `account <id> <source> <item id>` from an account lookup), `account_looked_up` (`new_value` is `found`, `not found`, or `not a RealChat ID`; `target_user_id` is the account found), `account_viewed` (a moderator or admin opened an account; `new_value` is `account <id>`), `chats_listed` (an admin listed an account's stored chats; `new_value` is `account <id>`), `chat_opened` (an admin opened one; `new_value` is `account <id> chat|direct <conversation or account id>`), or `users_listed` (an admin listed users in the directory, D-072; `new_value` is `page <n>`, and `reason` holds the filters used), `audit_viewed` (an admin read this log in the admin panel, D-072; `new_value` is `newest` or `older`, and `reason` holds the filters used), or `analytics_viewed` (an admin opened an analytics view, D-072; `new_value` names it, e.g. `growth 30d`, `moderation 7d`, `revenue 12m`, `economy 30d`, or `engagement 90d`). For moderation actions, `old_value` is the account's status before; for the review and lookup entries (`report_viewed`, `media_viewed`, `account_looked_up`, `account_viewed`, `chats_listed`, `chat_opened`), `target_user_id` is the account whose content or record was opened (the reported account for a report), and NULL for a lookup that found nothing. |
| `target_user_id` | bigint, nullable | References `users.id`. The account whose role or coins changed, whose purchase was refunded, or whose payment was recorded. |
| `setting_key` | varchar(64), nullable | The setting that changed. |
| `old_value`, `new_value` | varchar(64), nullable | |
| `reason` | varchar(300), nullable | For `users_listed`, the directory filters used (D-072), cut to 300 characters; it always includes the sort order, so it is never empty. Otherwise why an admin opened an account's stored chats (D-071), with surrounding spaces trimmed: set for `chats_listed`, `chat_opened`, and `media_viewed` from an account lookup. For `setting_changed`, the optional reason an admin gave in the admin panel (D-072), trimmed; NULL from the bot or when none was given. For `audit_viewed`, the filters used, cut to 300 characters; NULL when none was set. |
| `created_at` | timestamptz | |

Its retention period is not decided yet; audit records are kept separately from conversation content (requirements §20).

### `conversations`

One row per chat between two matched users (D-027).

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `started_at` | timestamptz | |
| `ended_at` | timestamptz, nullable | NULL while the chat is open. |
| `end_reason` | varchar(16), nullable | `user_ended`, `unreachable`, `idle`, `blocked`, `reported` (D-045), or `restricted` (a moderator suspended or banned one of the users, D-071); set together with `ended_at`, enforced by a constraint. |
| `ended_by_user_id` | bigint, nullable | References `users.id`. The user who ended it, blocked, or reported their partner; NULL for automatic endings. |
| `last_activity_at` | timestamptz | When a message was last relayed, or the chat started. Updated with the row locked, in the same transaction that records the message; if that message then cannot be delivered, the previous value (and warning) is restored, unless another message was recorded since. |
| `idle_warned_at` | timestamptz, nullable | When both users were warned that the quiet chat will end (D-039). Cleared by any relayed message. |

### `conversation_participants`

The two users in each conversation. The primary key is `(conversation_id, user_id)`; `conversation_id` references `conversations.id` with `ON DELETE CASCADE`, and `user_id` references `users.id`.

| Column | Type | Notes |
|---|---|---|
| `conversation_id`, `user_id` | bigint | |
| `left_at` | timestamptz, nullable | Set for both users when the conversation ends. |

A partial unique index on `user_id` where `left_at IS NULL` allows each user at most one open conversation. It is the final guard against double matches: if two matches for the same user are attempted at once, one insert fails. The index on `(user_id, conversation_id)` serves "this user's conversations", used for repeat-match avoidance. Ending a conversation locks its `conversations` row and re-reads it, so when both users end a chat at the same moment it is ended once. Conversations that end because a message could not be delivered to the partner have the end reason `unreachable`, and quiet ones `idle`, both with no `ended_by_user_id`. A partial index on `last_activity_at` for open conversations serves the worker's search for quiet chats. Recording a message locks the conversation row for update, as do the idle warning and ending (which skip rows that are locked), so a message and an idle ending never interleave, and with several workers each chat is warned and ended once.

### `chat_messages`

Each message relayed between chat partners (D-028). It maps the sender's message to the partner's copy, so replies and edits can be mirrored, and keeps the content for moderation.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `conversation_id` | bigint | References `conversations.id`, with `ON DELETE CASCADE`. |
| `sender_user_id` | bigint | References `users.id`. |
| `sender_message_id`, `recipient_message_id` | bigint (`recipient_message_id` nullable) | Telegram message ids: the original in the sender's chat, and the copy in the partner's chat. The row is written before the copy is sent, and `recipient_message_id` is filled in once the copy exists. It stays NULL if the bot stopped in between, in which case the message may not have been delivered. |
| `kind` | varchar(16) | `text`, `photo`, `video`, `animation`, `audio`, `voice`, `video_note`, `sticker`, `document`, `poll`, `dice`, or `other`. |
| `text` | text, nullable | The original text or caption. Never overwritten. |
| `edited_text`, `edited_at` | text, timestamptz, nullable | The latest edit and when it was made (D-043). A constraint requires `edited_at` whenever `edited_text` is set. |
| `file_id` | text, nullable | A Telegram file identifier for media; files are never downloaded. |
| `created_at` | timestamptz | |

`(sender_user_id, sender_message_id)` is unique and is claimed before sending, so a message delivered to the bot twice is relayed at most once, even if the bot stopped right after sending it. A record is removed if its copy could not be delivered, or was taken back because the chat ended. If linking the record to its copy fails, the copy is taken back but the record stays, with `recipient_message_id` NULL and its content, so a redelivery is still recognized; it is subject to the same retention as other content. The index on `(conversation_id, recipient_message_id)` serves reply lookups. Contact cards, locations, and refused text are never stored (D-042). The content columns (`text`, `edited_text`, `file_id`) are for moderation only and are never written to ordinary logs. Each row is deleted entirely once it is older than the retention period (D-028, D-046; admin setting, default 7 days), unless its conversation has an open report (see `reports`). The index on `created_at` serves that cleanup.

View-once media (D-048) uses four more columns: `view_once` (boolean, default false; set when a photo, video, voice, or video message is recorded in Private mode, and `recipient_message_id` then holds the tap-to-view placeholder), `view_seconds` (integer, nullable; how long it can be seen once opened, the view timer plus the length of a video, voice message, or video message, fixed when it is sent), `viewed_at` (timestamptz, nullable; when it was opened, at most once), and `viewed_message_id` (bigint, nullable; the copy sent to the partner on opening). Constraints allow `viewed_at` only for view-once messages, and `viewed_message_id` only once `viewed_at` is set. Opening locks the conversation row, as ending Private mode does, so nothing can be opened after the session ends. In the same transaction it queues the placeholder and the original in `telegram_deletions` for the end of the viewing time; the opened copy is queued once it is sent. Ending the session leaves opened media out, so it keeps its full viewing time. If the bot stops between sending the opened copy and recording it, that copy is not deleted automatically.

`private_session_id` (bigint, nullable, references `private_sessions.id`) links a message to the Private mode session it was sent in (D-047). It is set when the message is recorded, under the conversation's row lock, which turning Private mode on or off also takes, so a message is never linked to a session that has already ended. A partial index on it serves "the messages of this session".

### `private_sessions`

Periods of Private mode in a conversation (D-031, D-047).

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `conversation_id` | bigint | References `conversations.id`, with `ON DELETE CASCADE`. |
| `started_by_user_id` | bigint | References `users.id`. |
| `started_at` | timestamptz | |
| `ended_at`, `end_reason` | timestamptz, varchar(16), nullable | Set together (constraint). `turned_off`, `chat_ended`, or `time_limit`. |
| `ended_by_user_id` | bigint, nullable | References `users.id`. The user who turned it off. |

A partial unique index on `conversation_id` where `ended_at IS NULL` allows one active session per conversation. A partial index on `started_at` for active sessions serves the worker, which ends sessions whose chat has ended or that reached the time limit (admin setting, default 24 hours, at most 46). It locks the conversation row before deciding, in the same order as turning Private mode off, recording a message, linking its copy, and ending the chat; so a message being recorded or linked is either seen and queued, or sees the session ended and queues itself, and the reason is never a stale `time_limit` for a chat that just ended. Ending a session updates only a row whose `ended_at` is still NULL, so it ends, and its messages are queued, once.

### `telegram_deletions`

The queue of messages to delete from users' Telegram chats (D-047). It holds Telegram identifiers only, no content, and is independent of the retention of `chat_messages`.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `chat_id`, `message_id` | bigint | The private chat (the user's Telegram id) and the message. Unique together. |
| `not_before` | timestamptz | Not tried before this time: when queued for most messages; 24 hours and 5 minutes after sending for dice, which Telegram refuses to delete earlier. A worker trying an entry pushes it back by one minute, so another worker leaves it alone and an attempt cut short is retried. |
| `expires_at` | timestamptz | 48 hours after the bot recorded the message (`chat_messages.created_at`), approximating when Telegram stops allowing deletion. The bot records a message moments after the user sends it, so this can be slightly later than Telegram's own limit; a late attempt is refused by Telegram and the entry removed. Entries past it are removed without being tried. A constraint requires `not_before < expires_at`. |
| `created_at` | timestamptz | |

Ending a session queues the sender's original and the partner's copy of each of its messages. A message whose copy was still on its way when the session (or the chat) ended is queued when the relay links it, or, if the chat ended, both its original and its copy are queued as the relay withdraws the copy, so a failed withdrawal is retried. Entries are removed once deleted, already gone, refused, or for a user who blocked the bot. Entries Telegram could not be asked about stay and are retried: after a network error once the one-minute lease runs out, and after a request to slow down once the time Telegram asked for has passed. The table references no other table, so the integration tests empty it explicitly.

### `user_blocks`

Blocks between users (D-045, D-054). Blocks do not affect random matching; they will stop direct messages and chat requests once those exist.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `blocker_user_id`, `blocked_user_id` | bigint | Reference `users.id`. A constraint stops a user blocking themselves. |
| `conversation_id` | bigint, nullable | References `conversations.id`. The chat the block was made from, or NULL for a profile block: someone met only through a profile visit, either way round (D-054). |
| `blocked_at` | timestamptz | |
| `unblocked_at` | timestamptz, nullable | Set when the block is lifted. The row is kept as history, and blocking again adds a new row. |

A partial unique index on `(blocker_user_id, blocked_user_id)` where `unblocked_at IS NULL` allows one block in force per pair, so repeated or simultaneous presses store one. Rows are kept when either account is deleted.

### `reports`

Reports about chat partners, and profile reports about people met only through a visit (D-037, D-045, D-054).

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `reporter_user_id`, `reported_user_id` | bigint | Reference `users.id`. A constraint stops a user reporting themselves. |
| `conversation_id` | bigint, nullable | References `conversations.id`. Only the other participant of a conversation the reporter was in can be reported. NULL for a profile report, which needs a profile visit between the two, either way round. |
| `reason` | varchar(16) | `spam`, `harassment`, `sexual`, `under_18`, `threats`, or `other`. |
| `details` | varchar(500), nullable | Optional context from the reporter, 1–500 characters, added once. For moderators only; never written to ordinary logs. |
| `urgent` | boolean | True for `under_18`. |
| `status` | varchar(16) | `open` (default) or `closed`. Closed by a moderation action (D-071). |
| `created_at` | timestamptz | |
| `closed_at` | timestamptz, nullable | Set exactly when the status is `closed`, enforced by a constraint. |
| `outcome` | varchar(16), nullable | `no_action` or `action_taken` (a warning, suspension, or ban followed). Set exactly when the status is `closed`, enforced by a constraint. |
| `closed_by_action_id` | bigint, nullable | References `moderation_actions.id`: the action that closed it. NULL for reports closed by hand before moderation tools. |

`(reporter_user_id, conversation_id)` is unique: one report per user per conversation. A partial unique index on `(reporter_user_id, reported_user_id)` where `conversation_id IS NULL` allows one profile report per reporter per person. The index on `(reporter_user_id, created_at)` serves the per-user limit on reports in 24 hours (an admin setting); the reporter's `users` row is locked while counting (`FOR NO KEY UPDATE`), so simultaneous reports cannot pass the limit together. A block or report takes all its locks up front, in the same order as account deletion: the user's row, the partner's row (key share), then the conversation (a profile action has none). So two users blocking or reporting each other in the same chat at once, or one doing so while the other deletes their account, cannot deadlock. A partial index on `conversation_id` for open reports serves the retention cleanup, which keeps those conversations' messages. The index on `reported_user_id` serves counting the reports an account received (the user directory, D-072). Rows are kept when either account is deleted.

### `moderation_actions`

The history of moderation actions (D-071). Rows are never updated; the account's current status lives on `users`. Kept when either account is deleted.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `actor_user_id`, `target_user_id` | bigint | Reference `users.id`: the moderator or admin, and the account acted on. A constraint stops anyone acting on themselves. |
| `report_id` | bigint, nullable | References `reports.id`: the report the action was taken from and closed. NULL for an action from an account lookup. Required for `close`. |
| `kind` | varchar(16) | `close` (close a report with no action), `warn`, `suspend`, `ban`, or `lift`. |
| `rule` | varchar(16), nullable | The User Agreement rule (section 6.2): `spam`, `harassment`, `sexual`, `under_18`, `threats`, `impersonation`, `private_info`, `evasion`, or `other`. Set exactly for `warn`, `suspend`, and `ban`. |
| `days`, `ends_at` | smallint, timestamptz, nullable | A suspension's length (1, 3, 7, or 30) and end. Set exactly for `suspend`. A suspension that ends by itself adds no row of its own: its end is this `ends_at`. Only lifts by a moderator or admin are recorded as `lift`. |
| `created_at` | timestamptz | |

An action locks the actor's and the target's `users` rows in id order, then the report, which must still be open, then the target's open conversation if the action ends it. That is the same users-before-conversations order as reports and account deletion, so a report is closed by exactly one action and none of them deadlock. The index on `(target_user_id, created_at)` serves an account's history.

### `user_activity_days`

The India days on which each account used RealChat (D-072), for active-user analytics. No content.

| Column | Type | Notes |
|---|---|---|
| `user_id` | bigint | References `users.id` (cascade). Part of the primary key. |
| `day` | date | An India calendar day. Part of the primary key, so each day is recorded once. |

At most one row per account per India day. Written by the activity middleware (`users.record_active_day`) the first time each process sees an active account each day, only once the account has accepted the terms; that is separate from `users.last_active_at`, which is updated at most once a minute. Deleted after 400 days by a daily worker job (`ActivityRetention`, `retention:user_activity_days:last_run` in Redis) and erased by account deletion. The index on `day` serves the daily counts and the cleanup.

### `match_searches`

Finished searches (D-072), for matching analytics. The search queue itself stays in Redis (D-027); this records how each search ended. It names no one: no user id, no search id, and no choice beyond whether the search was paid.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint | Identity primary key. |
| `paid` | boolean | Whether it was a paid search (D-050). |
| `started_at` | timestamptz | When the search began (its queue score). Never after `ended_at` (check). |
| `ended_at` | timestamptz | When it ended. Indexed, for the daily counts and the cleanup. |
| `outcome` | varchar(16) | `matched`, `timed_out`, `cancelled` (the user's Cancel, also while the matcher held the search), or `ended` (connected by a chat request, no longer eligible, or its claim ran out while a match was being made). |

One row per search, written right after the atomic Redis step that ends it, which succeeds once. A match is recorded in the same transaction that creates the conversation, inside a savepoint (`record_with`), so a failed record undoes only itself, never the match. The matcher records the others in a transaction of its own (`record_now`); the bot records a Cancel or a chat-request connection after the coin refund, in the handler's session (`record_in`). Either way a failure to record is logged and rolled back, not raised, so it never stops a match, a refund, or a message; the search is then missing from the counts. No retry or outbox is kept for this (owner decision: these are analytics). A search whose Redis key expired, or that was lost with Redis, isn't recorded either; nor is a time-out or drop whose search details Redis no longer has, since whether it was paid isn't known. Deleted after 400 days by a daily worker job (`SearchRetention`, `retention:match_searches:last_run` in Redis). Nothing references it and it references nothing, so account deletion doesn't touch it.

### `staff_alerts`

Alerts owed to moderators and admins (D-071), sent by the worker.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `kind` | varchar(16) | `urgent` (an urgent report was filed) or `summary` (the day's open reports). |
| `recipient_user_id` | bigint | References `users.id`: a moderator or admin when the alert was owed. |
| `report_id` | bigint, nullable | References `reports.id`. Set exactly for `urgent`. |
| `day` | date, nullable | The India date of a summary. Set exactly for `summary`. |
| `next_attempt_at`, `attempts`, `sent_at` | | As for `moderation_notices`: claimed with `FOR UPDATE SKIP LOCKED`, retried a few times, and `sent_at` set once sent, given up (blocked bot), or settled because the recipient is no longer an active moderator or admin (checked when claimed and again just before sending). An alert that failed on every attempt is given up with `sent_at` still NULL; it stays in the partial index below but is never claimed again. |
| `created_at` | timestamptz | |

An urgent report's alerts are written in the transaction that files it, one per active moderator and admin. A summary's are written once its hour (admin setting `report_summary_hour`, India time) has passed and any report is open. Partial unique indexes allow one urgent alert per report and recipient, and one summary per day and recipient. A partial index on `next_attempt_at` where `sent_at IS NULL` serves the worker.

### `moderation_notices`

Messages a moderation action owes people, sent by the worker after the action commits (D-071).

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `action_id` | bigint | References `moderation_actions.id`. |
| `kind` | varchar(16) | `action` (to the account acted on), `reporter`, or `chat_ended` (to the partner in a chat the action ended). |
| `recipient_user_id` | bigint | References `users.id`. |
| `conversation_id` | bigint, nullable | References `conversations.id`. Set exactly for `chat_ended`. |
| `next_attempt_at` | timestamptz | When the notice may next be tried. A claim moves it a few minutes ahead. |
| `attempts` | smallint | Claims so far; the notice is given up after a few. |
| `sent_at` | timestamptz, nullable | When Telegram accepted it, or when it turned out it never could (the person blocked the bot). A notice that failed on every attempt is given up with `sent_at` still NULL; it stays in the partial index below but is never claimed again. |

`(action_id, kind, recipient_user_id)` is unique. A partial index on `next_attempt_at` where `sent_at IS NULL` serves the worker, which claims due notices `FOR UPDATE SKIP LOCKED`, so two workers never send the same one at once.

### `coin_transactions`

The coin ledger (D-050). Every change to a user's coins is one row; a balance is the sum of the user's rows. Rows are never updated or deleted: triggers reject any `UPDATE`, `DELETE`, or `TRUNCATE`, as for the admin audit log (the integration tests switch the `TRUNCATE` guard off only while emptying the test database). Corrections are new, compensating rows. Kept on account deletion.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `user_id` | bigint | References `users.id`. |
| `amount` | integer | Positive adds coins, negative removes them; never 0. A constraint ties the sign to the kind: rewards, admin grants, activity alert refunds, coin purchases, and coins included with a VIP pass add; paid matches, direct messages, chat requests, activity alerts, admin corrections, deletion forfeits, and refunded purchases remove. |
| `kind` | varchar(32) | `welcome_bonus`, `referral_reward`, `daily_reward`, `paid_match`, `admin_grant`, `admin_correction`, `account_deleted` (the balance forfeited when the account is deleted, D-055), `direct_message` (a delivered direct message, D-057), `chat_request` (a delivered chat request, D-058), `activity_alert` (an activity alert bought, D-059), `activity_alert_refund` (its refund, keyed `alert:<id>:refund`), `coin_purchase` (coins bought with Telegram Stars, keyed `payment:<stars_payments id>`, D-061), `vip_coins` (coins included with a VIP pass, keyed the same way, D-062), or `purchase_refund` (a refunded purchase's coins taken back, as many as were available, keyed `refund:<stars_payments id>`; none when there was nothing to take, D-065). |
| `idempotency_key` | varchar(128), unique | One row per action: a retried or duplicated action records once. |
| `hold_id` | bigint, nullable | References `coin_holds.id`: the hold this spending captured. Only rows whose kind is a hold purpose (`paid_match`, `direct_message`, `chat_request`) may have one (constraint), and a partial unique index allows one row per hold. A trigger checks that the hold is captured, belongs to the same user, is of the same purpose as the entry's kind, and that the amount is exactly minus the hold's amount. |
| `note` | text, nullable | The reason for an admin grant or correction; required for those kinds (constraint). |
| `created_at` | timestamptz | |

The index on `(user_id, id)` serves balances and history. A balance reads the ledger total and the held coins in one statement, so both come from the same snapshot. Spending and holding lock the user's `users` row (`FOR NO KEY UPDATE`) while available coins are counted, so simultaneous spends cannot overdraw. Credits take the same lock, before their row is written, so every ledger write for a user is ordered with account deletion; the daily reward is also only granted to an active, onboarded account. Account deletion (D-055) locks the row for update, releases the account's held coins, and removes the whole balance with one `account_deleted` row keyed `deleted:<user id>:<id of the account's latest entry before it>`, so each deletion has its own key; nothing is recorded for a zero balance. It then sets `users.coin_history_after_id` to the account's latest entry, and `/coins` lists only rows with a larger id, read in the same statement as the history; older rows stay. `/coins` reads the balance and history at `REPEATABLE READ`, so they agree. Admin adjustments can carry an operator key (`--key`, 1 to 122 characters), so a rerun records once; reusing a key for a different account, amount, or reason is refused.

### `coin_holds`

Coins set aside for something that may still fail: a paid search (D-050), or a direct message or chat request on its way (D-057, D-058).

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `user_id` | bigint | References `users.id`. |
| `amount` | integer | Positive. |
| `purpose` | varchar(32) | `paid_match`: coins for a paid search, under the key `search:<user id>:<search token>`. `direct_message`: the price of a direct message, under the key `dm:<user id>:<draft>`, captured once its notice is delivered and released if it fails. `chat_request`: the price of a chat request, under the key `creq:<user id>:<draft>`, the same way. |
| `idempotency_key` | varchar(128), unique | One hold per action. |
| `status` | varchar(16) | `held` (default), `captured`, or `released`. |
| `created_at`, `settled_at` | timestamptz | `settled_at` is set exactly when the status leaves `held` (constraint). |

Available coins are the balance minus the user's `held` holds (a partial index serves this). A paid search's hold is captured in the same transaction that creates the match, and released when the search is cancelled, times out, or its user is no longer eligible; the matcher also releases any paid-search hold still held ten minutes after the search time limit, in case a crash left one behind. Capturing changes the status only from `held` and adds a ledger row of the hold's purpose, keyed to the hold; releasing changes the status only. A trigger rejects deleting any hold, and allows only one change: from `held` to `captured` or `released`, with its user, amount, purpose, key, and creation time unchanged. A new hold must start as `held`, and a deferred constraint trigger refuses to commit a captured hold without its ledger row, so held coins are never marked spent without being charged. So each hold is spent or released once, even when tried twice at the same moment. A hold's idempotency key is bound to its user, amount, and purpose: reusing it for anything else is refused.

### `stars_invoices`

Each Telegram Stars invoice sent (D-061, D-062), with exactly what it offered. The invoice sent to Telegram carries only `inv:<id>`, so checkout and fulfilment use these values, never Telegram's copy.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `user_id` | bigint | References `users.id`: who the invoice was sent to. Only this user's payments are accepted for it. |
| `product` | varchar(16) | `coins` (a coin pack) or `vip` (the VIP pass). |
| `stars` | integer | The price in Stars; positive. |
| `coins` | integer | The coins it buys, or that the VIP pass includes. Positive for a coin pack; a VIP pass may include 0 (constraint). |
| `days` | integer, nullable | The VIP days a pass adds; positive, and set exactly for `vip` invoices (constraint). |
| `created_at` | timestamptz | Checkout approves it for 1 hour after this, and never for an invoice made before the account's latest deletion. |

Kept on account deletion. Indexed by `user_id`.

### `stars_payments`

Each Telegram Stars payment received for a coin pack or a VIP pass (D-061, D-062), written once per Telegram charge.

| Column | Type | Notes |
|---|---|---|
| `id` | bigint identity | |
| `telegram_charge_id` | varchar(255), unique | Telegram's charge identifier, needed for a refund. A repeated confirmation finds the existing row (`ON CONFLICT DO NOTHING`) and records nothing more. |
| `user_id` | bigint | References `users.id`. |
| `invoice_id` | bigint | References `stars_invoices.id`. |
| `stars` | integer | Positive. |
| `status` | varchar(16) | `paid` (fulfilled), `refund_due` (the Stars are owed back), or `refunded`. |
| `refund_reason` | varchar(32), nullable | `account_deleted` (the payment arrived after the account was deleted), `admin` (an admin refunded it with the CLI), or `telegram` (Telegram reported it refunded, D-065). Set exactly when the status is not `paid` (constraint). |
| `refund_note` | text, nullable | Why an admin refunded it; set, and not blank, exactly when the reason is `admin` (constraint). |
| `refund_shortfall` | integer, nullable | Coins a refund reported by Telegram couldn't take back because they were spent; positive, and only with the reason `telegram` (constraint). NULL when none were missing. |
| `created_at`, `refunded_at` | timestamptz | `refunded_at` is set exactly when the status is `refunded` (constraint). `created_at` is the purchase moment by the database's clock, read once the account row is locked (D-075). A VIP pass starts from it when no VIP is running; an extension starts from the current `vip_until` instead (D-062). |
| `vip_until` | timestamptz, nullable | For a VIP pass that was granted, the VIP end date it produced (D-062); kept as a record, including after account deletion. |
| `refund_retry_at` | timestamptz, nullable | When the worker may next try a refund still owed; set exactly when the status is `refund_due` (constraint). Each claim moves it 5 minutes ahead. A partial index on it covers `refund_due` rows. |

Fulfilment locks the buyer's `users` row (`FOR NO KEY UPDATE`) before writing, as account deletion and every ledger write do, so a payment and a deletion never interleave: a payment waiting on a deletion is recorded as `refund_due`. A `paid` payment's coins are credited in the same transaction. Kept on account deletion. Indexed by `user_id`. A trigger rejects deleting or truncating rows and any update that changes the charge, buyer, invoice, amount, creation time, or VIP end date, changes a refund's note or shortfall once the status has left `paid`, or moves the status anywhere but forward (`paid` to `refund_due` or `refunded`, and `refund_due` to `refunded`; a `refund_due` row may also have its retry time moved). The worker claims due refunds with `FOR UPDATE SKIP LOCKED` and commits the claim before calling Telegram. A refund of a fulfilled purchase (D-065) locks the payment row (`FOR UPDATE`) and then the buyer's row, so each charge is refunded once and is ordered with spending.

### `invite_codes`

Each user's personal invite code, used in their invite link `https://t.me/<bot>?start=inv_<code>` (D-050). The primary key is `user_id` (references `users.id`); `code` is 8 random URL-safe characters, unique, and carries nothing about the user. Created the first time the user opens /coins. Account deletion deletes the row, so old links credit nobody and a returning user gets a new code (D-055).

### `referrals`

Who invited a user (D-050).

| Column | Type | Notes |
|---|---|---|
| `invitee_user_id` | bigint, primary key | References `users.id`. At most one inviter per user; the first stays. |
| `inviter_user_id` | bigint | References `users.id`. Never the invitee (constraint). |
| `status` | varchar(16) | `pending` until the invitee completes their profile, then `rewarded` or `not_rewarded` (daily cap reached, reward off, the inviter's account not active, or the invitee ever deleted an account). A trigger allows only that one change and rejects deletion, so the history the daily cap counts cannot be rewritten. |
| `created_at`, `settled_at` | timestamptz | `settled_at` is set exactly when the status leaves `pending` (constraint). |

A referral is recorded only for an invitee who has never completed a profile and never deleted an account, checked with the invitee's `users` row locked (`FOR NO KEY UPDATE`), which account deletion and profile completion also lock. On completion, the inviter's `users` row is locked (`FOR NO KEY UPDATE`) while their rewards for the day are counted, so simultaneous completions cannot pass the cap, and then the pending row is locked and read again. Following an invite also key-share-locks the inviter's row and reads the code again under it. Account deletion settles the deleted user's pending invites as `not_rewarded` with their row locked, so neither path can record or reward an invite for a deleted account, and both take the user row before the referral row, so they cannot deadlock with it. The welcome bonus and the invite reward are ledger entries keyed `welcome:<user id>` and `referral:<invitee id>`, so each is granted once. A daily reward is keyed `daily:<user id>:<UTC date>`, so it is claimed once per user per day, even with simultaneous taps.

## Where rules are enforced

Profile rules are enforced twice:

1. **Service layer.** `backend/modules/users/validation.py` does the cleaning, length checks, and the link and @username rejection, and produces user-facing error messages.
2. **Database constraints.** These act as the last line of defence if a code path bypasses the service.

Rules that are hard to express in SQL, such as the link detection and the ISO country list, exist only in the service layer.

`alembic check` does not compare check constraints. A test therefore asserts that the check constraints declared on the models match the ones in the migrated database.

## Concurrency

`get_or_create_user` uses `INSERT … ON CONFLICT DO NOTHING` on `telegram_user_id`, followed by a select. Simultaneous first contacts from the same Telegram user therefore create exactly one user and one profile. This is covered by a concurrency test.

Role changes lock the `users` row. A setting change share-locks the acting admin's `users` row and re-checks the role in the same transaction, so a revocation cannot interleave with it. Setting changes also take a transaction-scoped advisory lock per setting key, so concurrent changes run one after the other and each audit entry records the value it actually replaced. Both are covered by concurrency tests.

## Deletion and retention

Account deletion (`service.delete_account`, D-016, D-025) runs in one transaction with the `users` row locked:

* The `profiles` row is replaced by an empty one, which erases every profile field.
* All `profile_changes`, `notification_settings`, and `terms_acceptances` rows for the user are deleted, as are `profile_visits` rows made or received, so a returning user starts with the default notification settings.
* The `users` row is kept with its Telegram user ID and timestamps, and `deleted_at` is set. A moderator or admin role is reset to `user`, with an audit entry. Admin audit entries are kept. An `active` account becomes `deleted`. A `suspended` or `banned` account keeps its status, so deleting cannot be used to escape a restriction.

A deleted user who returns goes through onboarding again. Accepting the terms sets the status back to `active`; a restricted status is never changed this way.

Chat messages are deleted by a daily worker job (`backend/modules/chat/retention.py`, D-046):

* Rows in `chat_messages` older than the retention period (admin setting `chat_retention_days`, default 7) are deleted entirely, oldest first, in batches of 1,000, each in its own transaction. Rows locked by the relay at that moment are skipped and deleted on a later run.
* Messages in a conversation with an open report are kept until the report is closed.
* `conversations`, `conversation_participants`, `user_blocks`, `reports`, and `admin_audit_log` are not touched by it.
* A Redis key (`retention:chat_messages:last_run`) makes the job run normally once a day across workers: it is set for an hour when a run starts, renewed after every batch while the run lasts, and set for a day once the run succeeds, so a failed or interrupted run is retried within the hour. Only the number of deleted rows is logged.
* Deleting a stored message does not remove it from either user's Telegram chat: this job never calls Telegram.
