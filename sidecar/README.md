# toight-sidecar

The Toight sidecar. It runs as its own process beside [dsc-ircd](https://github.com/decisionsciencecorp/ircd), reads dsc-ircd's local event log, and serves what a team chat client needs beyond plain IRC over an authenticated JSON API: direct-message history, threads, reactions, unread markers, an Activity feed, full-text search, file uploads, edits and deletes, pins, bookmarks, saved messages, drafts, scheduled send, reminders, group DMs, user groups, profiles, custom emoji, notification preferences, link previews, Web Push, and a change feed.

It is not a dsc-ircd plugin and does not link against dsc-ircd. Its only input is the event log file ([EVENT-LOG.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/EVENT-LOG.md) on the dsc-ircd `org-chat` branch). It opens that file read-only, never writes to it, and never reads dsc-ircd's own databases.

This directory is part of [Toight](../README.md). Install steps are in [docs/INSTALL.md](../docs/INSTALL.md), requirements in [docs/REQUIREMENTS.md](../docs/REQUIREMENTS.md), and internals in [docs/dev/sidecar.md](../docs/dev/sidecar.md).

## Contents

- [What it keeps](#what-it-keeps)
- [Running](#running)
- [Configuration](#configuration)
- [Security posture](#security-posture)
- [Event log rotation](#event-log-rotation)
- [API](#api)
- [Scheduled send](#scheduled-send)
- [Reminders](#reminders)
- [Link previews](#link-previews)
- [Group DMs](#group-dms)
- [Testing](#testing)
- [License](#license)

## What it keeps

| Event log record | Kept as |
|---|---|
| Channel `PRIVMSG` / `NOTICE` | A message in that channel |
| Nick `PRIVMSG` / `NOTICE` between two signed-in accounts | A message in the DM conversation of that account pair |
| Nick message where either side has no SASL account | Not stored |
| `PRIVMSG` with `+draft/reply` (or `+reply`) | A thread reply, if the parent is in the same conversation. A reply to a reply joins the root's thread. |
| `PRIVMSG` with `+dsc/broadcast` on a thread reply | A reply also shown in the conversation ("Also send to #channel") |
| `PRIVMSG` with `+dsc/edit=<msgid>` | Not a new message: replaces the target's text if the sender wrote it, in the same conversation |
| `PRIVMSG` with `+dsc/file=<id>` | A message linked to an upload, if the sender uploaded that file to the same conversation |
| `PRIVMSG` with `+dsc/quote=<msgid>` | A forward: the message quotes that msgid (a well-formed id only). Each reader gets the quote only if they can see the source conversation now ([API.md, "Forwarded messages"](docs/API.md#forwarded-messages)) |
| `TAGMSG` with `+draft/react` (or `+react`) and a reply tag | A reaction on the parent, if it is in the same conversation (at most 32 bytes, at most 20 distinct values per message) |
| `TAGMSG` with `+draft/unreact` (or `+unreact`) and a reply tag | Removes that sender's reaction (all of them if the value is empty) |
| `TAGMSG` with `+dsc/delete=<msgid>` | Deletes the target if the sender wrote it, in the same conversation |
| DM `PRIVMSG` with `+dsc/e2e` | An end-to-end encrypted message: stored as the envelope it carries, but never indexed for search, previewed, parsed for mentions or keywords, used as a quote source, or pushed with text. An edit must match its target's state (encrypted edits only for encrypted messages, plain for plain). |
| DM `PRIVMSG` with `+dsc/e2e-state=on` or `off` | Also records that DM's encryption state (`GET /v1/e2ee/dms/{peer}`); the line itself is an ordinary message |
| `TAGMSG` with only `+typing` or other tags | Dropped. Typing is never stored. |
| `JOIN` | Grants channel membership (durable across disconnects). The first `JOIN` marks existing history read. The server-set `dsc/op` tag sets operator status. |
| `PART`, `KICK` | Revokes channel membership and operator status |
| `OP`, `DEOP` (org mode) | Sets a member's channel operator status |
| `ARCHIVE`, `UNARCHIVE` (org mode) | Marks the channel read-only, or writable again |
| `RENAME` (org mode) | Moves everything to the new channel name and keeps the old name as an alias |

Records are processed in file order and de-duplicated by `msgid`. Malformed lines and records with an unknown `v` are skipped.

During ingest the sidecar also keeps read markers (a sender's own message marks the conversation read up to it), fills the Activity feed (mentions, user-group mentions, `@channel` / `@everyone` broadcasts, `@here`, keyword matches, replies in followed threads, reactions), keeps the FTS5 search index in step with edits and deletes, queues link-preview jobs, and (with `[push]`) queues Web Push notifications. The push rule, in order: mentions and keywords, then replies in followed threads, then DMs, then top-level messages in channels and group DMs whose notify level is `all` ([API.md, "Web Push"](docs/API.md#web-push)).

dsc-ircd still serves live channel scrollback (`CHATHISTORY`). The sidecar serves pages of any conversation the caller can see, channel **tags** (reply parents, reply counts, reactions, edit, delete and pin state, files, previews) for message ids a client already has, and everything above, only to accounts that can currently see the conversation.

## Running

The sidecar must run as the same Unix user as dsc-ircd, because the event log is `0600`. Turn the log on in the dsc-ircd config:

```toml
[event_log]
enabled = true
path = "./data/events.ndjson"
```

Then:

```sh
cp config.example.toml config.toml   # edit paths
cargo build --release
./target/release/toight-sidecar --config config.toml
```

`--config` defaults to `./config.toml`. Logs go to stderr. `SIGINT` or `SIGTERM` shuts down cleanly. The sidecar can start before the event log exists and picks it up when it appears. `GET /health` answers `{"ok": true}` without authentication.

A systemd unit is in [docs/dev/operations.md](../docs/dev/operations.md#systemd-units).

## Configuration

See [config.example.toml](config.example.toml) for an annotated file, and [docs/dev/configuration.md](../docs/dev/configuration.md#sidecar-config-file) for every key with its default and validation.

Required keys: `event_log`, `db`, `accounts_file`. Common optional ones: `bind` (default `127.0.0.1:7680`), `cors_origin` (split installs), `session_secret_file` and `persist_sessions` (reload-safe sign-in), `irc_upstream` (scheduled send), `[push]` (Web Push), `[link_previews]`, `[[groups]]`, `group_admins`.

`accounts_file` holds `[[accounts]]` entries with `name` and `password`, the same shape as dsc-ircd's config, so it may point at the dsc-ircd config. It is read at startup; restart the sidecar after changing accounts.

Upgrading an existing database is automatic and idempotent: new tables and columns are added on start, and one-time backfills (search index, read markers, Activity, thread mentions) run once from the rows already stored.

## Security posture

- **TLS is the operator's reverse proxy.** The service speaks plain HTTP and binds loopback by default. Do not expose it directly.
- The database holds DMs. Its file is created `0600` and its parent directory is set to `0700`, so give it a directory of its own.
- Uploads live in `files_dir`, forced to `0700`, each file `0600` under a random id. Display names are never used as paths. Downloads are sent with `nosniff`, `Content-Security-Policy: sandbox`, and `inline` disposition only for PNG, JPEG, GIF, and WebP (detected from magic bytes). Custom emoji and avatars follow the same rules in their own directories.
- Tokens are random 32-byte values with a TTL, keyed by their SHA-256. With `persist_sessions = true` only those hashes (with account and expiry) are written to the database. Failed logins are rate limited. Passwords, tokens, and IRC tickets are never logged.
- IRC session tickets are off unless `session_secret_file` names dsc-ircd's `[org] session_secret_file`. The sidecar refuses a secret file that is missing, shorter than 32 bytes, or readable by group or others, and never creates or chmods it. Never commit it or copy it into a config file.
- Web Push is off unless `[push]` is set. The VAPID private key is created `0600` on first start (an existing key readable by group or others is refused) and must never be committed; replacing it invalidates every subscription. Payloads are encrypted end to end (`aes128gcm`) but pass through the browser vendors' push services, so by default they carry only the sender, conversation, and message id; `push_preview = true` adds the message text. Endpoints must be `https://` on public hosts; redirects are not followed; endpoint URLs are never logged.
- A DM is visible only to its two accounts. Channel messages, tags, threads, search hits, files, pins, bookmarks, saves, Activity, and group-DM metadata are visible only to current members. Removing someone else's bookmark needs channel operator status, read from org-mode `JOIN` (`dsc/op`) and `OP` / `DEOP` records; so does editing a channel description. A channel archived on IRC (`MODE +A`, logged as `ARCHIVE` / `UNARCHIVE`) is read-only here too: uploads, file deletes, pins, bookmarks, and new scheduled messages answer `403 channel is archived`; reads keep working. Search applies visibility inside the SQL query.
- A channel renamed on IRC (org-mode `RENAME` record) keeps everything: ingest moves every channel-keyed row to the new name in one transaction, and the old names stay aliases that resolve for the channel's current members only (`GET /v1/channels/renames`, `in:#old`, old links).
- Link previews are fetched by the sidecar behind an SSRF guard, and preview images are served by the sidecar, so browsers never contact linked sites.
- End-to-end encrypted DMs are off unless `[e2ee]` is set. The `/v1/e2ee` directory then stores public keys, device lists signed by each account's key (checked on write), and opaque link answers; it never holds a private key. Every write is scoped to the caller's own account; link requests and resets are rate limited. Encryption protects against someone reading the server's data. It cannot protect people if the operator changes the client the server serves.

The full model: [docs/dev/security.md](../docs/dev/security.md).

## Event log rotation

Follow dsc-ircd's rule: stop the daemon before moving, truncating, or replacing the log, and let the sidecar finish reading it first. The sidecar notices a shorter file or a new inode, starts again from the beginning, and skips what it has already stored by `msgid`. Its read offset and the file's inode are saved in the same transaction as the rows. Steps: [docs/dev/operations.md](../docs/dev/operations.md#event-log-growth).

## API

[docs/API.md](docs/API.md) documents every route, with a route index at the top. In short:

- `POST /v1/session` signs in with an account and password and returns a bearer token (and an IRC ticket when tickets are on). Every other route except `GET /health` needs `Authorization: Bearer <token>`.
- `conv` parameters are `#channel` or `@peer` (the caller's DM with `peer`).
- Errors are `{"error": "..."}` with a matching status. A resource the caller may not see answers `404`, the same as a missing one.
- `GET /v1/changes` is a long poll (up to 25 s) that names which data changed, so clients refetch it through the normal routes. A reverse proxy in front of the sidecar needs a read timeout above 25 s (nginx's default 60 s is fine); the bundled gateway allows 40 s.

## Scheduled send

With `irc_upstream` set (and `session_secret_file`, which it requires), `/v1/scheduled` keeps a per-account queue of messages to post later (at most 50 pending each, author only). A delivery worker in the sidecar posts each one when it is due as an ordinary IRC client: it mints a two-minute session ticket for the author, connects to `irc_upstream` over TLS (`ircs://`) or WSS (`wss://`), signs in with SASL PLAIN, joins the channel if the author is still a member account, sends the message (as one `draft/multiline` batch when the server offers it, otherwise one `PRIVMSG` per line, with `+draft/reply` for a thread reply), confirms with `PING`, and marks the row `sent` or `failed` with a readable reason. No password is stored and there is no daemon plugin. Since dsc-ircd allows one connection per account, a delivery briefly replaces the author's live connection; the web client reconnects on its own. Details in [docs/API.md](docs/API.md#scheduled-send).

## Reminders

`/v1/reminders` keeps personal reminders (at most 200 open per account, owner only), optionally about a message. A worker fires each one once when it is due (`pending` → `due`), after do-not-disturb and quiet hours end, publishes a `reminders` change, and with `[push]` queues a `reminder` push. A linked message that was deleted or is no longer visible is never shown. Details in [docs/API.md](docs/API.md#reminders).

## Link previews

With `[link_previews] enabled` (the default), a worker fetches a preview (title, description, site name, image) for up to three links in each new message, outside code, and attaches it to the message object as `previews`; a `previews` change tells clients to refetch. Only fresh messages are queued (never replayed history), and fetching is SSRF-guarded: public addresses on ports 80 and 443 only (resolved, checked, and pinned for the connection), at most 3 redirects, no proxy or cookies, a 5 s timeout, 512 KiB of HTML, and 2 MiB PNG, JPEG, GIF, or WebP images that the sidecar serves itself. The cache (24 h; failures 1 h) is bounded. Authors can remove previews from their own messages, and each account can turn them off. `allow_private = true` exists for local tests only. Details in [docs/API.md](docs/API.md#link-previews).

## Group DMs

A group DM is an ordinary private (`+i`) dsc-ircd channel named `#gdm-<id>`. `POST /v1/group-dms` picks the name and stores the metadata (display name up to 80 characters, intended members, creator); the client creates the channel, JOINs, and INVITEs. The sidecar never creates IRC channels. Asking again for the same member set returns the existing unnamed group DM instead of a second one. Access follows event-log membership (`JOIN` grants, `PART` / `KICK` revoke; non-members get `404`), with the creator also allowed in while nobody has joined yet.

`GET /v1/channels` stays a plain list of channel names and **hides every channel whose name starts with `#gdm-`** (any case); group DMs are listed by `GET /v1/group-dms` instead.

## Testing

See [docs/TESTING.md](docs/TESTING.md).

## License

Program source (`src/`, `tests/`, `tools/`, `Cargo.toml`, `Cargo.lock`) is AGPL-3.0-only. Everything else in this directory, including this README, `docs/`, and `config.example.toml`, is CC-BY-SA-4.0. See [LICENSE](LICENSE).
