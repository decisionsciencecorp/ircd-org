# ircd-history

A history sidecar for [dsc-ircd](https://github.com/decisionsciencecorp/ircd). It runs as its own process beside the
daemon, reads dsc-ircd's local event log, and serves what an org-chat client
needs beyond plain IRC over a small authenticated JSON API: direct-message
history, thread replies, reactions, unread markers, an activity feed,
full-text search, file uploads, message edits and deletes, pins, saved
messages, and group-DM metadata.

It is not an IRCd plugin and does not link against the ircd crate. The only
interface is the event log file (`docs/EVENT-LOG.md` on the ircd `org-chat`
branch). The sidecar opens that file read-only and never reads dsc-ircd's
own history database.

This tree lives in [ircd-org](https://github.com/decisionsciencecorp/ircd-org) under `sidecar/`. Install shapes — monolith, or web client on a separate host — are in the parent [INSTALL](../docs/INSTALL.md) guide. Requirements are in [REQUIREMENTS](../docs/REQUIREMENTS.md).

## What it keeps

| Event | Kept as |
|---|---|
| Channel `PRIVMSG` / `NOTICE` | Message in that channel |
| Nick `PRIVMSG` / `NOTICE` between two logged-in accounts | Message in the DM conversation of that account pair |
| Nick message where either side has no SASL account | Not stored |
| `PRIVMSG` with `+draft/reply` (or `+reply`) | Thread reply, if the parent is in the same conversation. A reply to a reply joins the root's thread. |
| `PRIVMSG` with `+dsc/edit=<msgid>` | Not a new message: replaces the target's text if the sender wrote it, in the same conversation |
| `PRIVMSG` with `+dsc/file=<id>` | Message linked to an upload, if the sender uploaded that file to the same conversation |
| `TAGMSG` with `+draft/react` (or `+react`) and a reply tag | Reaction on the parent, if it is in the same conversation (at most 32 bytes, at most 20 distinct values per message) |
| `TAGMSG` with `+dsc/delete=<msgid>` | Deletes the target if the sender wrote it, in the same conversation |
| `TAGMSG` with `+draft/unreact` (or `+unreact`) and a reply tag | Removes that sender's reaction (all of them if the value is empty) |
| `TAGMSG` with only `+typing` or other tags | Dropped. Typing is never stored. |
| `JOIN` | Grants channel membership (durable across disconnects). The first JOIN marks existing history read. |
| `PART`, `KICK` | Revokes channel membership |

Records are processed in file order and de-duplicated by `msgid`. Malformed
lines and records with an unknown `v` are skipped.

During ingest the sidecar also keeps read markers (a sender's own message
marks the conversation read up to it), fills the activity feed (mentions,
thread replies, reactions), keeps an FTS5 search index in step with
edits and deletes, and (with `[push]`) queues Web Push notifications for new
DMs and mentions.

dsc-ircd still serves live channel scrollback (`CHATHISTORY`). The sidecar
also serves pages of any conversation the caller can see, channel **tags**
(reply parents, reply counts, reactions, edit/delete/pin state, files) for
message ids a client already has, and everything above, only to accounts
that can currently see the conversation.

## Running

Requirements: the sidecar must run as the same Unix user as dsc-ircd, because
the event log is `0600`. Turn the log on in the ircd config:

```toml
[event_log]
enabled = true
path = "./data/events.ndjson"
```

Then:

```sh
cp config.example.toml config.toml   # edit paths
cargo build --release
./target/release/ircd-history --config config.toml
```

`--config` defaults to `./config.toml`. Logs go to stderr. `SIGINT` or
`SIGTERM` shuts down cleanly. The sidecar can start before the event log
exists and picks it up when it appears.

### Configuration

See `config.example.toml`. Keys: `bind` (default `127.0.0.1:7680`),
`event_log`, `db`, `accounts_file`, `poll_ms` (default 250),
`session_ttl_secs` (default 3600), optional `cors_origin`, `files_dir`
(default: a `files` directory beside `db`), `max_upload_bytes` (default
20 MiB), and an optional `[push]` table: `vapid_key_file`, `subject`, and
`push_preview` (default `false`).

Upgrading an existing database is automatic and idempotent: new tables and
columns are added on start, and the search index, read markers, and activity
feed are built once from the rows already stored.

`accounts_file` holds `[[accounts]]` entries with `name` and `password`, the
same shape as dsc-ircd's config, so it may point at the ircd config. It is
read at startup; restart the sidecar after changing accounts.

### Security posture

- **TLS is the operator's reverse proxy.** The service speaks plain HTTP and
  binds loopback by default. Do not expose it directly.
- The database holds DMs. Its file is created `0600` and its parent directory
  is set to `0700`, so give it a directory of its own.
- Uploads live in `files_dir`, forced to `0700`, each file `0600` under a
  random id. Display names are never used as paths. Downloads are sent with
  `nosniff`, `Content-Security-Policy: sandbox`, and `inline` disposition only
  for PNG, JPEG, GIF, and WebP (detected from magic bytes).
- Tokens are random 32-byte values held only in memory with a TTL. Failed
  logins are rate limited. Passwords and tokens are never logged.
- Web Push is off unless `[push]` is set. The VAPID private key is created
  `0600` on first start (an existing key readable by group or others is
  refused) and must never be committed; replacing it invalidates every
  browser subscription. Payloads are encrypted end to end (`aes128gcm`) but
  pass through the browser vendors' push relays, so by default they carry
  only the sender, conversation, and message id; `push_preview = true` adds
  the message text. Endpoints must be `https://` on public hosts; redirects
  are not followed; endpoint URLs are never logged.
- A DM is visible only to its two accounts. Channel messages, tags, threads,
  search hits, files, pins, saves, activity, and group-DM metadata are
  visible only to current members. Search applies visibility inside the SQL query.

### Event log rotation

Follow dsc-ircd's rule: stop the daemon before truncating or replacing the
log. The sidecar notices a shorter file or a new inode, starts again from the
beginning, and skips what it has already stored by `msgid`. Its read offset
and the file's inode are saved in the same transaction as the rows.

## API

See [docs/API.md](docs/API.md). In short:

```
GET    /health
POST   /v1/session                      {"account","password"} -> {"token","account","expires_in"}
DELETE /v1/session
GET    /v1/dms
GET    /v1/dms/{peer}/messages?before=<msgid>&limit=N
GET    /v1/channels/{channel}/tags?msgids=a,b,c
GET    /v1/threads/{msgid}
GET    /v1/people
GET    /v1/channels
GET    /v1/messages?conv=<conv>&before=<msgid>&limit=N
GET    /v1/messages/{msgid}/context?limit=N
GET    /v1/unread
POST   /v1/read                         {"conv","msgid"?}
POST   /v1/unread                       {"conv","msgid"}
GET    /v1/activity?before=<id>&limit=N
POST   /v1/activity/read
GET    /v1/search?q=<query>&limit=N&offset=N
POST   /v1/files?conv=<conv>&name=<filename>   (raw bytes)
GET    /v1/files?conv=<conv>&limit=N
GET    /v1/files/{id}
DELETE /v1/files/{id}
GET    /v1/pins?conv=<conv>
PUT    /v1/pins/{msgid}
DELETE /v1/pins/{msgid}
GET    /v1/saves?before=<id>&limit=N
PUT    /v1/saves/{msgid}                {"done"?}
DELETE /v1/saves/{msgid}
GET    /v1/group-dms
POST   /v1/group-dms                    {"members":[2-8 others],"display_name"?}
GET    /v1/group-dms/{conv}
PATCH  /v1/group-dms/{conv}             {"display_name": "..." | "" | null}
```

`conv` is `#channel` or `@peer` (the caller's DM with `peer`).

### Group DMs

A group DM is an ordinary private (`+i`) dsc-ircd channel named
`#gdm-<id>`. `POST /v1/group-dms` picks the name and stores the metadata
(display name up to 80 characters, intended members, creator); the client
creates the channel, JOINs, and INVITEs. The sidecar never creates IRC
channels. Asking again for the same member set returns the existing unnamed
group DM instead of a second one. Access follows event-log membership
(`JOIN` grants, `PART`/`KICK` revoke; non-members get `404`), with the
creator also allowed in while nobody has joined yet.

`GET /v1/channels` stays a plain list of channel names and **hides every
channel whose name starts with `#gdm-`** (any case); group DMs are listed by
`GET /v1/group-dms` instead.

## Testing

See [docs/TESTING.md](docs/TESTING.md).

## License

Program source (`src/`, `tests/`, `tools/`, `Cargo.toml`, `Cargo.lock`) is
AGPL-3.0-only. Everything else, including this README, `docs/`, and
`config.example.toml`, is CC-BY-SA-4.0. See `LICENSE`.
