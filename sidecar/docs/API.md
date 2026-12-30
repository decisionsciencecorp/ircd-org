# toight-sidecar HTTP API

`toight-sidecar` serves Toight's JSON API next to the dsc-ircd IRC server.
It reads the server's event log for history and serves it to signed-in
accounts, along with per-account data (read markers, drafts, preferences,
and so on).

JSON over HTTP/1.1. Response bodies are JSON, with these exceptions:
binary downloads (files, emoji, avatars, preview images), empty `204`
answers, an empty `405` for a known route with the wrong method, and a
plain-text `413` when a body is over a route's size limit. Errors look like:

```json
{"error": "missing or invalid bearer token"}
```

## Contents

- [Route index](#route-index)
- [Transport](#transport)
- [Authentication](#authentication)
- [Conversations and visibility](#conversations-and-visibility)
- [Message object](#message-object)
- [Routes](#routes): sessions, DMs, channel tags, threads
- [Directory and conversations](#directory-and-conversations)
- [Unread markers](#unread-markers)
- [Activity](#activity)
- [User groups](#user-groups)
- [Search](#search)
- [Files](#files)
- [Custom emoji](#custom-emoji)
- [Profiles](#profiles)
- [Edits and deletes](#edits-and-deletes)
- [Forwarded messages](#forwarded-messages)
- [Link previews](#link-previews)
- [Pins](#pins)
- [Bookmarks](#bookmarks)
- [Saves](#saves)
- [Drafts and sent](#drafts-and-sent)
- [Scheduled send](#scheduled-send)
- [Reminders](#reminders)
- [Group DMs](#group-dms)
- [Mutes and do-not-disturb](#mutes-and-do-not-disturb)
- [Sidebar sections](#sidebar-sections)
- [Calls](#calls)
- [Web Push](#web-push)
- [Change feed](#change-feed)
- [Status codes](#status-codes)

## Route index

Every route the sidecar serves, in the order documented below. All routes
are always registered. Every route except `GET /health` and
`POST /v1/session` needs a bearer token. Scheduled send routes answer `404`
unless `irc_upstream` (with `session_secret_file`) is configured, push
routes unless `[push]` is configured, call routes unless `[calls]` is
configured, and `POST /v1/session/irc-ticket` unless `session_secret_file`
is configured.

| Method | Path | Purpose |
|---|---|---|
| `GET` | [`/health`](#get-health) | Liveness check (no auth) |
| `POST` | [`/v1/session`](#post-v1session) | Sign in; get a bearer token |
| `DELETE` | [`/v1/session`](#delete-v1session) | Sign out (revoke the token) |
| `POST` | [`/v1/session/irc-ticket`](#post-v1sessionirc-ticket) | Mint an IRC session ticket |
| `GET` | [`/v1/dms`](#get-v1dms) | List the caller's DM conversations |
| `GET` | [`/v1/dms/{peer}/messages`](#get-v1dmspeermessagesbeforemsgidlimitn) | Page of a DM conversation |
| `GET` | [`/v1/channels/{channel}/tags`](#get-v1channelschanneltagsmsgidsabc) | Thread, reaction, and edit state for channel messages |
| `GET` | [`/v1/threads/{msgid}`](#get-v1threadsmsgidlimitn) | A message and its replies |
| `GET` | [`/v1/threads`](#get-v1threadsbeforemsgidlimitn) | Threads the caller follows |
| `POST` | [`/v1/threads/{msgid}/read`](#post-v1threadsmsgidread) | Mark a thread read |
| `PUT` | [`/v1/threads/{msgid}/follow`](#put-v1threadsmsgidfollow) | Follow a thread |
| `DELETE` | [`/v1/threads/{msgid}/follow`](#delete-v1threadsmsgidfollow) | Unfollow a thread |
| `GET` | [`/v1/threads/following`](#get-v1threadsfollowinglimitn) | Compact follow state |
| `GET` | [`/v1/people`](#get-v1people) | Account names and who is paused |
| `GET` | [`/v1/channels`](#get-v1channels) | The caller's channels |
| `GET` | [`/v1/channels/details`](#get-v1channelsdetails) | The caller's channels with metadata |
| `PUT` | [`/v1/channels/{channel}/meta`](#put-v1channelschannelmeta) | Set a channel description (operators) |
| `GET` | [`/v1/channels/{channel}/members`](#get-v1channelschannelmembers) | Channel members and operators |
| `GET` | [`/v1/channels/renames`](#get-v1channelsrenames) | Earlier names of the caller's channels |
| `GET` | [`/v1/messages`](#get-v1messagesconvconvbeforemsgidlimitntop_level1) | Page of any visible conversation |
| `GET` | [`/v1/messages/{msgid}/context`](#get-v1messagesmsgidcontextlimitn) | Messages around one message |
| `GET` | [`/v1/unread`](#get-v1unread) | Unread and mention counts per conversation |
| `POST` | [`/v1/read`](#post-v1read) | Move a read marker forward |
| `POST` | [`/v1/unread`](#post-v1unread) | Mark from a message on as unread |
| `GET` | [`/v1/unreads/feed`](#get-v1unreadsfeedinclude_muted0limit_per_conv50) | Unread messages grouped by conversation |
| `POST` | [`/v1/read/all`](#post-v1readall) | Mark everything read |
| `GET` | [`/v1/activity`](#get-v1activitybeforeidlimitn) | Activity items (mentions, replies, reactions) |
| `POST` | [`/v1/activity/read`](#post-v1activityread) | Mark all Activity items read |
| `GET` | [`/v1/groups`](#get-v1groups) | List user groups |
| `PUT` | [`/v1/groups/{handle}`](#put-v1groupshandle) | Create or replace a user group (admins) |
| `DELETE` | [`/v1/groups/{handle}`](#delete-v1groupshandle) | Delete a user group (admins) |
| `GET` | [`/v1/search`](#get-v1searchqquerylimitnoffsetn) | Full-text message search |
| `POST` | [`/v1/files`](#post-v1filesconvconvnamefilename) | Upload a file |
| `GET` | [`/v1/files/{id}`](#get-v1filesid) | Download a file |
| `GET` | [`/v1/files`](#get-v1filesconvconvlimitn) | Files in a conversation |
| `DELETE` | [`/v1/files/{id}`](#delete-v1filesid) | Delete your upload |
| `GET` | [`/v1/emoji`](#get-v1emoji) | List custom emoji |
| `POST` | [`/v1/emoji`](#post-v1emoji) | Upload a custom emoji |
| `GET` | [`/v1/emoji/{name}/image`](#get-v1emojinameimage) | Custom emoji image |
| `DELETE` | [`/v1/emoji/{name}`](#delete-v1emojiname) | Delete your custom emoji |
| `GET` | [`/v1/profiles`](#get-v1profiles) | Every profile |
| `PUT` | [`/v1/profile`](#put-v1profile) | Update your profile |
| `PUT` | [`/v1/profile/status`](#put-v1profilestatus) | Set your status |
| `DELETE` | [`/v1/profile/status`](#delete-v1profilestatus) | Clear your status |
| `PUT` | [`/v1/profile/avatar`](#put-v1profileavatar) | Upload your avatar |
| `DELETE` | [`/v1/profile/avatar`](#delete-v1profileavatar) | Remove your avatar |
| `GET` | [`/v1/profiles/{account}/avatar`](#get-v1profilesaccountavatar) | An account's avatar image |
| `GET` | [`/v1/quotes`](#get-v1quotesmsgidsabc) | Quotes of forwarded messages |
| `DELETE` | [`/v1/messages/{msgid}/previews`](#delete-v1messagesmsgidpreviews) | Remove link previews from your message |
| `GET` | [`/v1/previews/images/{id}`](#get-v1previewsimagesid) | Link preview image |
| `GET` | [`/v1/preferences/link-previews`](#get-v1preferenceslink-previews) | Your link preview setting |
| `PUT` | [`/v1/preferences/link-previews`](#put-v1preferenceslink-previews) | Change your link preview setting |
| `PUT` | [`/v1/pins/{msgid}`](#put-v1pinsmsgid) | Pin a message |
| `DELETE` | [`/v1/pins/{msgid}`](#delete-v1pinsmsgid) | Unpin a message |
| `GET` | [`/v1/pins`](#get-v1pinsconvconv) | Pins in a conversation |
| `GET` | [`/v1/bookmarks`](#get-v1bookmarksconvconv) | Bookmarks in a conversation |
| `POST` | [`/v1/bookmarks`](#post-v1bookmarks) | Add a bookmark |
| `DELETE` | [`/v1/bookmarks/{id}`](#delete-v1bookmarksid) | Remove a bookmark |
| `PUT` | [`/v1/saves/{msgid}`](#put-v1savesmsgid) | Save a message |
| `DELETE` | [`/v1/saves/{msgid}`](#delete-v1savesmsgid) | Unsave a message |
| `GET` | [`/v1/saves`](#get-v1savesbeforeidlimitn) | Your saved messages |
| `GET` | [`/v1/drafts`](#get-v1drafts) | Your drafts |
| `PUT` | [`/v1/drafts`](#put-v1drafts) | Save or clear a draft |
| `DELETE` | [`/v1/drafts`](#delete-v1draftsconvconvreply_tomsgid) | Delete a draft |
| `GET` | [`/v1/sent`](#get-v1sentbeforeidlimitn) | Your sent messages |
| `GET` | [`/v1/scheduled`](#get-v1scheduledstatusstatus) | Your scheduled messages |
| `POST` | [`/v1/scheduled`](#post-v1scheduled) | Schedule a message |
| `PATCH` | [`/v1/scheduled/{id}`](#patch-v1scheduledid) | Edit, reschedule, or send now |
| `DELETE` | [`/v1/scheduled/{id}`](#delete-v1scheduledid) | Cancel or remove a scheduled message |
| `GET` | [`/v1/reminders`](#get-v1remindersstatestate) | Your reminders |
| `POST` | [`/v1/reminders`](#post-v1reminders) | Create a reminder |
| `PATCH` | [`/v1/reminders/{id}`](#patch-v1remindersid) | Complete, reschedule, or edit a reminder |
| `DELETE` | [`/v1/reminders/{id}`](#delete-v1remindersid) | Delete a reminder |
| `POST` | [`/v1/group-dms`](#post-v1group-dms) | Create (or reuse) a group DM |
| `GET` | [`/v1/group-dms`](#get-v1group-dms) | Your group DMs |
| `GET` | [`/v1/group-dms/{conv}`](#get-v1group-dmsconv) | One group DM |
| `PATCH` | [`/v1/group-dms/{conv}`](#patch-v1group-dmsconv) | Rename a group DM |
| `GET` | [`/v1/mutes`](#get-v1mutes) | Your mutes |
| `PUT` | [`/v1/mutes/{conv}`](#put-v1mutesconv) | Mute a conversation |
| `DELETE` | [`/v1/mutes/{conv}`](#delete-v1mutesconv) | Unmute a conversation |
| `GET` | [`/v1/preferences/notifications`](#get-v1preferencesnotifications) | Your notification preferences |
| `PUT` | [`/v1/preferences/notifications`](#put-v1preferencesnotifications) | Update notification preferences |
| `GET` | [`/v1/notify-levels`](#get-v1notify-levels) | Your per-conversation notify levels |
| `PUT` | [`/v1/notify-levels/{conv}`](#put-v1notify-levelsconv) | Set a conversation's notify level |
| `DELETE` | [`/v1/notify-levels/{conv}`](#delete-v1notify-levelsconv) | Clear a conversation's notify level |
| `GET` | [`/v1/sidebar/sections`](#get-v1sidebarsections) | Your sidebar sections |
| `PUT` | [`/v1/sidebar/sections`](#put-v1sidebarsections) | Replace your sidebar sections |
| `GET` | [`/v1/calls/config`](#get-v1callsconfig) | Whether calls are on (`[calls]` only) |
| `POST` | [`/v1/calls`](#post-v1calls) | Start a call in a DM (`[calls]` only) |
| `GET` | [`/v1/calls`](#get-v1callsactive1) | Your ringing and active calls (`[calls]` only) |
| `GET` | [`/v1/calls/{id}`](#get-v1callsid) | One call, live or ended (`[calls]` only) |
| `POST` | [`/v1/calls/{id}/answer`](#post-v1callsidanswer) | Answer a ringing call (`[calls]` only) |
| `POST` | [`/v1/calls/{id}/decline`](#post-v1callsiddecline) | Decline a ringing call (`[calls]` only) |
| `POST` | [`/v1/calls/{id}/leave`](#post-v1callsidleave) | Hang up (`[calls]` only) |
| `POST` | [`/v1/calls/{id}/signal`](#post-v1callsidsignal) | Send WebRTC setup to the other side (`[calls]` only) |
| `GET` | [`/v1/calls/{id}/signal`](#get-v1callsidsignalafterseqvversionwaitsecs) | Long poll for the other side's setup and call changes (`[calls]` only) |
| `GET` | [`/v1/push/vapid-public-key`](#get-v1pushvapid-public-key) | VAPID public key (`[push]` only) |
| `POST` | [`/v1/push/subscribe`](#post-v1pushsubscribe) | Add a push subscription (`[push]` only) |
| `DELETE` | [`/v1/push/subscribe/{id}`](#delete-v1pushsubscribeid) | Remove a push subscription (`[push]` only) |
| `GET` | [`/v1/push/subscriptions`](#get-v1pushsubscriptions) | Your push subscriptions (`[push]` only) |
| `GET` | [`/v1/changes`](#get-v1changessincecursorwaitsecsclientid) | Long poll for change hints |

## Transport

- The service binds `127.0.0.1:7680` by default. It does **not** speak TLS.
  If clients reach it from anywhere but the same host, terminate TLS in a
  reverse proxy (nginx, Caddy, HAProxy, ...) and keep `bind` on loopback.
- CORS headers are sent only when `cors_origin` is set, and only for a request
  whose `Origin` matches it exactly. Preflight (`OPTIONS` with
  `Access-Control-Request-Method`) is answered with `204`. Allowed methods are
  `GET, POST, PUT, PATCH, DELETE`; allowed headers are
  `authorization, content-type, x-dsc-client` (see [Change feed](#change-feed));
  a preflight also carries `Access-Control-Max-Age: 600`. Responses to the
  allowed origin also carry
  `Access-Control-Expose-Headers: content-disposition` (for file downloads).
  With `cors_origin` set, every response carries `Vary: origin`.

## Authentication

Accounts come from `accounts_file` (`[[accounts]]` `name` / `password`, the
same entries dsc-ircd uses for SASL PLAIN). Names compare ASCII
case-insensitively; passwords are compared in constant time.

Tokens are 32 random bytes, hex encoded (64 characters). They expire after
`session_ttl_secs` (default 3600), or `remember_ttl_secs` (default 30 days,
never shorter than `session_ttl_secs`) for a login with
`"remember": true` ("Stay signed in"). At most 10,000 sessions are live at
once. Active sessions slide: once less than
half the lifetime is left, an authenticated request extends it by a full
lifetime. `DELETE /v1/session` revokes a token at once. Passwords, tokens,
and IRC tickets are never logged.

The sidecar keeps only the SHA-256 of each token, never the token itself.
By default sessions live in memory and a restart signs everyone out. With
`persist_sessions = true` each session (token hash, account, expiry) is also
written to the `sessions` table of the sidecar database and reloaded at
startup, so a restart keeps valid sessions. Revoked and expired sessions are
deleted from the table. Turning `persist_sessions` off deletes every stored
row at the next start.

### IRC session tickets

With `session_secret_file` set to the same file as dsc-ircd's
`[org] session_secret_file`, the sidecar mints **IRC session tickets**: a
short-lived value the browser sends as its SASL PLAIN password instead of
the account password. That is what lets a reloaded page sign back in to IRC
without storing the password anywhere. The format and the daemon's rules are
in the dsc-ircd repository, `docs/protocol.md` § Session tickets:

```text
dsc-t1.<account>.<exp_unix>.<sig>
sig = hex(HMAC-SHA256(key = <secret file bytes>, msg = <account> 0x00 <exp_unix>))
```

- The key is the secret file's exact bytes (no trimming). The file must be a
  regular file with no group or other permission bits (`0600` or `0400`) and
  hold at least 32 bytes, or the sidecar refuses to start. It is never
  chmodded or created by the sidecar.
- If `<secret>.nonce` exists (the daemon's revocation nonce), it is read at
  startup, trimmed, and appended to the signed message as `0x00 <nonce>`.
  It must also be a private (`0600` or `0400`) regular file and not empty
  after trimming, or the sidecar refuses to start. After writing a new
  nonce, restart **both** the daemon and the sidecar.
- A ticket expires after `irc_ticket_ttl_secs` (default 300, 1 to 3600;
  anything else refuses startup), or with the bearer session, whichever is
  first.
- The sidecar only mints. The daemon checks the signature (constant time),
  expiry, and account.
- An account whose name contains `.`, whitespace, or control characters
  cannot carry a ticket; it still gets a bearer token.

Without `session_secret_file`, login is password-only, exactly as before:
no `irc_ticket` in the login response, and `POST /v1/session/irc-ticket`
answers `404`.

Every route except `GET /health` and `POST /v1/session` needs:

```
Authorization: Bearer <token>
```

The `Bearer` scheme name is case-insensitive. A missing, malformed,
expired, or revoked token gets `401` with `WWW-Authenticate: Bearer`.

### Login rate limit

Failed logins are counted per account name (5 per 60 s) and globally
(100 per 60 s). Over either limit, `POST /v1/session` returns `429` until the
window passes, even for correct credentials. A success clears that name's
counter.

## Conversations and visibility

- A **DM conversation** is the unordered pair of SASL accounts
  (`account`, `target_account` in the event log). Only those two accounts can
  read it. DMs where either side was not logged in are not stored.
- A **channel** is readable through this API (messages, tags, threads,
  search, files, pins, ...) only by accounts that are **currently** members: a `JOIN` in the event log grants
  membership, `PART` and `KICK` revoke it, disconnecting does not.
- Channel names and account names compare ASCII case-insensitively.
- **Channel operators** (org mode) come from the event log too: an org-mode
  `JOIN` record's server-set `dsc/op` tag (`"1"` operator, `"0"` not; absent
  means not an operator) states the joiner's status, `OP` / `DEOP` records
  change a current member's status (an `OP` for a non-member is ignored), and
  `PART` / `KICK` end it. Only the exact key `dsc/op` counts; a client
  `+dsc/op` tag is ignored. Operator status only matters for removing other
  people's [bookmarks](#bookmarks) and for editing a channel's
  [description](#put-v1channelschannelmeta).
- **Archived channels** (org mode, `MODE #c +A`) come from `ARCHIVE` /
  `UNARCHIVE` records in the event log; `account` there is the operator who
  acted, and they change no one's membership. An archived channel is
  read-only here too: see [Archived channels](#archived-channels).

### Conversation addresses (`conv`)

Most routes name a conversation with one `conv` string, in requests and in
responses:

| `conv` | Meaning |
|---|---|
| `#channel` | That channel. Responses use the lowercased name. |
| `@peer` | The caller's DM with account `peer`. Responses use the lowercased peer name, from the caller's point of view (alice sees `@bob`, bob sees `@alice`). A DM with yourself (notes to self) is `@<your account>`. |

A `conv` must start with `#` or `@`, be 2 to 257 bytes, and have no
whitespace, control characters, or commas; a peer may not contain `@`,
`#`, or `!`. Anything else is `400`.
URL-encode it in query strings (`%23lab`, `%40bob`).

Every route below requires the bearer token and checks visibility. A
conversation, message, or file the caller cannot see answers `404`, the
same as one that does not exist.

## Message object

```json
{
  "msgid": "dse-1798470000000-17",
  "ts": "2026-12-28T15:04:09.870Z",
  "command": "PRIVMSG",
  "prefix": "bob!bob@198.51.100.4",
  "account": "bob",
  "target": "alice",
  "target_account": "alice",
  "text": "got a minute?",
  "tags": {"+draft/reply": "dse-1798470000000-12"},
  "reply_to": "dse-1798470000000-12",
  "reply_count": 0,
  "reactions": [
    {"reaction": "👍", "count": 1, "accounts": ["alice"]}
  ],
  "edited": false,
  "deleted": false,
  "pinned": false,
  "file": null,
  "broadcast": false,
  "previews": []
}
```

- `ts` is for display; order is the event log's file order.
- `account` is the sender's SASL account (`null` if none was recorded);
  `target_account` is the DM recipient's account, `null` in channels.
- `text` may contain line breaks (`\n`): an org-mode multiline message
  (IRCv3 `draft/multiline`, dsc-ircd `docs/EVENT-LOG.md` § 13) is one message whose text
  is the combined value, blank lines between paragraphs included, up to
  16384 bytes. Search, mentions, and keywords treat a line break as
  whitespace; an edit's text may be multiline too. Older web clients sent
  block markup (lists, quotes, code) as one line with U+2028 between lines;
  such text is stored as sent.

  ```json
  {"msgid": "dsc4190", "command": "PRIVMSG", "account": "alice", "target": "#lab",
   "text": "Plan for Monday:\n\n- ship the release\n- write the notes"}
  ```
- `tags` holds the client-only tags as recorded, minus `+typing`.
- `reply_to` is set only on a `PRIVMSG` whose parent exists in the same
  conversation. A `NOTICE` is never a thread reply.
- `reactions` are grouped by value, in the order first added. A reaction
  value longer than 32 bytes is ignored, and so is a new value once a
  message already has 20 distinct values (adding yourself to an existing
  value still works).
- Threads are one level deep: a reply to a reply is stored as a reply to the
  thread root.
- `edited` is true once the author replaced the text (`+dsc/edit`);
  `text` is the current text.
- `deleted` is true once the author deleted the message (`+dsc/delete`);
  `text` is then `""`, `file` is `null`, and reactions are gone. Deleted
  messages stay in pages and threads as placeholders but never appear in
  search, pins, saves, or activity.
- `pinned` is true while the message is pinned in its conversation.
- `file` is the [file object](#file-object) linked with `+dsc/file`, or
  `null`. Its `conv` is labelled for the caller.
- Saved state is **not** part of the message object; it is per account and
  comes only from `GET /v1/saves`.
- `quoted` is present only on a [forwarded message](#forwarded-messages)
  (one tagged `+dsc/quote`) that is not deleted. Ordinary messages have no
  `quoted` key at all. It is resolved for the caller on every response.
- `broadcast` is true for a thread reply that was **also sent to the
  conversation** ("Also send to #channel" / "Also send as direct
  message"): the reply carried the client tag `+dsc/broadcast` (any value,
  normally empty). It stays in its thread (`reply_to` is set) and also
  belongs to the main timeline: `top_level=1` pages include it, it counts
  in `unread` like a top-level message, and it alerts at level `all` (see
  [Web Push](#web-push)). The tag is kept in `tags`. On a message that is
  not a thread reply the tag is ignored (dropped from `tags`, `broadcast`
  false). An edit (`+dsc/edit`) keeps the flag. ircd relays and logs the
  tag like any client tag (`CLIENTTAGDENY=` is empty); its `CHATHISTORY`
  does not keep client tags, so clients read the flag from message objects
  or `GET /v1/channels/{channel}/tags`.

  ```json
  {"msgid": "dsc4191", "account": "bob", "target": "#lab", "text": "Shipped: see thread",
   "tags": {"+draft/reply": "dsc4182", "+dsc/broadcast": ""},
   "reply_to": "dsc4182", "broadcast": true}
  ```
- `previews` is the message's [link previews](#link-previews), in link
  order: always an array, empty when there are none (no links, not fetched
  yet, failed, removed by the author, or deleted message). Turning link
  previews off on the server stops new fetches but does not remove previews
  already stored.

## Routes

### `GET /health`

`200 {"ok": true}`. No authentication.

### `POST /v1/session`

Body: `{"account": "alice", "password": "...", "remember": false}`.
`remember` is optional; `true` asks for the `remember_ttl_secs` lifetime.

| Status | Meaning |
|---|---|
| 200 | `{"token": "...", "account": "alice", "expires_in": 3600}` (`account` as configured). With `session_secret_file` set, also `"irc_ticket": "dsc-t1...", "irc_ticket_expires_in": 300`. |
| 400 | Body is not that JSON shape (`{"error": "expected {\"account\", \"password\"}"}`) |
| 401 | Wrong name or password (`invalid credentials`) |
| 413 | Body over 4 KiB |
| 429 | Rate limited (`too many failed logins; try later`) |
| 503 | 10,000 sessions already live (`too many sessions`) |

### `DELETE /v1/session`

Revokes the bearer token used for the request, at once, in memory and in
the `sessions` table. `204`, or `401` if the token was not valid.

### `POST /v1/session/irc-ticket`

Mints a fresh [IRC session ticket](#irc-session-tickets) for the bearer
token's account. Any body is ignored. A browser that kept its bearer token
across a reload calls this, then sends `AUTHENTICATE PLAIN` with
`\0<account>\0<ticket>` and the account name as its nick.

| Status | Meaning |
|---|---|
| 200 | `{"ticket": "dsc-t1.alice.<exp>.<sig>", "account": "alice", "expires_in": 300}` |
| 401 | Missing, invalid, expired, or revoked bearer token (checked first) |
| 404 | `session_secret_file` is not configured (`session tickets are not configured`) |
| 409 | The account name cannot appear in a ticket (`this account cannot use session tickets`) |

### `GET /v1/dms`

DM conversations of the caller, newest activity first.

```json
{"conversations": [{"peer": "bob", "latest": { ...message... }}]}
```

### `GET /v1/dms/{peer}/messages?before=<msgid>&limit=N`

A page of the caller's conversation with `peer`, **oldest to newest**.

- `limit`: default 50, clamped to 1..200. Not an integer: `400`.
- `before`: a msgid **in this conversation**; returns messages older than it.
  An unknown msgid, or one from any other conversation, returns `404` and
  nothing else. To page back, pass the first msgid of the previous page.
- `400` for a `peer` or `before` over 256 bytes or with control characters.

```json
{"peer": "bob", "messages": [ ... ], "has_more": true}
```

`peer` in the response is the path value as sent.

Asking for a conversation you are not part of is impossible by construction:
the conversation is always `{caller, peer}`. A third account asking for
`/v1/dms/bob/messages` gets its own (usually empty) conversation with bob.

### `GET /v1/channels/{channel}/tags?msgids=a,b,c`

Thread and reaction state for messages in a channel. URL-encode the channel
(`#lab` is `%23lab`). The channel must start with `#`.

- Caller must be a current member, else `403`
  (`{"error": "not a member of this channel"}`).
- Up to 100 distinct msgids; more is `400`, and so is a msgid over 256
  bytes or with control characters. Empty entries are skipped. Msgids that
  are not messages in this channel are omitted.
- An earlier name of a [renamed channel](#renamed-channels) works; the
  response's `channel` is the path value as sent.

```json
{
  "channel": "#lab",
  "messages": [
    {"msgid": "dsc4182", "reply_to": null, "reply_count": 2,
     "reactions": [{"reaction": "🎉", "count": 1, "accounts": ["bob"]}],
     "edited": true, "deleted": false, "text": "the corrected text",
     "pinned": true, "file": null, "broadcast": false, "previews": []}
  ]
}
```

`text` is present only when `edited` is true and `deleted` is false. `file`
is a [file object](#file-object) or `null`. Saved state is not included
(see `GET /v1/saves`). A forwarded message also carries
[`quoted`](#forwarded-messages), resolved for the caller. `previews` is as
in the [message object](#link-previews).

### `GET /v1/threads/{msgid}?limit=N`

A message and its direct replies, oldest first. `limit` as above (default
50, clamped to 1..200; applies to replies). `400` for a bad msgid or
`limit`.

```json
{"parent": { ...message... }, "replies": [ ... ], "has_more": false,
 "following": true}
```

`following` is whether the caller [follows](#following-threads) the thread
the message belongs to (its own thread for a root, the root's thread for a
reply); a root with no replies can be followed too.

Returns `404` when the message does not exist **or** the caller may not see
its conversation (not a party to the DM, or not a current channel member), so
the response does not reveal whether a msgid exists.

### Threads index

A thread is a top-level message (the **root**) with at least one reply. A
followed thread is listed only while the caller can still see its
conversation (DM party, or current channel member); leaving a channel hides
its threads, rejoining brings them back.

#### Following threads

By default an account **follows** a root when it

- wrote the root,
- replied to it,
- was directly `@mentioned` (as `@account`, the way Activity `mention`
  items are found, while able to see the conversation) in the root or any
  reply; user group handles, and `@channel`, `@everyone`, and `@here` in a
  channel, do not count (in a 1:1 DM `@channel` is an ordinary account
  mention), or
- is either party of the 1:1 DM the root is in.

An explicit choice (`PUT` / `DELETE /v1/threads/{msgid}/follow`) wins over
that default, in both directions, with one exception: **replying** to a
thread after unfollowing it removes the unfollow, so the reply follows the
thread again. Any top-level message may be followed, even before it has
replies. Following marks the replies so far read (the thread marker moves to
the newest reply).

The same rule decides who gets Activity `reply` items, who can get a
`keyword` item for a reply, `GET /v1/threads`, and Web Push for replies.

Each account has one read marker per thread. The **effective** marker is
the later of:

- the stored marker, set by `POST /v1/threads/{msgid}/read`,
  `PUT /v1/threads/{msgid}/follow`, or `POST /v1/read/all`, and never
  moved backwards;
- the caller's own newest message in the thread (the root they wrote, or
  their latest reply, deleted or not).

So a thread with no stored marker counts replies after the caller's own
last participation, and replying to a thread reads it, like sending a
message moves a conversation marker. Thread markers are separate from
conversation markers: `POST /v1/read` does not touch them, and thread
replies count in `GET /v1/unread`'s `unread` only when they were also sent
to the conversation (`broadcast: true`); otherwise only in `mentions`.

### `GET /v1/threads?before=<msgid>&limit=N`

Threads the caller follows, ordered by their **latest reply, newest first**.
`limit` defaults to 20 and is clamped to 1..100. `before` is the root msgid
of the last thread of the previous page; it must be a visible root with
replies, else `404`. `400` for a malformed `before` (over 256 bytes or with
control characters) or a non-integer `limit`.

```json
{
  "threads": [
    {
      "conv": "#lab",
      "root": { ...message..., "msgid": "dsc4182", "reply_count": 4 },
      "reply_count": 4,
      "latest_replies": [
        { ...message..., "msgid": "dsc4190", "reply_to": "dsc4182" },
        { ...message..., "msgid": "dsc4193", "reply_to": "dsc4182" },
        { ...message..., "msgid": "dsc4201", "reply_to": "dsc4182" }
      ],
      "participants": ["alice", "bob", "carol"],
      "unread_count": 2,
      "last_read": "dsc4190",
      "following": true
    }
  ],
  "has_more": false
}
```

- `conv`: `#channel` or `@peer`, as seen by the caller.
- `root`: the root as a [message object](#message-object).
- `reply_count`: all replies, deleted ones included (same as
  `root.reply_count`).
- `latest_replies`: the newest three replies, **oldest first**.
- `participants`: the root author, then each replier, in order of their
  first message in the thread; spelled as in the event log, no repeats.
- `unread_count`: replies after the effective marker, not deleted, from
  anyone but the caller.
- `last_read`: the newest reply at or before the effective marker, or
  `null`.
- `following`: whether the caller follows the thread; always `true` here,
  and the current state in the responses of the read and follow routes.

### `POST /v1/threads/{msgid}/read`

Marks every current reply of the thread rooted at `msgid` read for the
caller (body ignored). Works on any root the caller can see, followed or
not, with or without replies. `200` with the thread in the
`GET /v1/threads` item shape (`unread_count` is `0`).

`404` when `msgid` does not exist, is in a conversation the caller cannot
see, or is itself a reply (not a root); `400` for a bad msgid (over 256
bytes or with control characters).

### `PUT /v1/threads/{msgid}/follow`

Follow the thread rooted at `msgid` (body ignored). Idempotent. Also marks
its current replies read. `200` with the thread in the `GET /v1/threads`
item shape:

```json
{"conv": "#lab", "root": { ...message..., "msgid": "dsc4182" },
 "reply_count": 0, "latest_replies": [], "participants": ["carol"],
 "unread_count": 0, "last_read": null, "following": true}
```

`404` as for `POST /v1/threads/{msgid}/read`; `400` for a bad msgid.

### `DELETE /v1/threads/{msgid}/follow`

Unfollow (an explicit choice that overrides the default; see
[Following threads](#following-threads)). Idempotent. `200` with the same
shape, `"following": false`. Errors as for `PUT`.

### `GET /v1/threads/following?limit=N`

The caller's follow state in a compact form, so a client can decide live
(WebSocket) alerts for replies without a request per message. `limit`
defaults to 500 and is clamped to 1..1000 (each list); `400` if it is not
an integer.

```json
{"roots": ["dsc4201", "dsc4182"], "unfollowed": ["dsc3990"], "has_more": false}
```

- `roots`: visible roots the caller follows that have replies or were
  followed explicitly, by latest activity (newest reply, else the root),
  newest first.
- `unfollowed`: visible roots the caller explicitly unfollowed, newest root
  first.
- `has_more`: `roots` was cut at `limit` (the oldest were left out).

A root in neither list follows the default rule: a client that sees a new
reply to a root it does not know can treat it as followed when the caller
wrote the root, replied, is `@mentioned` in it, or it is a 1:1 DM; and it
should add the root to its own copy of `roots` when the caller replies or is
mentioned in a reply, and drop it from `unfollowed` when the caller replies.

## Directory and conversations

### `GET /v1/people`

Configured account names, sorted case-insensitively, and whether the
**caller** is paused right now: `dnd_active` is `true` while the caller's
`dnd_until` is in the future or the caller is inside their quiet hours (see
[Mutes and do-not-disturb](#mutes-and-do-not-disturb)).

`paused` lists the people (spelled as in `people`, the caller included)
currently in do-not-disturb or quiet hours, so a client can show that a
message may not notify them right away. Nothing else about anyone's
preferences is exposed: not when the pause ends, nor whether it is DND or
quiet hours.

```json
{"people": ["alice", "bob", "carol"], "dnd_active": false, "paused": ["carol"]}
```

### `GET /v1/channels`

Channels the caller is currently a member of, lowercased and sorted. Always
a plain list of names.

```json
{"channels": ["#general", "#lab"]}
```

Channels whose name starts with `#gdm-` (any case) are left out: they are
group DMs, listed by [`GET /v1/group-dms`](#group-dms). They are still
ordinary channels everywhere else (`/v1/messages`, unread, search, pins, ...)
for their current members.

### `GET /v1/channels/details`

The same channels as `GET /v1/channels` (current memberships, no `#gdm-`
group DMs, sorted), each with its metadata:

```json
{
  "channels": [
    {
      "name": "#lab",
      "archived": true,
      "archived_at": "2026-12-29T09:30:00.000Z",
      "archived_by": "alice",
      "description": "Release planning\nFridays only",
      "is_op": false
    }
  ]
}
```

- `archived`, `archived_at`, `archived_by`: from the latest `ARCHIVE` /
  `UNARCHIVE` record (the record's `ts` and lowercased `account`).
  `UNARCHIVE` sets `archived` to `false` and both others to `null`. A
  channel that was never archived (or has no metadata) is `false`, `null`,
  `null`.
- `description`: `""` when unset.
- `is_op`: the caller is a channel operator right now.

There is no API to change `archived`: only the IRC server does that
(`MODE #c +A` / `-A`).

### `PUT /v1/channels/{channel}/meta`

Set the channel description. Body:

```json
{"description": "Release planning\nFridays only"}
```

`{channel}` is URL-encoded like the tags route (`%23lab`). Answers `200`
with the channel's detail object (as in `GET /v1/channels/details`).

- The description is trimmed; at most 500 characters; an empty one clears
  it. Control characters other than newline (`\n`) are refused.
- Other fields are ignored, except a non-null `archived`, which is refused.
- Allowed while the channel is archived.
- An earlier name of a renamed channel is not resolved here (use the
  current name).

| Status | When |
|---|---|
| 400 | `{channel}` does not start with `#`, bad JSON, missing (`missing description`) or bad `description` (`description must be at most 500 characters with no control characters but newline`), or a non-null `archived` field |
| 403 | The caller is a member but not a channel operator (`only a channel operator can change the description`) |
| 404 | The caller is not a member |
| 413 | Body over 8 KiB |

### `GET /v1/channels/{channel}/members`

Current member accounts of a channel the caller is a member of, from the
event log, online or not (IRC `NAMES` only lists connected ones). Sorted,
lowercased. `404` for a channel the caller is not in (also after being
kicked, and for an earlier name of a renamed channel), `400` when
`{channel}` does not start with `#`.

```json
{
  "channel": "#lab",
  "members": [
    {"account": "alice", "is_op": true},
    {"account": "bob", "is_op": false}
  ]
}
```

### Archived channels

While a channel is archived (between an `ARCHIVE` record and the next
`UNARCHIVE`), these answer `403` with

```json
{"error": "channel is archived"}
```

for its members (operators included): `POST /v1/files` to the channel,
`DELETE /v1/files/{id}` of a file in it, `PUT` and `DELETE /v1/pins/{msgid}`
for its messages, `POST /v1/bookmarks` and `DELETE /v1/bookmarks/{id}` in
it, and `POST /v1/scheduled` to it. The visibility check comes first, so a
non-member still gets `404`. Everything else keeps working: messages,
context, threads, search, the pins, bookmarks, and files lists, file
downloads, read markers, mutes, saves, members, and description edits. The
IRC server itself refuses new messages, edits, deletes, and reactions in an
archived channel.

### Renamed channels

In org mode a channel operator renames a channel with `RENAME <old> <new>`
(dsc-ircd `docs/protocol.md`, "Channel rename"). The daemon writes one
`RENAME` record (`target` the old name, `text` the new one; `EVENT-LOG.md`
section 4.4). Ingest moves everything keyed by the channel to the new name
in the same transaction: messages (their `target` becomes the new
spelling), members, operators, description and archive state, read
markers, mutes, notify levels, drafts, scheduled messages, reminders,
bookmarks, pins, files, Activity items, queued pushes, and sidebar
sections. Message ids do not change. Replaying the record is a no-op.

Old names keep working **for members** of the renamed channel, exactly
like the new name: `conv=#old` on `GET /v1/messages` (answered with the new
`conv` label), `in:#old` in search, `/v1/channels/#old/tags`, and
`POST /v1/scheduled` to `#old`. Other routes (channel meta and members,
pins, files, bookmarks, mutes, notify levels, drafts, ...) take only the
current name and treat an old name as a different channel, which the
caller is not a member of. A message the daemon accepted just before
the rename and logged after the `RENAME` record under the old name, and
edits, deletes, reactions, and membership records naming the old name,
are applied to the renamed channel. Chains resolve (`#a` → `#b` → `#c`:
both `#a` and `#b` mean `#c`), and renaming back to an earlier name frees
that alias. A case-only rename (`#lab` → `#Lab`) changes no key (names are
lowercased) but changes the spelling the scheduled-send worker joins.

Group DMs (`#gdm-…`) and archived channels cannot be renamed (the daemon
refuses). Each rename publishes `channel-rename` and `channel-meta` for the
new name on the [change feed](#change-feed).

There is no API to rename: only the IRC server does that.

### `GET /v1/channels/renames`

Earlier names of the channels the caller is a member of now, oldest
rename first. A client uses it to open an old link (`#/c/%23old`) or a
remembered channel name. `renamed_by` is the lowercased account of the
operator (or `null`); `renamed_at` is the record's `ts`. Older sidecars
without this route answer `404`; treat that as "no renames".

```json
{
  "renames": [
    {"old": "#boaring", "channel": "#boring", "renamed_at": "2026-12-29T11:00:00.000Z", "renamed_by": "alice"}
  ]
}
```

### `GET /v1/messages?conv=<conv>&before=<msgid>&limit=N&top_level=1`

A page of any conversation the caller can see, **oldest to newest**, with
the same rules as the DM route: `limit` defaults to 50 and is clamped to
1..200; `before` must be a msgid in this conversation, else `404`. Thread
replies are included unless `top_level` is `1`, `true`, or `yes`; even
then, replies also sent to the conversation (`broadcast: true`) are
included, as in the main timeline.

```json
{"conv": "#lab", "messages": [ ...message... ], "has_more": true}
```

`400` for a missing or bad `conv`, a malformed `before`, or a non-integer
`limit`; `404` for a channel the caller is not a member of. An earlier name
of a [renamed channel](#renamed-channels) is answered with the current
`conv` label.

### `GET /v1/messages/{msgid}/context?limit=N`

The message plus up to `limit` messages before it and `limit` after it in
its conversation (default 10, clamped to 1..100), oldest first. Used to jump
to a search hit.

```json
{
  "conv": "#lab",
  "msgid": "dsc4182",
  "messages": [ ...message... ],
  "has_older": true,
  "has_newer": false
}
```

`404` when the message does not exist or is not visible; `400` for a bad
msgid or `limit`.

## Unread markers

Each account has one read marker per conversation: the position of the last
message it has read. Positions follow event-log order.

- A first `JOIN` of a channel puts the marker at the channel's newest
  message, so older history is not unread. A later `JOIN` keeps the marker.
- Sending a message (`PRIVMSG`/`NOTICE`) moves the sender's marker forward
  to it.
- When the database is first upgraded to this version, existing members and
  DM parties start with everything read.

### `GET /v1/unread`

Every channel the caller belongs to (by name), then every DM conversation
(newest activity first).

```json
{
  "conversations": [
    {"conv": "#lab", "unread": 3, "mentions": 1, "last_read": "dsc4182",
     "muted": true, "mute_mentions": false},
    {"conv": "@bob", "unread": 0, "mentions": 0, "last_read": null,
     "muted": false, "mute_mentions": false}
  ]
}
```

- `unread`: top-level (not thread reply, except replies also sent to the
  conversation, `broadcast: true`), not deleted messages after the marker
  from anyone but the caller. The unread feed counts and lists the same.
- `mentions`: messages after the marker (thread replies included) that
  mention the caller or match one of their keywords (Activity `mention` and
  `keyword` items).
- `last_read`: the newest message in the conversation at or before the
  marker, or `null`.
- `muted`, `mute_mentions`: the caller's [mute](#mutes-and-do-not-disturb)
  of this conversation (`mute_mentions` is `false` when not muted). A mute
  does not change the counts; clients decide what to show.

### `POST /v1/read`

Body: `{"conv": "#lab", "msgid": "dsc4182"}`. Moves the marker forward to
that message. Omit `msgid` (or send `""`) to mark the whole conversation
read. The marker never moves backwards here; use `POST /v1/unread`.

`200` with that conversation's entry in the `GET /v1/unread` shape. `400` for
a bad body, a missing or bad `conv` (an empty body reads as `{}`, so it is
`missing conv`), or a malformed `msgid` (over 256 bytes or with control
characters); `404` if the conversation is not visible or `msgid` is not in
it.

### `POST /v1/unread`

Body: `{"conv": "#lab", "msgid": "dsc4182"}` (`msgid` required). Sets the
marker to just before that message, so it and everything after it are
unread. Same responses as `POST /v1/read`.

### `GET /v1/unreads/feed?include_muted=0&limit_per_conv=50`

Conversations with something unread, grouped, with the messages behind the
counts. A conversation is listed when its `unread` or `mentions` (exactly as
in `GET /v1/unread`) is above zero. Conversations are ordered by their
newest listed message, newest first.

- `include_muted`: `1`, `true`, or `yes` includes conversations the caller
  [muted](#mutes-and-do-not-disturb); by default they are left out.
- `limit_per_conv`: most messages per conversation, default 50, clamped to
  1..200; `400` if not an integer. The newest ones are kept.

```json
{
  "conversations": [
    {
      "conv": "#lab", "unread": 2, "mentions": 2, "last_read": "dsc4170",
      "muted": false, "mute_mentions": false,
      "messages": [
        { ...message..., "msgid": "dsc4182", "reply_to": null },
        { ...message..., "msgid": "dsc4185", "reply_to": null, "text": "ping @alice" },
        { ...message..., "msgid": "dsc4190", "reply_to": "dsc4182", "text": "@alice look" }
      ],
      "has_more": false
    },
    {
      "conv": "@bob", "unread": 1, "mentions": 0, "last_read": null,
      "muted": false, "mute_mentions": false,
      "messages": [ { ...message..., "msgid": "dsc4177" } ],
      "has_more": false
    }
  ],
  "unread": 3,
  "mentions": 2
}
```

- Each entry is the conversation's `GET /v1/unread` entry plus `messages`
  ([message objects](#message-object), **oldest first**) and `has_more`
  (older feed messages were cut by `limit_per_conv`). Counts are never cut.
- `messages` are the ones the counts are made of: top-level messages
  (including thread replies also sent to the conversation) after the marker
  from anyone but the caller, plus thread replies after the marker that
  mention the caller or match one of their keywords (Activity `mention` /
  `keyword` items). Deleted messages are never listed.
- `unread`, `mentions` at the top level are sums over the listed entries.
- Only conversations the caller can see right now: channels they are a
  member of and their own DMs.

### `POST /v1/read/all`

Marks everything read for the caller (body ignored): the read marker of
every conversation in `GET /v1/unread` moves to that conversation's newest
message, and the marker of every followed thread in them moves to its
newest reply (see [Threads index](#threads-index)). Other accounts are not
affected; activity items keep their own `read` flags
(`POST /v1/activity/read`).

```json
{"conversations": 4, "threads": 2}
```

`conversations` and `threads` are how many markers were written.

## Activity

Items are written during ingest:

| `kind` | Who gets it | `msgid` |
|---|---|---|
| `mention` | Each account named as `@account` that can see the conversation. The `@` must start the text or follow a character that cannot be part of a nick (anything but an ASCII letter or digit, a backtick, or one of `_ - [ ] \ ^ { } \|`), and is followed by `[A-Za-z0-9_-]+`, compared case-insensitively. `bob@example.com` is not a mention. `@handle` of a [user group](#user-groups) is a mention of every group member who can see the conversation. | the message |
| `broadcast` | `@channel` or `@everyone` in a **channel PRIVMSG**: every current member of the channel. | the message |
| `here` | `@here` in a **channel PRIVMSG**: every current member of the channel. Presence is not tracked yet, so this reaches the same people as `broadcast`; only the kind differs, so a client can label it. | the message |
| `keyword` | A message in a **channel or group DM** containing one of the account's [`keywords`](#notification-preferences) as a whole word or phrase, for each current member with keywords. For a thread reply, only accounts that [follow the thread](#following-threads). Never in 1:1 DMs. | the message |
| `reply` | Everyone who [follows the thread](#following-threads) and can see it, if not already notified by the same message | the reply |
| `reaction` | The author of the reacted message | the reacted message |
| `missed_call` | The callee of a [call](#calls) that rang unanswered (`missed`), once the caller's DM line arrives. `actor` is the caller. Not mention-like. | the call's DM line |

The actor is never notified. Each account gets at most one item per message,
the most specific one: `mention` (direct or through a group), then
`broadcast`, then `here`, then `keyword`, then `reply`. A message with both
`@here` and `@channel` is a `broadcast`.

**Mention-like** kinds are `mention`, `broadcast`, `here`, and `keyword`:
they push as mentions and pass a mute with `mute_mentions: true`. `mention`
and `keyword` items count in `GET /v1/unread`'s `mentions` badge.

Keyword matching: the message text and each keyword are folded the same
way (Unicode lowercase, IRC formatting and other control characters
dropped, each run of whitespace one space). A keyword matches when it
occurs literally (never as a pattern) and each end that is a letter, digit,
or `_` (any script) does not touch another letter, digit, or `_`. So
`deploy` matches "Deploy now" and "(deploy)" but not "redeploy" or
"deploy_now"; `c++` matches "learning c++". Keywords are not matched when
items are first built from existing history (the database upgrade below).

Direct `@account` mentions and keywords count in `NOTICE`s too; only the
broadcast words are limited to `PRIVMSG`. Edits create no new items.

Broadcast words (`channel`, `everyone`, `here`):

- In a channel they are never mentions of accounts with those names.
- In a channel NOTICE they do nothing.
- In a DM they are not broadcasts; `@channel` there is an ordinary
  `@account` mention (of an account named `channel`, if it is a party).
- Only people who are members when the message is ingested are notified;
  joining later does not add items for older broadcasts.

Web Push (see below) decides from these items too: mention-like items
push as `mention`; a `reply` item is one input of the
[decision order](#web-push).

Removing a reaction removes its item. Deleting
a message removes every item about it. Items in a conversation the account
can no longer see (it left the channel) are hidden, not deleted. When the
database is first upgraded, items are built from existing history and
marked read.

### `GET /v1/activity?before=<id>&limit=N`

Newest first. `before` is an item `id` from a previous page (integer, else
`400`). `limit` defaults to 50 and is clamped to 1..200.

```json
{
  "items": [
    {"id": 42, "kind": "reaction", "actor": "bob", "conv": "#lab",
     "msgid": "dsc4182", "ts": "2026-12-28T15:04:09.870Z",
     "text": "build is green", "reaction": "🎉", "read": false}
  ],
  "unread": 1,
  "has_more": false
}
```

`text` is the current text of `msgid`. `reaction` is `null` except for
`reaction` items. `unread` counts all unread visible items, not just this
page.

### `POST /v1/activity/read`

Marks all of the caller's items read. `204`.

## User groups

A group is a handle that mentions a list of accounts: `@oncall` in a message
is a `mention` Activity item for each member who can see the conversation
(see [Activity](#activity)). A group grants no access to anything.

- `handle`: `[A-Za-z0-9_-]{1,32}`, the mention charset, stored lowercased.
  It may not be a broadcast word (`channel`, `everyone`, `here`) or a
  configured login account name.
- Groups come from the config file (`[[groups]]`, `source: "config"`,
  synced at startup, read-only here) or from `PUT` below (`source: "api"`).
- Only accounts listed in the config's `group_admins` may `PUT` or
  `DELETE`. Channel operators get no group rights. With no
  `group_admins`, groups come only from the config.
- At most 200 groups, 500 members each, descriptions up to 200 characters
  (not trimmed, no control characters).
- A member is any name of 1 to 64 bytes without whitespace, control
  characters, or `, @ # ! :`; it does not have to be a configured account.
  Members are lowercased, sorted, and de-duplicated. An empty list is
  allowed.

### Group object

```json
{"handle": "oncall", "description": "Pager rota", "members": ["alice", "bob"],
 "source": "api", "updated_by": "alice", "updated_at": "2026-12-28T15:04:05.123Z"}
```

`members` are lowercased and sorted. `updated_by` is `null` for config
groups.

### `GET /v1/groups`

Any signed-in account.

```json
{
  "groups": [ ...group objects by handle... ],
  "can_manage": false,
  "broadcast_words": ["channel", "everyone", "here"],
  "broadcast_confirm_threshold": 20
}
```

`can_manage` is whether the caller is a group admin.
`broadcast_confirm_threshold` (config `broadcast_confirm_threshold`,
default 20, `0` = off) is the channel member count at which the web client
asks before sending `@channel` or `@everyone`. The sidecar does not enforce
it.

### `PUT /v1/groups/{handle}`

Body `{"members": ["bob", "carol"], "description": "..."}` (`description`
optional). Creates (`201`) or replaces (`200`) the group and returns it.
`403` for a caller not in `group_admins` (`only group admins can change
groups`, checked before anything else); `400` for a bad or reserved handle,
a missing `members`, more than 500 members, a bad member name, an unknown
field, or a bad description; `409` when the handle is a login account name,
the group is a config group, or there are already 200 groups; `413` for a
body over 64 KiB.

### `DELETE /v1/groups/{handle}`

`204`. `403` for a caller not in `group_admins`, `404` for no such group
(or a malformed handle), `409` for a config group.

## Search

### `GET /v1/search?q=<query>&limit=N&offset=N`

Full-text search (SQLite FTS5, `unicode61` tokenizer with diacritics
removed) over the current text of messages the caller can see, newest
first. `limit` defaults to 50 and is clamped to 1..200.

```json
{
  "results": [
    {"conv": "#lab", "message": { ...message... }}
  ],
  "has_more": false
}
```

- Words must all match. `"quoted phrases"` match in order. Every word is
  sent to FTS5 as a quoted phrase, so `OR`, `NEAR(`, `*`, `-`, or column
  syntax in the query are plain text and cannot cause an error. Words with
  no letters or digits are ignored.
- Modifiers (unquoted, case-insensitive names):

  | Modifier | Meaning |
  |---|---|
  | `in:#channel` | Only that channel (`404` if the caller is not a member). An earlier name of a [renamed channel](#renamed-channels) means the channel |
  | `in:@peer` | Only the caller's DM with `peer` |
  | `from:account`, `from:@account` | Only messages sent by that account |
  | `on:YYYY-MM-DD` | Sent that UTC day |
  | `before:YYYY-MM-DD` | Sent before that UTC day |
  | `after:YYYY-MM-DD` | Sent after that UTC day |
  | `has:file` | Has an attached file that still exists |
  | `has:link` | The text contains an `http://` or `https://` URL (case-insensitive). The automatic URL of an upload (a message whose whole text is one URL ending in `/v1/files/<id>` for its own `+dsc/file` tag) does not count |
  | `has:pin` | Currently pinned |
  | `has:reaction` | Has at least one reaction |

  Repeated date modifiers narrow the range; a repeated `in:` or `from:`
  replaces the earlier one. Different `has:` modifiers combine (all must
  hold); repeating one changes nothing. Dates compare against the event log
  `ts`.
- A query of only modifiers is valid and lists matching messages. A query
  that is empty or only spaces is `400`. A query with neither usable words
  nor modifiers (for example `!!!`) returns no results.
- `400` (`{"error": "bad search modifier"}`) for an empty `in:`/`from:`/`has:`,
  an `in:` value shorter than 2 bytes (`in:#`), or an unknown `has:` value (`has:image`, `has:links`); `400` also for an
  impossible date, a bad `in:` value, a query over 1024 bytes, or a bad
  `limit`/`offset`. `offset` is 0..10000.
- Examples: `has:link`, `has:pin has:reaction`, `deploy has:file in:#lab`,
  `has:link from:@bob after:2026-12-01`.
- Visibility and the `has:` filters are part of the SQL query, so
  `limit`/`offset` count only messages the caller may read and that match. Deleted messages are not indexed; edits
  re-index.
- When the database is first upgraded, the index is built from existing
  messages.

## Files

Uploads are stored in `files_dir` (default `files` beside the database,
`0700`) under a random 32-hex-character id, each file `0600`. The display
name is only metadata; it is never used as a path.

### File object

```json
{
  "id": "6f1c0e5a9b2d4c7e8f0a1b2c3d4e5f60",
  "conv": "#lab",
  "name": "plan.png",
  "size": 48213,
  "mime": "image/png",
  "uploader": "alice",
  "ts": "2026-12-28T15:04:09.870Z",
  "url": "/v1/files/6f1c0e5a9b2d4c7e8f0a1b2c3d4e5f60"
}
```

- `name` is sanitized: the last path component only, without control or
  bidirectional-override characters or leading dots, at most 255 bytes;
  empty becomes `file`.
- `mime` comes from magic bytes only: `image/png`, `image/jpeg`,
  `image/gif`, `image/webp`, `application/pdf`, else
  `application/octet-stream`. The client's `Content-Type` is ignored.
- `ts` is the upload time (UTC).

### `POST /v1/files?conv=<conv>&name=<filename>`

The request body is the raw file bytes. The caller must be able to see
`conv`.

| Status | Meaning |
|---|---|
| 201 | The file object |
| 400 | Missing/bad `conv`, or an empty body (`empty file`) |
| 403 | `conv` is an [archived channel](#archived-channels) |
| 404 | The caller cannot see `conv` |
| 413 | Body larger than `max_upload_bytes` (default 20 MiB; `file too large`) |

Visibility and the archive state are checked before the body is read, so a
refused upload stores nothing.

### `GET /v1/files/{id}`

The bytes, to any account that can currently see the file's conversation
(`404` otherwise, and for unknown ids). Headers:

- `Content-Type`: the detected `mime`
- `X-Content-Type-Options: nosniff`
- `Content-Security-Policy: sandbox`
- `Cache-Control: private, no-store`
- `Content-Disposition: inline` for the four image types, `attachment` for
  everything else (PDF included), with `filename` and `filename*`.

### `GET /v1/files?conv=<conv>&limit=N`

Files uploaded to a conversation, newest first. `limit` defaults to 50 and
is clamped to 1..200 (`400` if not an integer). `400` for a missing or bad
`conv`; `404` if the caller cannot see it.

```json
{"conv": "#lab", "files": [ ...file object... ], "has_more": false}
```

### `DELETE /v1/files/{id}`

Uploader only. `204`; `403` for another account that can see the file,
and for anyone while its channel is [archived](#archived-channels); `404`
if it is not visible. Removes the bytes and unlinks it from messages.

### Linking a file to a message

The client uploads first, then sends a `PRIVMSG` to the same conversation
whose text is the file URL and which carries the tag `+dsc/file=<id>`.
During ingest the link is recorded only if the file exists, was uploaded to
the same conversation, and was uploaded by the sender. The message object
and channel tag info then carry the file object in `file`.

## Custom emoji

Workspace-wide small images used as `:name:` in message text and as
reactions. Every signed-in account can list and fetch them; only the
uploader can delete one. Images are stored in `emoji_dir` (default `emoji`
beside the database, forced to `0700`) under a random 32-hex-character id,
each file `0600`. The name is never used as a path.

The client renders `:name:` as the image only when an emoji with that name
exists; otherwise the text stays as typed. A custom emoji reaction is the
string `:name:`, so it is limited by the 32-byte reaction cap (names of up
to 30 characters fit).

### Emoji object

```json
{
  "name": "party_parrot",
  "mime": "image/gif",
  "size": 18234,
  "uploader": "alice",
  "ts": "2026-12-28T15:04:09.870Z",
  "url": "/v1/emoji/party_parrot/image"
}
```

### `GET /v1/emoji`

```json
{"emoji": [ ...emoji object..., sorted by name ]}
```

### `POST /v1/emoji`

`multipart/form-data` with two fields:

- `name`: matches `[a-z0-9_-]{2,32}` (lowercase only; surrounding
  whitespace is trimmed, nothing else is changed for you)
- `image`: the file, at most 256 KiB, PNG, JPEG, GIF, or WebP by magic
  bytes. The part's declared `Content-Type` and filename are ignored. SVG
  is refused.

| Status | Meaning |
|---|---|
| 201 | The emoji object |
| 400 | Malformed form, missing or duplicate field, more than 8 parts, bad name, empty image |
| 409 | The name is taken |
| 413 | Image over 256 KiB (or form body over 264 KiB) |
| 415 | Not `multipart/form-data`, or the image is not PNG/JPEG/GIF/WebP |

### `GET /v1/emoji/{name}/image`

The bytes, with a bearer token (`401` without, `404` for unknown or
malformed names). Headers:

- `Content-Type`: detected from the stored bytes
- `X-Content-Type-Options: nosniff`
- `Content-Security-Policy: sandbox`
- `Cache-Control: private, no-store`
- `Content-Disposition: inline`

### `DELETE /v1/emoji/{name}`

Uploader only. `204`; `403` for another account; `404` for an unknown name.
Removes the row and the bytes.

## Profiles

Every configured account has a profile. Any signed-in account can read all
of them; an account can change only its own. The write routes live under
`/v1/profile` (singular) and take no account: there is no route that
writes another account's profile, and request bodies reject unknown fields
(an `account` field included) with `400`. Do-not-disturb state is not part
of a profile.

Avatars are stored in `avatars_dir` (default `avatars` beside the
database, forced to `0700`) under a random 32-hex-character id, each file
`0600`. Replacing or removing an avatar deletes the old file. `avatar_id`
changes on every upload, so clients can use it as a cache key.

### Profile object

```json
{
  "account": "alice",
  "display_name": "Alice Liddell",
  "title": "SRE",
  "bio": "On call this week.\nPing me in #ops.",
  "timezone": "America/Chicago",
  "avatar_id": "3f9c0a7d1e2b4c5d6e7f8091a2b3c4d5",
  "status_emoji": ":party_parrot:",
  "status_text": "Launch day",
  "status_expires_at": "2026-12-29T23:00:00.000Z"
}
```

Unset strings are `""`; `avatar_id` and `status_expires_at` are `null`
when unset. An account that never saved a profile reads as all empty.

| Field | Rule |
|---|---|
| `display_name` | trimmed, at most 64 characters, no control or bidi control characters |
| `title` | trimmed, at most 80 characters, same rule |
| `bio` | trimmed, at most 280 characters, newline allowed, no other control or bidi control characters |
| `timezone` | an IANA name by shape: at most 64 bytes, 1 to 3 `/`-separated segments of at most 30 bytes, each starting with an ASCII capital and made of ASCII letters, digits, `_`, `-`, `+` (`UTC`, `America/Chicago`, `America/Argentina/Buenos_Aires`, `Etc/GMT+5`); not looked up in a zone database |
| `status_emoji` | trimmed, at most 32 bytes: Unicode emoji (ZWJ sequences, skin tones, flags, keycaps) or a custom emoji reference `:name:` (the name need not exist) |
| `status_text` | trimmed, at most 120 characters, no control or bidi control characters |
| `status_expires_at` | RFC 3339, normalized to UTC (`...Z`); must be in the future when set |

### `GET /v1/profiles`

Every configured account (the same list as `GET /v1/people`), sorted the
same way. A status whose `status_expires_at` has passed is cleared (in the
database too) before the list is read.

```json
{"profiles": [ ...profile object..., ... ]}
```

### `PUT /v1/profile`

The caller's own `display_name`, `title`, `bio`, and `timezone`. Omitted
or `null` fields stay unchanged; `""` clears one. Returns the full
profile object. Body at most 8 KiB.

```json
{"display_name": "Alice Liddell", "timezone": "America/Chicago"}
```

`400` for a bad value or any other field (`account`, `avatar_id`,
`status_text`, ...).

### `PUT /v1/profile/status`

```json
{"emoji": "🌴", "text": "Out sick", "expires_at": "2026-12-30T17:00:00Z"}
```

At least one of `emoji` / `text` (empty strings count as absent);
`expires_at` is optional (`null`, `""`, or omitted: no expiry). Replaces the
whole status: an omitted half is cleared. Returns the profile object.
`400` for no emoji and no text, a bad emoji or text, an `expires_at` that
is malformed or not in the future, or an unknown field.

### `DELETE /v1/profile/status`

Clears the caller's status. `200` with the profile object (also when
there was none).

### `PUT /v1/profile/avatar`

`multipart/form-data` with exactly one part: a file field named `avatar`.
At most 2 MiB, PNG, JPEG, or WebP by magic bytes; the part's declared
`Content-Type` and filename are ignored. GIF and SVG are refused.

| Status | Meaning |
|---|---|
| 200 | The profile object, with the new `avatar_id` |
| 400 | Malformed form, no `avatar` file field, extra parts, empty image |
| 413 | Image over 2 MiB (or form body over 2 MiB + 16 KiB) |
| 415 | Not `multipart/form-data`, or the image is not PNG/JPEG/WebP |

### `DELETE /v1/profile/avatar`

Removes the caller's avatar (row and file). `200` with the profile object
(also when there was none).

### `GET /v1/profiles/{account}/avatar`

The bytes, with a bearer token (`401` without). `404` for an unknown
account, an account without an avatar, or a stored file that is missing or
no longer an avatar type. The account name compares case-insensitively.
Clients may append `?v=<avatar_id>`; the query is ignored. Headers:

- `Content-Type`: detected from the stored bytes
- `X-Content-Type-Options: nosniff`
- `Content-Security-Policy: sandbox`
- `Cache-Control: private, no-store`
- `Content-Disposition: inline`

## Edits and deletes

These come from the event log, not from HTTP:

- **Edit**: a `PRIVMSG` tagged `+dsc/edit=<msgid>`. It is not stored as a
  message. If its sender is the target's author, it is in the same
  conversation, and the target is not deleted, the target's text becomes
  the edit's text, `edited` becomes true, and the search index is updated.
  Its link previews are cleared and fetched again for the new text (see
  [Link previews](#link-previews)).
- **Delete**: a `TAGMSG` tagged `+dsc/delete=<msgid>`, with the same checks.
  The text is cleared, `deleted` becomes true, and the message's search
  entry, reactions, pins, saves, activity items, file link, quote
  (`+dsc/quote`), and link previews are removed. An edit keeps the quote.

Anything else (another account, another conversation, an unknown or deleted
target) is ignored. Reactions on a deleted message are ignored.

## Forwarded messages

A forward is an ordinary `PRIVMSG` to the target conversation carrying the
client tag `+dsc/quote=<source msgid>`. Its text is the sender's note, or a
fixed placeholder (the web client sends `Forwarded a message`) since IRC
refuses an empty `PRIVMSG`. The quoted text, author, and source
conversation are **never** in the body or the tags: only the msgid travels.

- Ingest keeps a source msgid of 1 to 128 bytes of ASCII letters, digits,
  and `-_.:+/=~` on a `PRIVMSG`; anything else (and a message quoting
  itself) is ignored and the tag is dropped from `tags`.
- An edit keeps the quote. Deleting the forwarding message drops it: a
  deleted message has no `quoted`.
- Search, mentions, Activity, and Web Push use only the forwarding
  message's own text, so quoted text is never indexed or notified.

Every route that returns message objects (pages, context, threads, the
threads index, channel tags, pins, saves, search, the unread feed, sent,
`GET /v1/dms`) adds `quoted`, decided **per caller at response time** with
the same rule as `GET /v1/messages/{msgid}/context`: the caller must be able
to see the source conversation now (a party to the DM, or a current member
of the channel or group DM).

Visible to the caller (`conv` is the caller's address for the source):

```json
"quoted": {
  "msgid": "dse-1798470000000-12",
  "conv": "#lab",
  "account": "alice",
  "ts": "2026-12-28T15:04:05.123Z",
  "text": "the plan is ready",
  "deleted": false
}
```

If the source was deleted, `deleted` is `true` and `text` is `""`.

Not visible to the caller, **or** no such message (the two are
indistinguishable):

```json
"quoted": {"msgid": "dse-1798470000000-12", "unavailable": true}
```

To open the source, use `GET /v1/messages/{msgid}/context` (it answers
`404` exactly when `quoted` is unavailable).

### `GET /v1/quotes?msgids=a,b,c`

The quotes of a few messages, for a client that saw them live (its own echo
or an incoming line) before any page included them.

- Up to 100 distinct msgids; more is `400`. A msgid that is empty after
  trimming is skipped; one over 256 bytes or with control characters is
  `400`.
- Msgids that are not messages, or that the caller cannot see, are omitted
  (ingest may simply not have reached them yet: ask again shortly).
- `quoted` is `null` for a message that quotes nothing or was deleted.

```json
{
  "messages": [
    {"msgid": "dse-1798470000000-40",
     "quoted": {"msgid": "dse-1798470000000-12", "conv": "@bob", "account": "bob",
                "ts": "2026-12-28T15:04:05.123Z", "text": "see you at 3", "deleted": false}},
    {"msgid": "dse-1798470000000-41",
     "quoted": {"msgid": "dse-1798470000000-30", "unavailable": true}},
    {"msgid": "dse-1798470000000-42", "quoted": null}
  ]
}
```

## Link previews

For links in **new** messages the sidecar fetches a small preview (title,
description, site name, and image) in the background and attaches it to
the message. Ingest never waits for a fetch.

- Which messages: `PRIVMSG`s (not `NOTICE`s) and edits whose event-log
  `ts` is within 10 minutes of the sidecar's clock, so replayed or
  backfilled history is never fetched. Jobs wait in a bounded queue (256);
  at most 4 run at once. A queued job older than 10 minutes (after an
  outage, for example) is dropped without fetching.
- Which links: up to 3 distinct `http://` / `https://` links per message,
  outside code (`` `inline` `` spans and ```` ``` ```` blocks), with
  trailing punctuation and unbalanced closing brackets trimmed and the
  fragment dropped. Links into the app itself are skipped: anything under
  `/v1/files/` or `/v1/previews/`, message permalinks (`#/c/...`), and the
  `cors_origin` origin.
- Fetch safety: `http` / `https` on port 80 or 443 only, no user name or
  password in the URL. `localhost` and `*.localhost` are refused without a
  lookup. Any other host is resolved by the sidecar and refused if
  any address is loopback, private, link-local, CGNAT (`100.64.0.0/10`),
  multicast, unspecified, documentation, benchmarking, reserved, or an
  IPv6 form embedding IPv4 (IPv4-mapped / -compatible, NAT64, 6to4,
  Teredo); the connection uses exactly the checked addresses. At most 3
  redirects, each checked again; no proxy, no cookies, no compression; 5 s
  per fetch; at most 512 KiB of HTML is read. `[link_previews]
  allow_private = true` (tests only) lifts the address and port rules.
- What is read: OpenGraph (`og:title`, `og:description`, `og:site_name`,
  `og:image`), Twitter cards, then `<title>` and `<meta
  name="description">`, from the page head. Text is entity-decoded,
  whitespace-collapsed, and cut to 200 / 400 / 100 characters. A page
  with neither a title nor a description gets no preview.
- The image is fetched by the sidecar too (PNG, JPEG, GIF, or WebP by magic
  bytes, at most 2 MiB) and served by `GET /v1/previews/images/{id}`, so
  browsers never contact the linked site.
- Cache: by URL, 24 hours for a preview and 1 hour for a failure; at most
  5000 URLs and 64 MiB of images (the oldest go first, and messages using
  them just show no preview).
- When a message's previews are ready (or change), a `previews` change is
  published for its conversation ([Change feed](#change-feed)); clients
  refetch the message (`GET /v1/channels/{channel}/tags`, `GET
  /v1/messages`, ...).
- An edit clears the message's previews and fetches the new text's links;
  a delete removes them. The author can remove them for good (below); a
  later edit does not bring them back.
- `[link_previews] enabled = false` turns fetching off. Previews already
  stored stay on their messages; `available` in
  `GET /v1/preferences/link-previews` reads `false`, so clients hide them.

```json
"previews": [
  {"url": "https://example.com/notes",
   "title": "Lab notes",
   "description": "What we found this week",
   "site_name": "Example",
   "image_id": "4f9c2e1a0b7d4c3e8f6a5b4c3d2e1f00"}
]
```

`image_id` is `null` when the page has no usable image.

### `DELETE /v1/messages/{msgid}/previews`

The author removes the previews from their message. `204`; publishes
`previews` for the conversation.

| Status | When |
|---|---|
| 403 | The caller can see the message but is not its author (`{"error": "only the author can remove link previews"}`) |
| 400 | Bad msgid (over 256 bytes or with control characters) |
| 404 | `msgid` is not a message the caller can see |

### `GET /v1/previews/images/{id}`

A preview image (`image/png`, `image/jpeg`, `image/gif`, or `image/webp`,
detected from the bytes), with `X-Content-Type-Options: nosniff`,
`Content-Security-Policy: sandbox`, `Cache-Control: private, no-store`, and
`Content-Disposition: inline`. `404` for an id that is not 32 lowercase hex
characters, and unless the caller can see a (not deleted) message whose
preview uses it. Clients fetch it with the bearer token and show it from a `blob:` URL.

### `GET /v1/preferences/link-previews`

The caller's own setting. `available` is the server's `[link_previews]
enabled`; clients hide previews and the setting when it is `false`.

```json
{"enabled": true, "available": true}
```

### `PUT /v1/preferences/link-previews`

Body `{"enabled": false}` (required, and the only field; anything else,
an empty body included, is `400`; over 1 KiB is `413`).
Answers like `GET`. Stored on the server, so it follows the account to
every device; clients stop showing previews when it is `false` (messages
still carry them). Publishes `prefs` for the account.

## Pins

### `PUT /v1/pins/{msgid}`

Any account that can see the message pins it in its conversation. Pinning
again is a no-op. `200`:

```json
{"msgid": "dsc4182", "conv": "#lab", "pinned": true}
```

`404` for an unknown, invisible, or deleted message; `403` in an
[archived channel](#archived-channels); `400` for a bad msgid (over 256
bytes or with control characters).

### `DELETE /v1/pins/{msgid}`

Any account that can see the message unpins it. `204` (also when it was not
pinned); `404` if not visible; `403` in an archived channel; `400` for a
bad msgid.

### `GET /v1/pins?conv=<conv>`

Pinned messages in a conversation, most recently pinned first. Every pin is
returned (no `limit` or paging); pins of deleted messages are left out.
`400` for a missing or bad `conv`; `404` if the caller cannot see it.

```json
{
  "conv": "#lab",
  "pins": [
    {"message": { ...message... }, "pinned_by": "bob",
     "pinned_at": "2026-12-28T15:04:09.870Z"}
  ]
}
```

## Bookmarks

Titled links pinned to a conversation, shown in a bar under its tabs. Any
account that can read the conversation lists and adds them (the same
visibility as pins); a conversation it cannot read is `404`.

### Bookmark object

```json
{
  "id": 7,
  "conv": "#lab",
  "title": "Runbook",
  "url": "https://wiki.example.com/runbook",
  "added_by": "bob",
  "created_at": "2026-12-28T15:04:09.870Z",
  "can_delete": true
}
```

- `conv` is labelled for the caller (`@peer` for a DM).
- `can_delete`: the caller added it, or (channels only) is a channel
  operator right now. In a DM only the adder.

### `GET /v1/bookmarks?conv=<conv>`

Bookmarks in a conversation, oldest first. `400` without a good `conv`.

```json
{"conv": "#lab", "bookmarks": [ { ...bookmark... } ]}
```

### `POST /v1/bookmarks`

```json
{"conv": "#lab", "title": "Runbook", "url": "https://wiki.example.com/runbook"}
```

`201` with the new bookmark object. Rules:

- `title`: trimmed, 1 to 120 characters, no control or invisible formatting
  characters.
- `url`: trimmed, at most 2048 bytes, `http:` or `https:` followed by `//`
  and a real host (DNS name, IPv4, or `[IPv6]`), with an optional numeric
  port. Refused: any other scheme (`javascript:`, `data:`, `file:`,
  `mailto:`, ...), whitespace, control or invisible (bidi, zero-width)
  characters, backslashes, and userinfo (`https://user@host/`).
- `400` for a bad `conv`, `title`, `url`, or JSON body; `404` if the caller
  cannot read the conversation; `403` for an
  [archived channel](#archived-channels); `409` when it already has 50
  bookmarks; `413` for a body over 8 KiB.

### `DELETE /v1/bookmarks/{id}`

`204`. Allowed for whoever added it, or a current channel operator of its
channel; in a DM only for the adder. `403` for another member, and for
everyone while the channel is [archived](#archived-channels); `404` for an
unknown id, an id that is not a positive integer, or a conversation the
caller cannot read.

## Saves

Saved messages are private to each account. They are listed only through
`GET /v1/saves`; message objects and channel tag info do not carry a saved
flag.

### `PUT /v1/saves/{msgid}`

Body optional: `{"done": true}`. Saves the message for the caller. `done`
sets the flag; without it a new save starts `false` and an existing save
keeps its flag. `200` with the save item (below). `400` for a body that is
not JSON or a bad msgid; `404` for an unknown, invisible, or deleted
message.

### `DELETE /v1/saves/{msgid}`

`204`, also when the message was not saved; `404` if the message is not
visible; `400` for a bad msgid.

### `GET /v1/saves?before=<id>&limit=N`

The caller's saves, most recently saved first, by the time each message
was first saved (saving again, for example to set `done`, changes neither
`ts` nor the order). `before` is a save `id`
(integer, else `400` `bad before cursor`). `limit` defaults to 50 and is
clamped to 1..200 (`400` if not an integer). Saves in conversations the
caller can no longer see are hidden (they reappear on rejoin); saves of
deleted messages are removed.

```json
{
  "saves": [
    {"id": 7, "conv": "#lab", "done": false,
     "ts": "2026-12-28T15:04:09.870Z", "message": { ...message... }}
  ],
  "has_more": false
}
```

## Drafts and sent

Unsent composer text, one draft per `(account, conv, reply_to)`. An empty
or absent `reply_to` is the conversation's main composer; a msgid is that
thread's reply box. Drafts belong to the caller only: no route takes an
account name, and nobody else (not even the other party of a DM) can read,
overwrite, or delete them. Drafts are not visibility-checked, since they
hold only the caller's own text and nothing about the conversation. Each
account keeps at most 500 drafts of at most 16 KiB each.

### Draft object

```json
{"conv": "#lab", "reply_to": null, "text": "half a thought",
 "updated_at": "2026-12-28T15:04:09.870Z"}
```

`conv` is the caller's address (`#channel` or `@peer`). `reply_to` is
`null` for the main composer.

### `GET /v1/drafts`

`{"drafts": [ ...draft... ]}`, most recently updated first. With
`?conv=<conv>&reply_to=<msgid>`, only that one draft (an empty array if
there is none). `400` for a bad `conv` or `reply_to`.

### `PUT /v1/drafts`

Body `{"conv": "#lab", "reply_to": "<msgid>", "text": "..."}` (`reply_to`
optional). Creates or replaces the caller's draft and answers `200` with
the draft object. Text that is missing, empty, or only whitespace deletes
the draft instead and answers `204`. `400` for bad JSON, `conv`, or
`reply_to`; `413` for text over 16 KiB (`draft too long`, or a plain-text
`413` for a body over 36 KiB); `409` when the caller already has 500 other
drafts (`too many drafts`).

### `DELETE /v1/drafts?conv=<conv>&reply_to=<msgid>`

Deletes the caller's draft. `204` whether or not one existed; `400`
without a valid `conv`, or for a bad `reply_to` (over 256 bytes or with
control characters).

### `GET /v1/sent?before=<id>&limit=N`

The caller's own `PRIVMSG`/`NOTICE` messages (thread replies included),
newest first, only in conversations the caller can see right now (channel
rows reappear on rejoin). Deleted messages are left out. Never includes
another account's messages. `before` is an item `id` (integer); `400` for
a bad cursor (`bad before cursor`). `limit` defaults to 50 and is clamped
to 1..200 (`400` if not an integer).

```json
{
  "sent": [
    {"id": 412, "conv": "@bob", "message": { ...message... }}
  ],
  "has_more": false
}
```

## Scheduled send

Messages the caller wants posted later. Off unless the sidecar has
`irc_upstream` configured (which also needs `session_secret_file`: the
sidecar refuses to start with only `irc_upstream`); otherwise every
route below answers `404` `{"error": "scheduled send is not configured"}`,
which is how the web client knows to hide **Schedule for later**.

Rows belong to the account that wrote them. No route takes an account
name: another account (even the other party of a DM, or a fellow channel
member) cannot list, read, edit, send, or cancel them, and gets `404` as
for an id that does not exist. Each account may have at most **50 pending**
rows. Text is at most 16 KiB (16384 bytes, ircd's multiline `max-bytes`)
and must either split into at most 20 IRC lines the way the web client
splits it for a server without multiline, or fit one multiline batch (at
most 200 lines of up to 350 bytes, counting blank lines). Line breaks and
blank lines between paragraphs are kept. Sent, failed, and canceled rows
are deleted 30 days after their last change.

### Delivery

The sidecar's delivery worker checks for due rows every second (and at once
after a create or "send now"). For each due row it:

1. checks that the author can still see the conversation (still a member
   account of the channel) and, for a thread reply, the root message; if
   not, the row fails without contacting IRC;
2. mints a [session ticket](#irc-session-tickets) for the author, valid for
   at most two minutes (no password is stored or used);
3. opens a short-lived client to `irc_upstream` (`ircs://` IRC over TLS, or
   `wss://` IRC over WebSocket with subprotocol `irc`), sends `CAP LS 302`,
   `NICK`/`USER` (the account name), `CAP REQ :sasl` (plus `message-tags`
   for a thread reply or, when offered, for a batch, and
   `batch draft/multiline` when the message goes as a batch, see step 5),
   and `AUTHENTICATE PLAIN` with the ticket, then `CAP END`, waits for
   `001`, and sends a `PING` so the welcome burst is over. The row fails
   before signing in if the server offers no `sasl`, or no `message-tags`
   for a thread reply;
4. for a channel, sends `JOIN` (with the spelling of the latest rename) and
   waits for it (the account is already a member account, so this only
   puts the connection on the channel). If the channel was renamed in the
   meantime, the worker follows the redirect (numeric `470` or
   `FAIL JOIN CHANNEL_RENAMED`) up to 3 times and sends to the new name;
   otherwise a refused `JOIN` fails the row (`Could not join #lab, so it was
   not sent: ...`);
5. sends the message, then `PING` and waits for the `PONG`, so any refusal
   (`404 Cannot send to channel`, `FAIL BATCH MULTILINE_*`, for example) is
   seen first. A thread reply carries `@+draft/reply=<root>` (and
   `@+draft/reply=<root>;+dsc/broadcast` when it is also sent to the
   conversation). When the text
   has a line break or is longer than one IRC line and the server offers
   both `batch` and `draft/multiline` (ircd org mode), it goes as **one**
   message, exactly as the web client sends it:

   ```text
   @+draft/reply=dsc41 BATCH +s17 draft/multiline #lab
   @batch=s17 PRIVMSG #lab :Plan for Monday:
   @batch=s17 PRIVMSG #lab :
   @batch=s17 PRIVMSG #lab :first 350 bytes of a long line… 
   @batch=s17;draft/multiline-concat PRIVMSG #lab :…the rest of it
   BATCH -s17
   ```

   Lines keep their text exactly; a line over 350 bytes continues with
   `draft/multiline-concat`. Without those capabilities (or if the server
   refuses them, or the text is over its advertised `max-bytes` /
   `max-lines`) it splits the text the way the web client does for a
   server without multiline: one `PRIVMSG` per non-blank line, long lines
   split to fit a 512-byte IRC line, and text with block markup (code
   fences, `>` quotes, lists) sent as one payload with U+2028 between
   lines. After the first 4 lines the rest are paced 300 ms apart. A text
   that would then need more than 20 lines fails with
   `This message is too long for the IRC server, which does not take
   multi-line messages, so it was not sent.` and nothing is sent;
6. sends `QUIT` and marks the row `sent`, or `failed` with a readable
   `error`. If the connection drops or times out after the message went
   out, the `error` ends with `The message may have been delivered; check
   the conversation before retrying.`

The whole delivery is bounded by 30 seconds. The daemon allows one
connection per account, so a delivery briefly replaces the author's live
connection (`Session replaced by a new connection`); the web client
reconnects by itself. A row that was mid-delivery when the sidecar stopped
is marked `failed` at the next start (`The sidecar stopped while sending
this message, so it may or may not have been delivered. Check the
conversation before retrying.`), never resent blindly.

### Scheduled object

```json
{
  "id": 17,
  "conv": "#lab",
  "reply_to": null,
  "text": "Standup notes are in the doc.",
  "send_at": "2026-12-30T09:00:00.000Z",
  "status": "pending",
  "error": null,
  "created_at": "2026-12-29T17:12:03.441Z",
  "updated_at": "2026-12-29T17:12:03.441Z",
  "sent_at": null,
  "sending": false,
  "broadcast": false
}
```

`conv` is the [address](#conversation-addresses-conv) as the caller sees it.
`reply_to` is the thread msgid the reply goes to, or `null` (clients send
the root; any visible msgid in `conv` is accepted). `broadcast` is `true` for a
thread reply that is also sent to the conversation (always `false` without
`reply_to`). `status` is `pending`,
`sent`, `failed`, or `canceled`. `error` explains a `failed` row, for
example `"You are no longer a member of #lab, so it was not sent."` or
`"The IRC server refused the message: Cannot send to channel"`. `sending`
is `true` while the worker is delivering it; it cannot be changed then.
Times are RFC 3339 UTC.

### `GET /v1/scheduled?status=<status>`

`{"scheduled": [ ...scheduled... ], "max_pending": 50}`: the caller's rows,
pending first (soonest first), then the rest (most recently changed
first), at most 200. `status` filters to one status; `400` for any other
value.

### `POST /v1/scheduled`

Body `{"conv": "#lab", "reply_to": "<msgid>", "broadcast": true, "text":
"...", "send_at": "2026-12-30T09:00:00Z"}` (`reply_to` and `broadcast`
optional; `broadcast` is ignored without `reply_to`). `send_at` is RFC 3339 with
`Z` or a numeric offset, in the future, at most 366 days ahead. Answers
`201` with the scheduled object. The time is checked before the text. A
body over 36 KiB gets a plain-text `413`.

| Status | When |
|---|---|
| 400 | Bad JSON, `conv`, or `reply_to`; missing or bad `send_at`; `send_at` not in the future or too far ahead; blank text |
| 403 | `conv` is an [archived channel](#archived-channels) (`{"error": "channel is archived"}`) |
| 404 | The caller cannot see `conv` (not a member), a DM peer is not a configured account, or `reply_to` is not a visible message in `conv` |
| 409 | The caller already has 50 pending rows |
| 413 | Text over 16 KiB, or neither within 20 lines nor within one multiline batch (200 lines) |

### `PATCH /v1/scheduled/{id}`

Edit, reschedule, or send now. Body (all optional) `{"text": "...",
"send_at": "...", "send_now": true}`; unknown keys (`conv`, for example)
are `400`. `send_now` sets `send_at` to now and wakes the worker (any
`send_at` is then ignored); an empty `send_at` counts as absent. Works on
`pending` rows, and on `failed` rows given a new `send_at` or `send_now`
(the row goes back to `pending`, with `error` cleared). The conversation is
visibility-checked again; the archive state is not (only `POST` checks
it). Answers `200` with the scheduled object.

`404` for an unknown or non-numeric id, another account's row, a
conversation the caller can no longer see (`unknown or invisible
conversation`), or a thread root it can no longer see (`unknown thread
root`); `409` for a sent or canceled row, a row being sent right now, or
(retrying a failed row) 50 pending rows already; `400` for a failed row
given neither `send_at` nor `send_now` (`pick a new send_at (or send_now)
to retry a failed message`); otherwise `400`/`413` as for `POST`.

### `DELETE /v1/scheduled/{id}`

On a `pending` row: cancels it (it is never sent) and answers `200` with
the scheduled object, `status` `canceled`. On a sent, failed, or canceled
row: removes it from the list and answers `204`. `404` for an unknown or
non-numeric id or another account's row; `409` while it is being sent.

## Reminders

Personal "remind me about this" items. Always available (no configuration).
A reminder belongs to the account that wrote it; no route takes an account
name, and another account's id answers `404` like a missing one. Each
account may have at most **200 open** reminders (`pending` or `due`).
`done` reminders are deleted 30 days after their last change (normally
when they were finished; editing a `done` reminder's text restarts the
30 days).

A background worker looks every second for `pending` reminders whose time
has come and **fires** each one once: it becomes `due` (in one guarded
database update, so a restart neither loses nor repeats it), a `reminders`
[change](#change-feed) is published for the owner, and (with
[Web Push](#web-push) configured and `desktop_mode` not `none`) a
`reminder` push is queued to each of the owner's subscriptions. While the
owner is in do-not-disturb or quiet hours the reminder waits and fires when
both have ended (`held` is `true` meanwhile). A `due` reminder stays `due`
until the owner completes or reschedules it; clients show it as a badge and
a notice.

### Reminder object

```json
{
  "id": 7,
  "text": "Reply to the vendor",
  "due_at": "2026-12-29T15:00:00.000Z",
  "state": "pending",
  "msgid": "dsc4182",
  "conv": "#lab",
  "message": {
    "msgid": "dsc4182", "conv": "#lab", "from": "bob",
    "text": "Can someone confirm the invoice?", "ts": "2026-12-29T09:12:44.120Z",
    "reply_to": null
  },
  "message_gone": false,
  "held": false,
  "fired_at": null,
  "completed_at": null,
  "created_at": "2026-12-29T09:13:02.551Z",
  "updated_at": "2026-12-29T09:13:02.551Z"
}
```

- `state` is `pending` (waiting), `due` (fired, not done), or `done`.
- `text` may be `""` for a reminder about a message (at most 1000
  characters, trimmed, no control characters, so no line breaks).
- `message` is the linked message as the owner may see it **now**,
  resolved on every read; nothing of it is stored in the reminder. When it
  was deleted, or the owner can no longer see its conversation (left the
  channel), `msgid`, `conv`, and `message` are `null` and `message_gone` is
  `true`. Without a linked message all four are `null` / `false`.
- `held`: past `due_at` but waiting for do-not-disturb or quiet hours to end.
- Times are RFC 3339 UTC. `fired_at` is set once it fired (kept when it is
  completed, cleared by a reschedule); `completed_at` is set while `done`.

### `GET /v1/reminders?state=<state>`

```json
{"reminders": [ ...reminder... ], "due_count": 1, "max_open": 200}
```

`due` first (most recently fired first), then `pending` (soonest first),
then `done` (most recently changed first), at most 400. `state` is `open`
(`pending` and `due`), `pending`, `due`, or `done`; any other value is
`400`. `due_count` is the number of `due` reminders (the badge).

### `POST /v1/reminders`

Body `{"text": "Reply to the vendor", "msgid": "dsc4182", "due_at":
"2026-12-29T15:00:00Z"}`: `text` and/or `msgid`, and `due_at` (RFC 3339
with `Z` or an offset). `due_at` only has to be after now (a few seconds
ahead is fine) and at most 366 days ahead. Answers `201` with the reminder
object, `state` `pending`. A body over 16 KiB gets a plain-text `413`.

| Status | When |
|---|---|
| 400 | Bad JSON or an unknown key; missing or bad `due_at`, not in the future, or too far ahead; neither `text` nor `msgid`; text too long or with control characters; a malformed `msgid` |
| 404 | `msgid` is not a message the caller can see (missing, deleted, or in a conversation it is not part of) |
| 409 | The caller already has 200 open reminders |

### `PATCH /v1/reminders/{id}`

Body (all optional; unknown keys are `400`):

- `{"state": "done"}`: complete it (from `pending` or `due`; on a `done`
  one it refreshes `completed_at`).
- `{"due_at": "2026-12-30T09:00:00Z"}`: reschedule; it becomes `pending`
  again (also from `due` or `done`; reopening a `done` one counts against
  the 200 open).
- `{"text": "..."}`: change the text (alone or with `due_at`).

`{"state": "pending"}` without `due_at` on a `done` reminder, and
`state: "done"` together with `due_at`, are `400`; on a `pending` or `due`
reminder, `{"state": "pending"}` without `due_at` changes nothing but the
text. Also `400`: a `state` other than `done` or `pending`, a bad `text`
or `due_at` (as for `POST`), or clearing the text of a reminder with no
linked message (`a reminder needs text or a msgid`). Answers `200` with the
reminder object. `404` for an unknown or non-numeric id or another
account's reminder; `409` when reopening would exceed 200 open.

```json
{"id": 7, "text": "Reply to the vendor", "due_at": "2026-12-29T15:00:00.000Z",
 "state": "done", "msgid": null, "conv": null, "message": null, "message_gone": false,
 "held": false, "fired_at": "2026-12-29T15:00:00.412Z",
 "completed_at": "2026-12-29T15:03:10.001Z",
 "created_at": "2026-12-29T09:13:02.551Z", "updated_at": "2026-12-29T15:03:10.001Z"}
```

### `DELETE /v1/reminders/{id}`

Deletes it in any state; `204`. `404` for an unknown or non-numeric id or
another account's reminder.

## Group DMs

A group DM is a private (`+i`) dsc-ircd channel named `#gdm-<id>` (`<id>` is
12 lowercase hex characters). The sidecar stores only its metadata: an
optional display name, the intended members, and who created it. It never
creates, joins, or invites on IRC; the client does that after
`POST /v1/group-dms` returns the channel name.

Access follows channel membership from the event log, like every other
channel read: `JOIN` grants, `PART` and `KICK` revoke. A group DM the
caller cannot see answers `404`, the same as any invisible conversation.
So the creator can use a new group DM before joining it, the creator also
sees it while **nobody** is joined to the channel yet.

### Group DM object

```json
{
  "conv": "#gdm-3f9c0a1b2d4e",
  "display_name": null,
  "members": ["alice", "bob", "carol"],
  "created_by": "alice",
  "created_at": "2026-12-28T15:04:05.123Z",
  "last_ts": "2026-12-28T15:09:41.002Z"
}
```

- `display_name`: custom name (1–80 characters), or `null`, in which case
  clients show the participant list.
- `members`: the intended members, creator included, configured spelling,
  sorted case-insensitively. This is the set given at creation; who is
  joined right now is IRC state (`NAMES`).
- `last_ts`: `ts` of the newest non-deleted message in the channel, or
  `null`.

### `POST /v1/group-dms`

```json
{"members": ["bob", "carol"], "display_name": "Launch crew"}
```

`members` lists 2 to 8 **other** accounts; the caller is always added.
Names compare ASCII case-insensitively and must be configured accounts.
`display_name` is optional (trimmed; empty means none).

If `display_name` is absent or empty and an **unnamed** group DM with exactly
the same member set already exists and is visible to the caller, that one is
returned with `200` instead of creating another. Otherwise a new one is made:
`201` with the group DM object.

`400` for a missing or non-list `members`, fewer than 2 or more than 8 other
members, a duplicate, an unknown account, the caller listed in `members`, or
a `display_name` over 80 characters or with control characters.

### `GET /v1/group-dms`

The caller's visible group DMs, most recently active (or created) first.

```json
{"group_dms": [ { ...group DM... } ]}
```

### `GET /v1/group-dms/{conv}`

One group DM (`conv` is the channel name, URL-encoded: `%23gdm-...`, any
case). `404` if it does not exist, is not a `#gdm-` name, or the caller
cannot see it; `400` (`bad group DM name`) for an empty name, one over 256
bytes, or one with control characters.

### `PATCH /v1/group-dms/{conv}`

```json
{"display_name": "Launch crew"}
```

Any member who can see the group DM may rename it. `display_name` is
trimmed; `""` or `null` clears it back to the participant-list default.
`200` with the updated object. `400` for a missing `display_name`, a value
that is not a string or `null`, one over 80 characters or with control
characters, or a bad name as for `GET`; `404` as for `GET`.

## Mutes and do-not-disturb

Both are private to the caller: no route takes an account name, and nobody
can read or change another account's mutes or preferences.

### Mute object

```json
{"conv": "#lab", "mute_mentions": false, "created": "2026-12-29T10:00:00.000Z"}
```

A mute is keyed by `(account, conv)`. What it holds back:

| | anything else | `mention` / `broadcast` / `here` / `keyword` for the caller |
|---|---|---|
| `mute_mentions: false` (default) | held back | held back |
| `mute_mentions: true` | held back | **notifies** |

So `mute_mentions: true` means "mute this conversation, but let mentions of
me through". The web client applies the same rule to its sidebar: a muted
conversation is dimmed and shows no unread dot or count; when the mute has
`mute_mentions: true`, a conversation with unread direct or group mentions
or keyword matches (the `mentions` count of `GET /v1/unread`) still shows
its mention badge.
`@channel` / `@here` are not in that count, so they break through a mute for
push only.

### `GET /v1/mutes`

```json
{"mutes": [ ...mute object... ]}
```

Oldest first.

### `PUT /v1/mutes/{conv}`

`{conv}` is a [conversation address](#conversation-addresses-conv),
percent-encoded (`/v1/mutes/%23lab`, `/v1/mutes/@bob`). Optional body
`{"mute_mentions": true}` (default `false`); a PUT on a muted conversation
replaces `mute_mentions`. `200` with the mute object. `400` for a bad
address or body, `404` for a channel the caller is not a member of (this
includes a new group DM's creator before anyone has joined it), `409` past
1000 mutes (`too many mutes`).

### `DELETE /v1/mutes/{conv}`

Unmute. `204` whether or not it was muted; no membership check, so a channel
you left can still be unmuted.

### Notification preferences

One row per account:

| Field | Value | Default |
|---|---|---|
| `dnd_until` | RFC 3339 time; everything is paused until then. Stored normalized to UTC (`...Z`). A past time is kept but inactive. | `null` |
| `quiet_start`, `quiet_end` | `HH:MM`, daily quiet hours: start inclusive, end exclusive; may wrap past midnight (`22:00`..`07:00`); equal values are an empty window. Set both or neither. | `null` |
| `quiet_tz` | `UTC` (also `Z`, any case) or a fixed offset `+HH:MM` / `-HH:MM` (at most 14:00) that quiet hours are read in; stored trimmed, as sent. The sidecar has no time zone database, so clients send the current offset (the web client re-sends it when it changes, e.g. at a DST switch). `null` means UTC. | `null` |
| `desktop_mode` | Legacy: `all`, `mentions`, or `none`. Only `none` matters to the server: it holds back every Web Push (and clients treat it as "no alerts at all"). Rows stored before `notify_level` existed read `all`, so it is not a level. | `all` |
| `notify_level` | `mentions` or `all`: the default level of **channels**. At `all`, every top-level message in a channel alerts; at `mentions`, only mention-like ones. Group DMs default to `all` regardless; a [per-conversation level](#notify-levels) overrides both. | `mentions` |
| `notify_threads` | `true` or `false`: replies in threads the account [follows](#following-threads) alert. | `true` |
| `keywords` | Up to 20 words or phrases, each 2 to 60 characters after trimming (inner whitespace collapsed to one space), with at least one letter or digit and no control characters. Case-insensitive repeats are dropped (the first spelling is kept). Matching is described under [Activity](#activity). | `[]` |

### `GET /v1/preferences/notifications`

```json
{"dnd_until": "2026-12-29T13:00:00.000Z", "quiet_start": "22:00",
 "quiet_end": "07:00", "quiet_tz": "+01:00", "desktop_mode": "all",
 "notify_level": "mentions", "notify_threads": true,
 "keywords": ["release train", "deploy"],
 "dnd_active": true, "quiet_active": false}
```

`dnd_active` (the same value as on `GET /v1/people`) is `true` while
`dnd_until` is in the future **or** quiet hours are on; `quiet_active` is
quiet hours alone.

### `PUT /v1/preferences/notifications`

A partial update: fields that are absent keep their value, `null` (or `""`
for the string fields) resets one to its default (`desktop_mode` `all`,
`notify_level` `mentions`, `notify_threads` `true`, `keywords` `[]`).
`notify_threads` is a boolean, `keywords` an array of strings (it replaces
the whole list), the rest strings.

```json
{"notify_level": "all", "keywords": ["  Release   Train ", "deploy", "DEPLOY"]}
```

stores `"keywords": ["Release Train", "deploy"]`. `200` with the full object
as above. `400` for a body that is not a JSON object, an unknown field, a
bad value, more than 20 keywords, a keyword out of bounds, or only one of
`quiet_start` / `quiet_end`.

### Notify levels

A per-conversation level for a channel or group DM, private to the caller:
`all` (every top-level message alerts) or `mentions` (only mention-like
ones). The **effective level** of a channel or group DM is its override,
else `all` for a group DM (`#gdm-...`), else the account's `notify_level`.
1:1 DMs have no level: they always alert (see [Web Push](#web-push)).

### `GET /v1/notify-levels`

```json
{"levels": [{"conv": "#gdm-1a2b3c4d5e6f", "level": "mentions"},
            {"conv": "#lab", "level": "all"}]}
```

By conversation.

### `PUT /v1/notify-levels/{conv}`

`{conv}` is a percent-encoded `#channel` (a group DM is its `#gdm-`
channel). Body `{"level": "all"}` or `{"level": "mentions"}`. `200`:

```json
{"conv": "#lab", "level": "all"}
```

`400` for an `@peer` address, a bad address, or a missing or bad `level`;
`404` for a channel the caller is not a member of (as for mutes, this
includes a group DM nobody has joined yet); `409` past 1000 overrides.

### `DELETE /v1/notify-levels/{conv}`

Remove the override (back to the default). `204` whether or not there was
one; no membership check. `400` for an `@peer` or bad address.

## Sidebar sections

Each account's own custom sidebar sections: an ordered list of named
sections, each holding an ordered list of conversations. Private to the
caller like mutes: no route takes an account name, and nobody can read or
change another account's sections.

A stored `conv` is only a label. Storing `#secret` grants no access to it
(every message route still checks membership), and membership is not
checked here, so a channel you left keeps its place if you rejoin. Clients
skip conversations the user is not in.

### Section object

```json
{"id": "s-k3x9a1", "name": "Projects", "collapsed": false,
 "convs": ["#lab", "@bob", "#gdm-1a2b3c4d5e6f"]}
```

| Field | Value |
|---|---|
| `id` | Chosen by the client: 1 to 64 of `A-Z a-z 0-9 _ -`, unique in the list. |
| `name` | 1 to 60 characters after trimming, no control characters, unique in the list (case-insensitive). Returned trimmed. |
| `collapsed` | `true` or `false`; absent or `null` is `false`. |
| `convs` | Up to 200 [conversation addresses](#conversation-addresses-conv) (`#channel`, `@peer`; a group DM is its `#gdm-` channel). Absent or `null` is `[]`. Returned lowercased, from the caller's point of view. A conversation may be in at most one section. |

### `GET /v1/sidebar/sections`

```json
{"sections": [
  {"id": "s-k3x9a1", "name": "Projects", "collapsed": false, "convs": ["#lab", "@bob"]},
  {"id": "s-p0q7zz", "name": "Later", "collapsed": true, "convs": []}
]}
```

In stored order. `{"sections": []}` for an account that never saved any.

### `PUT /v1/sidebar/sections`

Replaces the caller's whole list with the body (same shape as `GET`, at
most 30 sections) and answers `200` with the stored list, normalized:

```json
{"sections": [
  {"id": "s-k3x9a1", "name": " Projects ", "collapsed": false, "convs": ["#Lab", "@Bob"]}
]}
```

```json
{"sections": [
  {"id": "s-k3x9a1", "name": "Projects", "collapsed": false, "convs": ["#lab", "@bob"]}
]}
```

`{"sections": []}` clears it. `400` (and nothing changes) for a body
without a `sections` array, more than 30 sections, a bad or repeated `id`,
a bad or repeated `name`, a `collapsed` that is not a boolean, more than 200
conversations in a section, a bad `conv`, or a conversation in two sections
(or twice in one). Clients send the full list after every change, one
request at a time, so changes cannot land out of order.

## Calls

Optional: only with a `[calls]` section (see `docs/dev/calls.md`). Without
it every route here answers `404` `{"error": "calls are not configured"}`,
and clients hide their Call button. Slice 1 is **1:1 audio in DMs**.

The audio goes browser to browser over WebRTC, relayed by the operator's
TURN server when the two cannot connect directly. The sidecar keeps the
call state, rings, passes the WebRTC setup messages between the two
browsers, and mints TURN credentials. None of this goes over IRC: the only
IRC traffic is the caller's DM line (below).

Rules:

- A call belongs to one DM. Only the two accounts of the DM can see or act
  on it; anyone else gets `404` from every route. Identity is the bearer
  token's account.
- One live (ringing or active) call per DM: starting one where another is
  live returns that call, and if the caller of the live call is the other
  person and it is ringing, starting it answers it (both pressed Call at
  once). One live call per account: `409 peer is on another call` or
  `409 you are already in a call`. A refused call leaves no record.
- **Legs.** The caller's side is bound to the session that started the
  call, the callee's to the session that answered. Only that session may
  send or poll signals (`403 not your call leg` for any other, including
  another session of the same account). Other sessions see the call
  (`mine: false`) and may hang up.
- **Timeouts.** A call that rings `ring_secs` unanswered ends `missed`. A
  side that has not polled its signals (or sent one) for 40 s is gone, and
  the call ends `lost`. A restart of the sidecar ends every open call
  (`restart`).
- **Ringing.** Every change publishes a [`calls` change](#change-feed) to
  both accounts. A new call also queues a [`call` push](#web-push) for the
  callee.

### Call object

```json
{"id": "9f0c2d6e4b1a8c3f5e7d9b0a2c4e6f81", "conv": "@bob",
 "caller": "alice", "callee": "bob", "direction": "outgoing",
 "state": "active", "reason": null,
 "created": "2026-12-30T10:00:00.000Z", "answered": "2026-12-30T10:00:07.120Z",
 "ended": null, "duration_secs": null, "version": 2, "mine": true}
```

- `id`: 32 lowercase hex characters.
- `conv`: the DM as the reader addresses it (`@peer`).
- `direction`: `outgoing` for the caller, `incoming` for the callee.
- `state`: `ringing`, `active`, or `ended`.
- `reason` (`null` until ended): `completed` (answered, then hung up),
  `missed`, `declined`, `cancelled` (the caller hung up while it rang),
  `lost` (a side stopped polling), `failed` (a client reported that the
  audio connection could not be made), or `restart`.
- `duration_secs`: from answer to end, once both are known.
- `version`: goes up on every state change.
- `mine`: this session holds the reader's side of the call. An incoming
  ringing call is `false` on every session until one answers.

### The DM line

After `POST /v1/calls` creates a call, the caller's client sends one
ordinary DM over its own IRC connection:

```text
@+dsc/call=9f0c2d6e4b1a8c3f5e7d9b0a2c4e6f81 PRIVMSG bob :started a call in Toight
```

The text is what IRC clients see. Ingest links the message to the call
only when the tag names a call in that DM started by the sender (the
first such line wins), and then does not push it as a `dm`: the call
itself rings. Clients render a message carrying `+dsc/call` from
`GET /v1/calls/{id}` ("Call · 12 min", "Missed call", ...), falling back to
the text on `404`. A call that ends `missed` gives the callee a
`missed_call` [Activity](#activity) item on this line.

### `GET /v1/calls/config`

```json
{"enabled": true, "ring_secs": 45, "turn": true}
```

`turn` is `false` when no TURN server is configured (calls then work only
between people who can reach each other directly).

### `POST /v1/calls`

Body `{"conv": "@bob"}`. Answers `200`:

```json
{"call": {...}, "ice_servers": [{"urls": ["turn:chat.example.com:3478?transport=udp",
  "turns:chat.example.com:5349?transport=tcp"],
  "username": "1767117600:alice", "credential": "e02x...uhg="}]}
```

`ice_servers` is passed to `RTCPeerConnection` as is: TURN only, with a
credential minted for the caller (TURN REST: the username is
`<expiry_unix>:<account>`, the credential the base64 HMAC-SHA1 of it with
the secret shared with coturn). It is `[]` without TURN. No public STUN
server is ever added. Credentials appear only in this response and the
answer's, never in any other route, push, or log.

`400` for anything but `@peer`, or yourself; `404` `no such account`;
`409` as under the rules above.

### `GET /v1/calls?active=1`

```json
{"calls": [{...}]}
```

The caller's ringing and active calls, oldest first. A tab polls this on
a `calls` hint: an `incoming` `ringing` call shows the ringing banner; an
`active` call with `mine: false` means it was answered on another device.

### `GET /v1/calls/{id}`

One [call object](#call-object), live or ended (ended calls are read from
the database, with `mine: false`).

### `POST /v1/calls/{id}/answer`

The callee answers from this session: `{"call", "ice_servers"}` with a
credential minted for the callee. Answering again from the same session
returns the call. `409 answered on another device` when another session
answered first; `409 call is not ringing` otherwise (also for the caller).

### `POST /v1/calls/{id}/decline`

The callee declines a ringing call (`declined`; the caller declining
cancels it): `{"call"}`. `409 call is not ringing` for an active call.
Declining an ended call returns it unchanged.

### `POST /v1/calls/{id}/leave`

Hang up, from any session of either account: `{"call"}`. A 1:1 call ends
for both: `completed` when active, `cancelled` or `declined` while it
rings. Optional body `{"reason": "failed"}` when the audio connection
could not be made (`failed`); any other `reason` is `400`. Leaving an
ended call returns it unchanged.

### `POST /v1/calls/{id}/signal`

Pass one WebRTC setup message to the other side: `{"type": "offer",
"data": {...}}`. `type` is 1 to 32 of `A-Z a-z 0-9 _ -` (the web client
uses `offer`, `answer`, and `candidate`); `data` is any JSON. The sidecar
does not read either beyond that, keeps them in memory only until the
other side polls them, and never stores or logs them. Answers `202
{"seq": 5}`. Body at most 16 KiB (`413`). `409 call is not active` before
the answer and after the end; `429` with 64 signals waiting for the other
side, or more than 100 from one side in 10 s.

### `GET /v1/calls/{id}/signal?after=<seq>&v=<version>&wait=<secs>`

Long poll for this side of the call:

```json
{"call": {...}, "signals": [{"seq": 5, "type": "offer", "data": {...}}],
 "cursor": 5}
```

Answers at once when there are signals for this side with `seq` above
`after`, when the call's `version` is not `v` (or `v` is absent), or when
the call ended; otherwise after `wait` seconds (at most 25). Pass the
returned `cursor` as the next `after`: signals up to it are then dropped,
so a lost answer is delivered again. Polling keeps this side alive: the
caller polls from the moment the call starts (that is how it learns of the
answer), the callee from its answer. `403 not your call leg` for a session
that does not hold this side (the callee before answering). An ended call
no longer in memory answers with its stored state and no signals.

## Web Push

Optional: only with a `[push]` section in the config. Without it every
route here answers `404` `{"error": "push is not configured"}` (after the
usual `401` check), and clients should hide their notification controls.

When ingest sees a new `PRIVMSG` (never a `NOTICE`), every account that has at least one
subscription, is not the sender, and can see the conversation (a party of
the DM, or a current member of the channel or group DM) is considered. The
**decision order** picks at most one push `kind` per recipient; the first
rule that applies wins:

1. **Mention-like**: the recipient got a `mention`, `broadcast`, `here`, or
   `keyword` [Activity](#activity) item for this message → `mention`.
2. **Followed thread reply**: the message is a reply, the recipient
   [follows](#following-threads) the thread, and their `notify_threads` is
   `true` → `reply`.
3. **1:1 DM**: the message is in a 1:1 DM, and it is top-level or a reply in
   a thread the recipient follows → `dm`. (So a reply in a DM thread the
   recipient unfollowed alerts only through rule 1.)
4. **Level `all`**: the message is **top-level** in a channel or group DM
   (or a thread reply also sent to it, `broadcast: true`) whose
   [effective level](#notify-levels) for the recipient is `all` →
   `message`. A broadcast reply in a 1:1 DM alerts under rule 3 even when
   the thread is not followed. One push per person either way: a follower
   of the thread gets `reply`, a mentioned person `mention`.
5. Otherwise nothing. In particular a reply in a thread the recipient does
   not follow never alerts through level `all`, and with
   `notify_threads: false` a reply in a followed channel or group DM thread
   alerts only through rule 1, unless (in both cases) the reply was also
   sent to the conversation (`broadcast: true`), which rule 4 treats as
   top-level.

Then the result is **held back** (nothing is queued) when the recipient is
in do-not-disturb or quiet hours, has `desktop_mode: "none"`, or
[muted](#mutes-and-do-not-disturb) the conversation, unless the mute has
`mute_mentions: true` and rule 1 applied. The check happens when the
message is ingested: a push held back is not sent later when DND ends. Each
recipient gets at most one push per message (to each of their
subscriptions). Messages whose `ts` is more than 10 minutes from the
sidecar's clock are not pushed, so a replay of the event log (a fresh
database, a log rotation) does not push old history.

Clients deciding live alerts from the WebSocket should mirror this order,
with `GET /v1/threads/following` for rule 2 and 3, `GET /v1/notify-levels`
and `GET /v1/preferences/notifications` for rule 4, and their own keyword
match (same folding as under [Activity](#activity)) for rule 1.

Delivery runs in the background, oldest first: payloads are encrypted with
`aes128gcm` (RFC 8291) and the request is signed with VAPID (RFC 8292,
`Authorization: vapid t=..., k=...`), with `TTL: 86400` and
`Urgency: high`. A `404` or `410` from the push service deletes the
subscription, and so does a stored endpoint or key that can no longer be
used; `408`, `429`, `5xx`, and network errors are retried with backoff
(starting at 5 s and doubling, 5 attempts); any other answer drops that one
push. A
push not delivered within an hour, or whose message was deleted first, is
dropped. Endpoints are capability URLs and are never logged.

Push payload (the JSON the service worker receives):

```json
{"v": 1, "kind": "dm", "conv": "@bob", "from": "bob",
 "msgid": "dsc-0f3a", "ts": "2026-12-28T15:04:09.870Z"}
```

`kind` is `mention`, `reply`, `dm`, or `message` (rules 1 to 4 above),
`reminder` (see [Reminders](#reminders)), or `call` (see [Calls](#calls)). A
`reply` push (and any other push for a thread reply) adds `"root"`, the
thread's root msgid, so a click can open the thread:

```json
{"v": 1, "kind": "reply", "conv": "#lab", "from": "bob",
 "msgid": "dsc-0f40", "root": "dsc-0f3a", "ts": "2026-12-28T15:05:00.000Z"}
```

`conv` is the conversation address as the
recipient uses it (`#channel` or `@peer`).

A `reminder` push names the caller's own [reminder](#reminders) instead of
a new message. It is queued when the reminder fires (not held back by
mutes; do-not-disturb and quiet hours delay the firing itself; nothing is
queued with `desktop_mode: "none"`), and built when it is sent: a reminder
completed, rescheduled, or deleted in between is dropped. `conv`, `msgid`, and `root`
describe the linked message and are `""` (no `root`) when there is none or
it was deleted or is no longer visible. `from` is always `""`. `body` (with
`push_preview = true` only) is the reminder's text, or the linked message's
text when the reminder has none:

```json
{"v": 1, "kind": "reminder", "reminder": 7, "conv": "#lab", "from": "",
 "msgid": "dsc4182", "ts": "2026-12-29T15:00:00.412Z"}
```

A `call` push rings the callee of a new [call](#calls) on each of their
subscriptions. It names the call, not a message, and carries no text:

```json
{"v": 1, "kind": "call", "conv": "@alice", "from": "alice",
 "call": "9f0c2d6e4b1a8c3f5e7d9b0a2c4e6f81", "ts": "2026-12-30T10:00:00.000Z"}
```

It is held back by do-not-disturb, quiet hours, and `desktop_mode: "none"`
(an open tab still shows the call), but not by muting the DM. Its `TTL`
is what is left of the ring time, and it is built when it is sent: a call
answered, declined, or past its ring time is dropped unsent. The caller's
DM line for the call is not pushed as a `dm`.

`body` (the message text on one
line: line breaks of a multiline message become one space; no control
characters; longer text is cut to 200 characters and `…` appended) is
added only when the
operator sets `push_preview = true`: by default no message text passes
through the browser vendors' push relays.

### `GET /v1/push/vapid-public-key`

```json
{"public_key": "BNc...base64url, 65-byte uncompressed P-256 point"}
```

Pass it, decoded, as `applicationServerKey` to `pushManager.subscribe()`.

### `POST /v1/push/subscribe`

Body (from `PushSubscription.toJSON()`; `label` optional, at most 64
characters, shown in the subscription list):

```json
{"endpoint": "https://push.example.com/send/...",
 "p256dh": "BOr...", "auth": "Xk...", "label": "Firefox on Android"}
```

The endpoint must be an `https://` URL of at most 2048 bytes, without
credentials or a `#fragment`, on a public host: no `localhost` /
`*.localhost`, single-label, `.local`, or `.internal` names, and no
non-public IP literal (loopback, private, link-local, CGNAT, unspecified,
`0.0.0.0/8`, broadcast, documentation, multicast or reserved, IPv6
unique-local; IPv4-mapped IPv6 is checked as IPv4). Host names are not
resolved when checking. `[push] allow_insecure_endpoints` (tests only)
lifts these rules. `p256dh` must decode to a 65-byte uncompressed
P-256 key and `auth` to 16 bytes (base64url, padding optional).

`201` with the subscription:

```json
{"id": "9f2c...32 hex", "endpoint": "https://...", "label": "Firefox on Android",
 "created": "2026-12-28T15:04:09.870Z"}
```

Subscribing an endpoint that is already stored (the same browser) updates
its keys and label and keeps its `id`; if it belonged to another account it
moves to the caller and anything queued for the old account is dropped.
`400` for a bad endpoint, key, secret, label, or body. `409`
`{"error": "too many push subscriptions"}` when the caller already has 10
(also when taking over another account's endpoint). `413` for a body over
8 KiB.

### `DELETE /v1/push/subscribe/{id}`

`204`. `404` if the caller has no subscription with that id; `400` for an
id that is not 32 lowercase hex characters. Queued pushes for it are
dropped. Clients call this on sign-out.

### `GET /v1/push/subscriptions`

The caller's subscriptions, oldest first. Keys are never returned.

```json
{"subscriptions": [{"id": "9f2c...", "endpoint": "https://...",
                    "label": "laptop", "created": "2026-12-28T15:04:09.870Z"}]}
```

## Change feed

A long poll that says *which* shared data changed, so a signed-in client
can refetch only that, through the normal routes and their authorization.
A change is a hint, never the data: `{"topic": "pins", "conv": "#lab"}`.
Clients should keep a periodic refresh as a safety net (some changes, such
as quiet hours starting or a status expiring, are never published) and
fall back to it when this route answers `404` (an older sidecar).

### `GET /v1/changes?since=<cursor>&wait=<secs>&client=<id>`

- Without `since` (or with an empty one): answers at once with the current
  cursor, `{"cursor": "...", "changes": []}`. Take it **before** loading
  data, then poll from it.
- With `since`: answers as soon as there is a change the caller may see
  after that cursor, or after `wait` seconds (default `0`, at most `25`)
  with `"changes": []`. Either way the new `cursor` is past everything
  read so far, including changes the caller may not see; send it as the
  next `since`.
- A burst is coalesced: after the first visible change the answer waits
  about 200 ms for more. Hints are deduplicated (one per `topic` and
  `conv`), oldest first.
- `client` (optional, 1-64 of `A-Z a-z 0-9 _ -`, else `400`): changes made
  by requests carrying the same id in an `X-Dsc-Client` header are left out,
  so a tab is not told about its own writes. Its cursor still moves on.
- `400` for a bad `wait` or `client`; `401` without a valid token.
- An account may have 6 polls waiting. A new poll ends an earlier one with
  the same `client`, or the oldest one when all 6 are in use; the ended
  poll answers with `"changes": []`. Abandoned polls that a proxy keeps
  open therefore never lock out a reloaded page.

```json
{"cursor": "5f0c9a1e2b3d4c6f-1042",
 "changes": [{"topic": "profiles"},
             {"topic": "pins", "conv": "#lab"},
             {"topic": "pins", "conv": "@bob"},
             {"topic": "drafts"}]}
```

`reset` replaces `changes` when the cursor cannot be served: it is
malformed, from an earlier run of the sidecar (cursors live in memory and
are not kept across restarts), ahead of this run, or older than the last
4096 changes; or more than 200 distinct hints are pending. Refetch
everything, then poll from the returned cursor.

```json
{"cursor": "5f0c9a1e2b3d4c6f-1042", "reset": true}
```

On shutdown every waiting poll answers at once with `"changes": []`.

| Topic | Who gets it | `conv` | Published when |
|---|---|---|---|
| `profiles` | everybody | no | `PUT /v1/profile`, `PUT` / `DELETE /v1/profile/status`, `PUT` / `DELETE /v1/profile/avatar` |
| `presence-dnd` | everybody | no | `PUT /v1/preferences/notifications` changed `dnd_until` or quiet hours (`GET /v1/people` `paused`). Quiet hours starting or ending on the clock publish nothing. |
| `bookmarks` | who can see `conv` | yes | `POST /v1/bookmarks`, `DELETE /v1/bookmarks/{id}` |
| `pins` | who can see `conv` | yes | `PUT` / `DELETE /v1/pins/{msgid}` |
| `channel-meta` | who can see `conv` | yes | `PUT /v1/channels/{channel}/meta`; event-log `JOIN`, `PART`, `KICK`, `OP`, `DEOP`, `ARCHIVE`, `UNARCHIVE`, `RENAME` (members, operators, archive state, the new name) |
| `channel-rename` | who can see `conv` | yes | event-log `RENAME`: `conv` is the new name. Refetch everything keyed by the channel (history, unread, details, mutes, levels, drafts, sections, bookmarks, pins); see [Renamed channels](#renamed-channels) |
| `group-dms` | who can see `conv` | yes | `POST /v1/group-dms`, `PATCH /v1/group-dms/{conv}`; an event-log `JOIN`, `PART`, `KICK`, `OP`, `DEOP`, `ARCHIVE`, or `UNARCHIVE` of a group DM |
| `groups` | everybody | no | `PUT` / `DELETE /v1/groups/{handle}` |
| `emoji` | everybody | no | `POST /v1/emoji`, `DELETE /v1/emoji/{name}` |
| `prefs` | the account | no | `PUT /v1/preferences/notifications`, `PUT /v1/preferences/link-previews` |
| `mutes` | the account | no | `PUT` / `DELETE /v1/mutes/{conv}` |
| `notify-levels` | the account | no | `PUT` / `DELETE /v1/notify-levels/{conv}` |
| `follows` | the account | no | `PUT` / `DELETE /v1/threads/{msgid}/follow` |
| `drafts` | the account | no | `PUT` / `DELETE /v1/drafts` |
| `saves` | the account | no | `PUT` / `DELETE /v1/saves/{msgid}` |
| `sections` | the account | no | `PUT /v1/sidebar/sections` |
| `read` | the account | no | `POST /v1/read`, `POST /v1/unread`, `POST /v1/read/all`, `POST /v1/threads/{msgid}/read`, `POST /v1/activity/read` |
| `scheduled` | the account | no | `POST /v1/scheduled`, `PATCH` / `DELETE /v1/scheduled/{id}`; the worker recorded a delivery as sent or failed |
| `reminders` | the account | no | `POST /v1/reminders`, `PATCH` / `DELETE /v1/reminders/{id}`; the reminder worker fired one (`pending` → `due`) |
| `previews` | who can see `conv` | yes | the [link preview](#link-previews) worker finished a message's previews; `DELETE /v1/messages/{msgid}/previews` |
| `calls` | the two accounts of the call | no | a [call](#calls) started, was answered, or ended (by a route, a ring timeout, or a lost leg). Refetch `GET /v1/calls` |

- Only successful (2xx) writes publish. Sessions, files, and push
  subscriptions publish nothing (files reach clients as messages). Call
  routes publish `calls` themselves, to both accounts; signals publish
  nothing here (they reach the other side through the call's own poll).
- "Who can see `conv`" is checked when the hint is read, with the same
  rules as every other route: current channel members, the two DM
  parties, and a group DM's members (or, before anyone joined, its
  creator). Someone who has left no longer gets that conversation's hints.
  `conv` is labelled for the reader (`@peer` for a DM).
- Messages, reactions, edits, and deletes are not in the feed: they arrive
  over IRC. Link previews, which come later from the sidecar, are
  (`previews`).
- The cursor counts every change on the server, so it reveals roughly how
  busy the server is, never what changed for others.

## Status codes

| Code | When |
|---|---|
| 200 | OK (also: an existing unnamed group DM reused; profile, status, and avatar writes and deletes) |
| 201 | File or custom emoji uploaded, push subscription saved, group DM created, message scheduled, reminder created, user group created, bookmark added |
| 204 | Logout, CORS preflight, activity read, unpin, unsave, unmute, notify level cleared, draft deleted (also `PUT /v1/drafts` with blank text), file delete, custom emoji delete, push unsubscribe, finished scheduled message removed, reminder deleted, user group deleted, bookmark removed, link previews removed |
| 400 | Bad body, bad `limit`/`offset`/`before`, bad change-feed `wait` or `client`, bad `conv` or channel name, too many msgids, over-long names, bad search query or date, empty upload, bad group DM members or display name, bad emoji form or name, bad or reserved user group handle, bad group members, bad sidebar sections, bad bookmark title or URL, unknown `has:` search modifier, bad profile field or status, unknown field in a profile or status body, bad avatar form |
| 401 | Missing or invalid token, wrong login |
| 202 | Call signal accepted |
| 403 | A call signal or signal poll from a session that does not hold the account's side of the call (`not your call leg`); channel tags for a non-member; writes in an [archived channel](#archived-channels) (`channel is archived`); editing a channel description without being a channel operator; deleting someone else's file or custom emoji; changing user groups without `group_admins`; removing someone else's bookmark without being a channel operator (in a DM, without being the adder); removing link previews from someone else's message |
| 404 | Unknown route; unknown or invisible thread, message, conversation, or file; unusable `before` cursor; push not configured; session tickets not configured; unknown push subscription; unknown or invisible group DM; unknown custom emoji; scheduled send not configured; unknown (or another account's) scheduled message or reminder; unknown user group; unknown bookmark; unknown account or no avatar for `GET /v1/profiles/{account}/avatar`; a link preview image the caller cannot see; calls not configured; a call the caller is not one of the two accounts of; calling an account that does not exist |
| 405 | Known route, wrong method (empty body) |
| 409 | Too many push subscriptions (10), drafts (500), mutes (1000), notify-level overrides (1000), or open reminders (200); custom emoji name taken; account name cannot carry an IRC ticket; 50 pending scheduled messages (also when retrying a failed one); scheduled message already sent, canceled, or being sent; user group handle is an account name, a config group, or over 200 groups; 50 bookmarks in one conversation; calls: `peer is on another call`, `you are already in a call`, `call is not ringing`, `answered on another device`, `call is not active` |
| 413 | Upload over `max_upload_bytes`; custom emoji over 256 KiB; scheduled text over 16 KiB or too many lines; draft text over 16 KiB; bookmark, channel meta, profile, status, or push subscription body over 8 KiB; avatar over 2 MiB. Any body over a route's own limit also gets a plain-text `413` (for example login over 4 KiB, reminders over 16 KiB, user groups over 64 KiB, the link preview setting over 1 KiB) |
| 415 | Custom emoji or avatar upload not multipart, or the image is not PNG/JPEG/GIF/WebP (avatars: PNG/JPEG/WebP) |
| 429 | Login rate limit; too many call signals (per side: 64 waiting, 100 per 10 s) |
| 500 | Database error (details only in the service log) |
| 503 | Session table full; too many calls in memory |
