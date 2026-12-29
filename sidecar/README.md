# ircd-history

A history sidecar for [dsc-ircd](https://github.com/decisionsciencecorp/ircd). It runs as its own process beside the
daemon, reads dsc-ircd's local event log, and serves what an org-chat client
needs beyond plain IRC over a small authenticated JSON API: direct-message
history, thread replies, reactions, unread markers, an activity feed,
full-text search (with `has:file` / `has:link` / `has:pin` / `has:reaction`
filters), file uploads, message edits and deletes, pins, conversation
bookmarks, saved messages, group-DM metadata, channel descriptions, member
lists that include offline accounts, and archived (read-only) channels.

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
| `PRIVMSG` with `+dsc/quote=<msgid>` | A forward: the message quotes that msgid (a well-formed id only). Each reader gets the quote only if they can see the source conversation now (`docs/API.md`, "Forwarded messages") |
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
user-group mentions, `@channel` / `@everyone` broadcasts, `@here`, keyword
matches, replies in followed threads, reactions), keeps an FTS5 search index
in step with edits and deletes, and (with `[push]`) queues Web Push
notifications by one rule: mentions and keywords, then replies in followed
threads, then DMs, then top-level messages in channels and group DMs whose
notify level is `all` (see [docs/API.md](docs/API.md#web-push)).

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
`session_ttl_secs` (default 3600), `remember_ttl_secs` (default 30 days),
`persist_sessions` (default `false`), optional `session_secret_file` and
`irc_ticket_ttl_secs` (default 300) for IRC session tickets, optional
`cors_origin`, `files_dir`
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
- Tokens are random 32-byte values with a TTL, keyed by their SHA-256. With
  `persist_sessions = true` only those hashes (with account and expiry) are
  written to the database. Failed logins are rate limited. Passwords, tokens,
  and IRC tickets are never logged.
- IRC session tickets are off unless `session_secret_file` names the
  daemon's `[org] session_secret_file`. The sidecar refuses a secret file that
  is missing, shorter than 32 bytes, or readable by group or others, and never
  creates or chmods it. Never commit it or copy it into a config file.
- Web Push is off unless `[push]` is set. The VAPID private key is created
  `0600` on first start (an existing key readable by group or others is
  refused) and must never be committed; replacing it invalidates every
  browser subscription. Payloads are encrypted end to end (`aes128gcm`) but
  pass through the browser vendors' push relays, so by default they carry
  only the sender, conversation, and message id; `push_preview = true` adds
  the message text. Endpoints must be `https://` on public hosts; redirects
  are not followed; endpoint URLs are never logged.
- A DM is visible only to its two accounts. Channel messages, tags, threads,
  search hits, files, pins, bookmarks, saves, activity, and group-DM metadata are
  visible only to current members. Removing someone else's bookmark needs
  channel operator status, read from org-mode `JOIN` (`dsc/op`) and
  `OP` / `DEOP` records; so does editing a channel description. A channel
  archived on IRC (`MODE +A`, logged as `ARCHIVE` / `UNARCHIVE`) is
  read-only here too: uploads, file deletes, pins, bookmarks, and new
  scheduled messages answer `403 channel is archived`; reads keep working.
  Search applies visibility inside the SQL query.
- A channel renamed on IRC (org-mode `RENAME` record) keeps everything:
  ingest moves every channel-keyed row to the new name in one transaction,
  and the old names stay aliases that resolve for the channel's current
  members only (`GET /v1/channels/renames`, `in:#old`, old links).

### Event log rotation

Follow dsc-ircd's rule: stop the daemon before truncating or replacing the
log. The sidecar notices a shorter file or a new inode, starts again from the
beginning, and skips what it has already stored by `msgid`. Its read offset
and the file's inode are saved in the same transaction as the rows.

## API

See [docs/API.md](docs/API.md). In short:

```
GET    /health
POST   /v1/session                      {"account","password","remember"?} -> {"token","account","expires_in","irc_ticket"?}
POST   /v1/session/irc-ticket           -> {"ticket","account","expires_in"} (404 without session_secret_file)
DELETE /v1/session
GET    /v1/dms
GET    /v1/dms/{peer}/messages?before=<msgid>&limit=N
GET    /v1/channels/{channel}/tags?msgids=a,b,c
GET    /v1/threads/{msgid}
GET    /v1/threads?before=<root msgid>&limit=N      (threads you follow)
GET    /v1/threads/following?limit=N    -> {"roots","unfollowed","has_more"}
POST   /v1/threads/{msgid}/read
PUT    /v1/threads/{msgid}/follow
DELETE /v1/threads/{msgid}/follow
GET    /v1/people
GET    /v1/profiles                     -> {"profiles":[{account,display_name,title,bio,timezone,avatar_id,status_emoji,status_text,status_expires_at}]}
PUT    /v1/profile                      {"display_name"?,"title"?,"bio"?,"timezone"?}  (own profile only)
PUT    /v1/profile/avatar               multipart, one file field "avatar" (PNG/JPEG/WebP, <= 2 MiB)
DELETE /v1/profile/avatar
GET    /v1/profiles/{account}/avatar
PUT    /v1/profile/status               {"emoji"?,"text"?,"expires_at"?}
DELETE /v1/profile/status
GET    /v1/channels
GET    /v1/channels/details             -> {"channels":[{name,archived,archived_at,archived_by,description,is_op}]}
PUT    /v1/channels/{channel}/meta      {"description"} (channel operators)
GET    /v1/channels/{channel}/members   -> {"channel","members":[{account,is_op}]}
GET    /v1/messages?conv=<conv>&before=<msgid>&limit=N
GET    /v1/messages/{msgid}/context?limit=N
GET    /v1/quotes?msgids=a,b,c          (quotes of forwarded messages, per caller)
GET    /v1/unread
POST   /v1/read                         {"conv","msgid"?}
POST   /v1/unread                       {"conv","msgid"}
GET    /v1/unreads/feed?include_muted=0&limit_per_conv=50
POST   /v1/read/all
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
GET    /v1/bookmarks?conv=<conv>
POST   /v1/bookmarks                    {"conv","title","url"}
DELETE /v1/bookmarks/{id}
GET    /v1/saves?before=<id>&limit=N
PUT    /v1/saves/{msgid}                {"done"?}
DELETE /v1/saves/{msgid}
GET    /v1/drafts[?conv=<conv>&reply_to=<msgid>]
PUT    /v1/drafts                       {"conv","reply_to"?,"text"}  ("" deletes)
DELETE /v1/drafts?conv=<conv>&reply_to=<msgid>
GET    /v1/sent?before=<id>&limit=N
GET    /v1/scheduled[?status=pending|sent|failed|canceled]   (irc_upstream only)
POST   /v1/scheduled                    {"conv","reply_to"?,"broadcast"?,"text","send_at"}
PATCH  /v1/scheduled/{id}               {"text"?,"send_at"?,"send_now"?}
DELETE /v1/scheduled/{id}               (cancels a pending row; removes a finished one)
GET    /v1/reminders[?state=open|pending|due|done]  -> {"reminders","due_count","max_open"}
POST   /v1/reminders                    {"text"?,"msgid"?,"due_at"}  (text or msgid)
PATCH  /v1/reminders/{id}               {"text"?,"due_at"?,"state"?: "done"|"pending"}
DELETE /v1/reminders/{id}
GET    /v1/group-dms
POST   /v1/group-dms                    {"members":[2-8 others],"display_name"?}
GET    /v1/group-dms/{conv}
PATCH  /v1/group-dms/{conv}             {"display_name": "..." | "" | null}
GET    /v1/groups
PUT    /v1/groups/{handle}              {"members":[...],"description"?}  (group_admins)
DELETE /v1/groups/{handle}              (group_admins; not config groups)
GET    /v1/mutes
PUT    /v1/mutes/{conv}                 {"mute_mentions"?}
DELETE /v1/mutes/{conv}
GET    /v1/preferences/notifications
PUT    /v1/preferences/notifications    {"dnd_until"?,"quiet_start"?,"quiet_end"?,"quiet_tz"?,"desktop_mode"?,"notify_level"?,"notify_threads"?,"keywords"?}
GET    /v1/preferences/link-previews  -> {"enabled","available"}
PUT    /v1/preferences/link-previews  {"enabled": bool}
DELETE /v1/messages/{msgid}/previews  (author only)
GET    /v1/previews/images/{id}       (image bytes; who can see a message using it)
GET    /v1/notify-levels
PUT    /v1/notify-levels/{channel}      {"level": "all" | "mentions"}
DELETE /v1/notify-levels/{channel}
GET    /v1/sidebar/sections
PUT    /v1/sidebar/sections             {"sections":[{"id","name","collapsed","convs":[...]}]}  (whole list)
GET    /v1/changes?since=<cursor>&wait=<secs<=25>&client=<id>  -> {"cursor","changes":[{"topic","conv"?}]} | {"cursor","reset":true}
```

`GET /v1/changes` is a long poll (hints only: clients refetch through the
routes above). A reverse proxy in front of the sidecar needs a read timeout
above 25 s for it (nginx's default 60 s is fine); the bundled gateway
allows 40 s.

`conv` is `#channel` or `@peer` (the caller's DM with `peer`).

### Scheduled send

With `irc_upstream` set (and `session_secret_file`, which it requires),
`/v1/scheduled` keeps a per-account queue of messages to post later (at most
50 pending each, author-only). A delivery worker in the sidecar posts each
one when it is due as an ordinary IRC client: it mints a two-minute session
ticket for the author, connects to `irc_upstream` over TLS (`ircs://`) or
WSS (`wss://`), signs in with SASL PLAIN, joins the channel if the author is
still a member account, sends `PRIVMSG` (with `+draft/reply` for a thread
reply), confirms with `PING`, and marks the row `sent` or `failed` with a
readable reason. No password is stored and there is no daemon plugin. Since
the daemon allows one connection per account, a delivery briefly replaces
the author's live connection; the web client reconnects on its own. Details
in [docs/API.md](docs/API.md#scheduled-send).

### Reminders

`/v1/reminders` keeps personal reminders (at most 200 open per account,
owner-only), optionally about a message. A worker fires each one once when
it is due (`pending` → `due`), after do-not-disturb and quiet hours end,
publishes a `reminders` change, and with `[push]` queues a `reminder` push.
A linked message that was deleted or is no longer visible is never shown.

A thread reply tagged `+dsc/broadcast` ("Also send to #channel") is stored
with `broadcast: true`: it also appears in `top_level` pages, counts as
unread, and alerts at level `all`, once per person.

### Link previews

With `[link_previews] enabled` (the default), a worker fetches a preview
(title, description, site name, image) for up to three links in each new
message, outside code, and attaches it to the message object as
`previews`; a `previews` change tells clients to refetch. Only fresh
messages are queued (never replayed history), and fetching is SSRF-guarded:
public addresses on ports 80/443 only (resolved, checked, and pinned for the
connection), at most 3 redirects, no proxy or cookies, a 5 s timeout, 512 KiB
of HTML, and 2 MiB PNG/JPEG/GIF/WebP images that the sidecar serves itself.
The cache (24 h; failures 1 h) is bounded. Authors can remove previews from
their own messages, and each account can turn them off. `allow_private =
true` exists for local tests only. Details in
[docs/API.md](docs/API.md#link-previews).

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
