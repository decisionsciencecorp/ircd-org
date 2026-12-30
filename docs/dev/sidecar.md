# Sidecar internals

How `toight-sidecar` is built: process structure, modules, storage, migrations, ingest, background workers, the change feed, and authorization. For the HTTP routes see [sidecar/docs/API.md](../../sidecar/docs/API.md); for configuration see [configuration.md](configuration.md#sidecar-config-file).

## Contents

- [Process structure](#process-structure)
- [Startup sequence](#startup-sequence)
- [Module map](#module-map)
- [Storage](#storage)
- [Migrations](#migrations)
- [Ingest](#ingest)
- [Background workers](#background-workers)
- [Change feed](#change-feed)
- [Authorization](#authorization)
- [HTTP layer conventions](#http-layer-conventions)
- [Limits](#limits)

## Process structure

One process, one SQLite database, several tasks:

| Task | Kind | Connection | Job |
|------|------|------------|-----|
| HTTP server | tokio (axum) | One shared connection behind a mutex; queries run on the blocking pool | Serves the API |
| Ingest | OS thread | Its own connection | Tails the event log every `poll_ms` |
| Push delivery | tokio task, only with `[push]` | Its own connection | Drains the push outbox |
| Scheduled send | tokio task, only with `irc_upstream` | Its own connection | Posts due messages over IRC |
| Reminders | tokio task, always | Its own connection | Fires due reminders |
| Link previews | tokio task, only with `[link_previews] enabled` | Its own connection | Fetches previews |

The database runs in WAL mode with a 5-second busy timeout, so readers do not block the ingest writer. The binary (`src/main.rs`) parses `--config`, sets up logging to stderr at INFO level, calls `toight_sidecar::start`, and waits for `SIGINT` or `SIGTERM`. Shutdown closes the change feed (answering every waiting long poll), stops the HTTP server gracefully, stops each worker, and lets the ingest thread finish its current poll.

## Startup sequence

`start()` in `src/lib.rs`, in order. Any failure stops startup with an error.

1. Load accounts from `accounts_file` (warn if none, or if the file is group/world accessible).
2. Check `[[integrations]]` against the accounts and mark bot accounts as unable to sign in.
3. Open the database (create `0600` in a `0700` directory, WAL, schema, migrations).
4. Sync `[[groups]]` from the config into the database. Sync integration destinations (record when each was first listed, forget removed ones), and mark webhook deliveries left in flight `failed`.
5. Prepare `files_dir`, `emoji_dir`, `avatars_dir` (`0700`).
6. With `[push]`: load or create the VAPID key. Without it: clear the push outbox.
7. With `session_secret_file`: load and check the secret (and nonce).
8. Set up sessions: with `persist_sessions`, load live sessions; otherwise delete stored ones.
9. With `irc_upstream`: check it, mark interrupted deliveries `failed`, prepare the worker.
10. Without link previews: clear the preview job queue.
11. Bind the listener, start the workers and the ingest thread, and serve.

The log line `toight-sidecar listening` reports the address and which optional parts are on (`push`, `tickets`, `scheduled`, `persist_sessions`, `link_previews`) and the number of `integrations`.

## Module map

All modules live in `sidecar/src/`. Most feature modules own their schema (`migrate`), their ingest hooks, and their routes (`routes()`), merged in `api::router`.

| Module | Responsibility |
|--------|----------------|
| `main.rs` | Binary entry point: arguments, logging, signals |
| `lib.rs` | `start()` and `Running::stop()`: wiring of every task |
| `config.rs` | TOML config, defaults, validation |
| `api.rs` | Router, CORS, bearer auth, error type, login/logout/ticket routes, DMs, channel tags, thread route, shared helpers (`caller`, `with_db`, `parse_conv`, limits) |
| `auth.rs` | Accounts, constant-time password check, bearer sessions, rate limits, ticket minting |
| `store.rs` | Base schema, file permissions, migrations runner, message storage and core queries, conversation keys, visibility SQL |
| `ingest.rs` | Event log tailer and record dispatch |
| `clock.rs` | UTC date helpers without a date crate |
| `messages.rs` | People, channels, conversation pages, context around a message |
| `threads.rs` | Thread index, follow state, per-thread read markers |
| `unread.rs` | Read markers, unread counts, the unread feed, mark all read |
| `activity.rs` | Activity feed: mentions, group mentions, broadcasts, keywords, replies, reactions |
| `search.rs` | FTS5 index and search with modifiers and `has:` filters |
| `files.rs` | Uploads and downloads |
| `edits.rs` | Edits and deletes from the event log |
| `pins.rs`, `saves.rs`, `bookmarks.rs` | Pins, saved messages, conversation bookmarks |
| `quotes.rs` | Forwarded messages: per-caller quote resolution |
| `drafts.rs` | Composer drafts and the caller's sent messages |
| `scheduled.rs` | Scheduled send queue and the delivery worker (an IRC client) |
| `hooks.rs` | Incoming webhooks: `[[integrations]]` checks, `POST /v1/hooks/{name}`, token and rate checks, the delivery queue and worker (reuses the scheduled-send IRC client) |
| `reminders.rs` | Reminders and their worker |
| `group_dms.rs` | Group DM metadata (`#gdm-` channels) |
| `groups.rs` | User groups for `@handle` mentions; broadcast confirm threshold |
| `prefs.rs` | Mutes, notification preferences, notify levels |
| `sections.rs` | Custom sidebar sections |
| `ops.rs` | Channel operator status from the log |
| `channel_meta.rs` | Channel descriptions and archived state |
| `renames.rs` | Channel renames and aliases |
| `profiles.rs` | Profiles, avatars, custom status |
| `emoji.rs` | Custom emoji |
| `previews.rs` | Link preview queue, fetcher, cache, image serving, per-account setting |
| `push.rs` | Web Push: subscriptions, the alert rule, encryption, VAPID, delivery |
| `changes.rs` | Change feed hub, the route-layer hook, and the rule table |
| `testutil.rs` | Test fixtures (test builds only) |

## Storage

### Files on disk

| Path | Contents | Permissions |
|------|----------|-------------|
| `db` (for example `history.sqlite3`), plus `-wal` and `-shm` | Everything below | File `0600`, parent directory `0700` |
| `files_dir` (default `files/` beside `db`) | Uploads, one file per random id | Directory `0700`, files `0600` |
| `emoji_dir` (default `emoji/`) | Custom emoji images | Same |
| `avatars_dir` (default `avatars/`) | Profile avatars | Same |
| `[push] vapid_key_file` | VAPID private key (PEM, PKCS#8, P-256) | `0600`, created on first start |

Preview images are stored in the database (`preview_images`), not on disk.

### Tables

Names are ASCII-lowercased in key columns, so comparisons follow dsc-ircd's `CASEMAPPING=ascii`. A conversation key is `#channel` for channels and an ordered pair of accounts for DMs.

| Area | Tables |
|------|--------|
| Ingest state | `ingest_state` (byte offset and inode), `seen` (applied msgids), `migrations` (one-time backfills done) |
| Messages | `messages` (one row per stored message, `seq` in file order), `reactions`, `messages_fts` (FTS5) |
| Membership | `members`, `channel_ops`, `channel_meta`, `channel_aliases`, `channel_names` |
| Reading state | `read_markers`, `thread_reads`, `thread_follows`, `thread_mentions`, `activity` |
| Per-message extras | `files`, `pins`, `saves`, `bookmarks`, `link_previews`, `message_previews`, `preview_images`, `preview_jobs`, `previews_removed` |
| Per-account data | `drafts`, `scheduled_messages`, `reminders`, `mutes`, `notification_prefs`, `notify_levels`, `sidebar_sections`, `link_preview_prefs`, `profiles` |
| Shared data | `emoji`, `user_groups`, `user_group_members`, `group_dms` |
| Push | `push_subscriptions`, `push_outbox` |
| Sessions | `sessions` (token hashes, only with `persist_sessions`) |
| Incoming webhooks | `hook_deliveries` (queue; text cleared when finished), `hook_destinations` (when each destination was first listed), `member_events` (each account's latest `JOIN`, `PART`, or `KICK` per channel) |

Nothing is pruned from `messages`: the sidecar keeps history for as long as the database exists. Finished scheduled messages, finished webhook deliveries, and done reminders are deleted 30 days after they finish. The preview cache is bounded (see [Limits](#limits)).

## Migrations

There is no version number. `store::open` runs every step on every start, inside one `IMMEDIATE` transaction:

1. The base schema in `store.rs` (`CREATE TABLE IF NOT EXISTS`).
2. `store::migrate`, which adds columns with `add_column` (only if missing) and calls each module's `migrate` in a fixed order. Each module creates its tables and indexes with `IF NOT EXISTS`.
3. One-time backfills run through `store::once(conn, name, f)`, which records `name` in the `migrations` table. Current backfills: `unread_backfill`, `thread_mentions_backfill`, `activity_backfill`, `search_backfill`.

Rules for a new migration:

- Make every step idempotent. Starting twice must be harmless.
- Add columns with `store::add_column`; never rewrite or drop existing tables.
- Put a backfill behind `store::once` with a new, unique name.
- Mind the order in `store::migrate`: a backfill that reads messages must run after the columns it reads exist (see the comments there).
- If the new table has a channel or conversation column, add it to `renames::MOVED` so renames move it. A test in `renames.rs` checks the schema for uncovered columns.

Downgrades are not supported. An older binary may fail on, or ignore, newer columns. Back up the database before upgrading. See [operations.md](operations.md#upgrades).

## Ingest

`ingest::Tailer::poll_once` (`src/ingest.rs`):

1. Open the log. If it does not exist yet, do nothing.
2. Compare the saved `(offset, inode)` with the file. A new inode or a shorter file means "start from 0".
3. Read up to 4 MiB from the offset, and process only complete lines.
4. In one SQLite transaction: apply each line (`apply_line`), queue link-preview jobs and push outbox rows for fresh messages, and save the new offset and inode.
5. After the commit: publish change hints and wake the preview worker.

`apply_line` parses the record, maps old channel names through rename aliases, and dispatches on `command` (see [ircd-contract.md](ircd-contract.md#records-the-sidecar-reads)). A message insert also runs, in the same transaction: thread rooting, read marker for the sender, Activity items, the search index, file and quote links, and the push outbox.

"Fresh" means the record's time is within 10 minutes of now (`push::FRESH_MS`). Replaying an old log after a database reset therefore rebuilds history without sending pushes or fetching previews for old messages.

The ingest thread logs and survives errors; it retries on the next poll.

## Background workers

| Worker | Wakes | Does | Failure handling |
|--------|-------|------|------------------|
| Push delivery (`push.rs`) | Every `poll_ms`, clamped to 50–1000 ms | Sends up to 32 outbox rows at a time: encrypts, signs with VAPID, posts with a 15 s timeout. Holds a push back when the recipient muted the conversation (unless the mute keeps mentions and this one is mention-like), is in do-not-disturb or quiet hours, or set `desktop_mode = "none"`. | Up to 5 attempts with growing delays from 5 s; rows older than 1 hour are dropped. A `404` or `410` from the push service deletes the subscription. Push messages carry a TTL of 24 hours. |
| Scheduled send (`scheduled.rs`) | Every second, and when a row is added or changed | Claims up to 10 due rows. For each: mints a 2-minute ticket for the author, connects to `irc_upstream` (10 s connect timeout, 30 s for the whole delivery), signs in with SASL PLAIN, joins the channel only if the author is still a member, sends the message (one `draft/multiline` batch when offered, otherwise one `PRIVMSG` per line), waits for `PONG`, and quits. | Marks the row `sent` or `failed` with a readable reason. Rows in progress when the sidecar stopped are marked `failed` at the next start ("may or may not have been delivered"), never sent twice. |
| Webhook delivery (`hooks.rs`) | Every second, and when a request is queued; only with `[[integrations]]` | Delivers one row at a time, oldest first. Re-checks that the integration is enabled, the destination still listed, the channel not archived, the bot not kicked or parted since the destination was listed, and the thread root still there. Then delivers like scheduled send with a 2-minute ticket for the bot account, joining a channel the bot has never been in. Renamed channels are followed. | Marks the row `sent` or `failed` and clears its text. Failures log `webhook message failed` without text and are never retried. Rows in progress at a stop are failed at the next start; queued rows are failed if no integrations are configured. |
| Reminders (`reminders.rs`) | Every second | Fires up to 50 due reminders: `pending` becomes `due` in one guarded update, together with a `reminder` push row. Waits while the owner is in do-not-disturb or quiet hours. Publishes a `reminders` change. | The guarded update means a restart neither loses nor repeats a reminder. |
| Link previews (`previews.rs`) | Every 2 s, and when ingest queues a job | Runs up to 4 jobs at once. Picks up to 3 links outside code from the message's current text, fetches uncached ones, links them to the message, and publishes a `previews` change. | Failed fetches are cached for 1 hour, successful ones for 24 hours. The queue holds at most 256 jobs. |

The preview fetcher is the only part of the sidecar that connects to arbitrary hosts. Its guard: `http`/`https` on ports 80 and 443 only, no userinfo, every resolved address checked to be public and pinned for the connection, at most 3 redirects (each rechecked), no proxy, no cookies, no compression, a 5 s timeout, at most 512 KiB of HTML and 2 MiB per image (PNG, JPEG, GIF, or WebP by magic bytes). `[link_previews] allow_private = true` lifts the address and port rules and exists for tests only.

## Change feed

`changes.rs` keeps a bounded in-memory log (4096 entries) of hints `{topic, conv?}` numbered per process. A cursor is `<boot>-<seq>`; a cursor from another boot, from the future, or older than the log answers `{"cursor", "reset": true}` and the client refetches everything.

Who publishes:

- **The route layer.** `changes::hook` runs after every successful mutating route. The table `changes::RULES` maps `(method, path)` to a topic and to where the conversation comes from (path parameter, message id, response body, and so on). Routes that publish nothing are listed in `changes::UNTRACKED`.
- **Ingest**, for membership, operator, archive, and rename changes.
- **Workers**, for scheduled-send outcomes, reminder firings, and previews.

Each hint has a scope: everyone, one account, or one conversation. A conversation hint is delivered only to accounts that can see the conversation when the hint is read. Each account may hold at most 6 waiting polls; a burst is coalesced for 200 ms into one answer of at most 200 hints. A write that carries the `X-Dsc-Client` header is not echoed back to the poll with the same `client` id.

Because the log is in memory, it is per process: after a restart every client gets `reset` once.

## Authorization

Every route except `GET /health` and `POST /v1/session` needs a bearer token (`api::caller`, which answers `401` with `WWW-Authenticate: Bearer`). After that:

| Resource | Rule |
|----------|------|
| Channel messages, tags, threads, files, pins, bookmarks, search hits, Activity, quotes | The caller is a current member of the channel (from `JOIN` / `PART` / `KICK` records). Search applies this inside the SQL (`store::visible_sql`), so `limit` and `offset` count only visible rows. |
| DM messages | The caller is one of the two accounts. |
| Group DMs (`#gdm-…`) | Membership, like any channel; the creator may also see one while nobody has joined it yet. |
| Drafts, saves, scheduled messages, reminders, mutes, preferences, notify levels, sidebar sections, push subscriptions | Owner only. No route takes another account's name; another account's id answers `404`. |
| Profile writes | Own profile only (`/v1/profile`); bodies reject unknown fields. |
| Edits, deletes | The author, in the same conversation (enforced at ingest). |
| Removing a bookmark | The account that added it, or in a channel a channel operator. |
| Channel description | Channel operators. |
| Custom emoji delete | The uploader. |
| User groups (create, change, delete) | Accounts in `group_admins`. Config groups are read-only. |
| Removing link previews | The message's author. |
| Writes in an archived channel (uploads, file deletes, pins, bookmarks, new scheduled messages) | Refused with `403 {"error": "channel is archived"}`. Reads keep working. |

A resource the caller may not see answers `404`, the same as one that does not exist, so the API does not reveal what exists. Visibility is checked at request time: someone who leaves a channel loses access to its history, files, and search hits at once.

## HTTP layer conventions

- Errors are `{"error": "<message>"}` with a matching status. `401` adds `WWW-Authenticate: Bearer`.
- An empty JSON body reads as `{}`. A malformed one is `400 bad JSON body`.
- `limit` is clamped to `1..=max` (messages default 50, max 200). `conv` is `#channel` or `@peer`.
- CORS: only with `cors_origin` set, and only for that exact origin. Preflights allow `GET, POST, PUT, PATCH, DELETE` and the headers `authorization`, `content-type`, `x-dsc-client`; responses expose `content-disposition`. Every response varies on `Origin`.
- There is no per-request access log. Login successes (account name only), failures, rate limiting, and errors are logged. Passwords, tokens, tickets, push endpoints, and message text are never logged.

## Limits

Selected caps enforced by the sidecar. Each is a constant in the named module.

| Limit | Value | Module |
|-------|-------|--------|
| Upload size | `max_upload_bytes` (default 20 MiB) | `files` |
| Custom emoji image | 256 KiB; PNG, JPEG, GIF, WebP | `emoji` |
| Avatar | 2 MiB; PNG, JPEG, WebP | `profiles` |
| Messages per page | default 50, max 200 | `api` |
| Msgids per tags request | 100 | `api` |
| Reaction value / distinct values per message | 32 bytes / 20 | `ingest` |
| Search query / offset | 1024 bytes / 10,000 | `search` |
| Push subscriptions per account | 10 | `push` |
| Pending scheduled messages per account | 50 (text up to 16 KiB) | `scheduled` |
| Open reminders per account | 200 (text up to 1000 characters) | `reminders` |
| Drafts per account | 500 (16 KiB each) | `drafts` |
| Bookmarks per conversation | 50 | `bookmarks` |
| Sidebar sections | 30, each up to 200 conversations | `sections` |
| User groups | 200, each up to 500 members | `groups` |
| Mutes / notify level overrides per account | 1000 each | `prefs` |
| Keywords per account | 20 (2–60 characters) | `prefs` |
| Group DM size | 2–8 others | `group_dms` |
| Preview cache | 5000 entries, 64 MiB of images | `previews` |
| Change feed wait | 25 s | `changes` |
