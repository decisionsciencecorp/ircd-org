# The dsc-ircd contract

Toight depends on specific dsc-ircd behavior. This page lists what Toight relies on and where it is specified. The authoritative documents live in the dsc-ircd repository on the `org-chat` branch:

- [EVENT-LOG.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/EVENT-LOG.md): the event log format and the sidecar contract
- [protocol.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/protocol.md): client protocol, capabilities, org mode
- [configuration.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/configuration.md): daemon config keys
- [SIDECARS.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/SIDECARS.md): preparing the daemon for a sidecar

If this page and those documents disagree, those documents win for dsc-ircd behavior. Please report the mismatch.

## Contents

- [Daemon settings Toight needs](#daemon-settings-toight-needs)
- [Org mode](#org-mode)
- [The event log](#the-event-log)
- [Records the sidecar reads](#records-the-sidecar-reads)
- [Capabilities the web client uses](#capabilities-the-web-client-uses)
- [Message tags](#message-tags)
- [Session tickets](#session-tickets)
- [WebSocket](#websocket)
- [Compatibility](#compatibility)

## Daemon settings Toight needs

| Setting | Needed by | Why |
|---------|-----------|-----|
| A build from the `org-chat` branch | Everything | Earlier builds do not write the event log fields and org-mode records the sidecar reads. |
| `[event_log] enabled = true` | Sidecar | The log is the sidecar's only input. |
| `[org] enabled = true` | Sidecar, web client | SASL-only sign-in with nick bound to account, persistent channels, offline DMs, edits kept out of channel history, operator and archive records, rename, multiline. |
| `[[accounts]]` | Both | The only accounts. The sidecar reads the same list. |
| A `[[listen]]` with `websocket = true` and `tls = true` | Web client | Browsers speak IRC over WSS. |
| `[websocket] allowed_origins` | Web client | The exact page origin. An empty list denies every browser. |
| `[security] require_tls_for_auth = true` (or `production = true`) | Recommended | Refuses SASL on a plaintext connection. |
| `[history] enabled = true` (default) | Web client | Channel scrollback (`CHATHISTORY`). |
| `[org] session_secret_file` | Optional | Session tickets, reload-safe sign-in, scheduled send. |
| `[limits] max_clients_per_ip` | Gateway installs | Every browser behind the gateway connects from the gateway's address. |

The event log file is created `0600` and dsc-ircd refuses to start if it is group- or world-accessible. The sidecar must therefore run as the same Unix user as dsc-ircd (or as root).

## Org mode

With `[org] enabled = true` dsc-ircd becomes a closed chat for the configured accounts. What Toight relies on:

- **SASL is required**, and the nick must equal the account name (ASCII case-insensitive).
- **Several connections per account.** In org mode a second sign-in of the same account stays up beside the earlier ones. A scheduled-send delivery is one more connection of that account. Another account still cannot take the nick.
- **Persistent channels.** Membership is by account and survives disconnects and restarts. `QUIT` does not end membership; `PART` and `KICK` do.
- **Offline direct messages.** With the event log on, a `PRIVMSG` or `TAGMSG` to an offline account is accepted and logged with `target_account` set. The sidecar serves it later.
- **Edits stay out of channel history.** A `PRIVMSG` tagged `+dsc/edit` is relayed and logged but not stored in `CHATHISTORY`. Without org mode an edit replays as a separate message after a reload.
- **Channel operators** are tracked by account. `JOIN` records carry `dsc/op`; `MODE +o` / `-o` write `OP` / `DEOP` records.
- **Offline kick.** An operator can kick a member account that is not connected; the log gets an ordinary `KICK` record.
- **Archived channels** (`MODE +A`): read-only on IRC, logged as `ARCHIVE` / `UNARCHIVE`.
- **Channel rename** (`RENAME`, capability `draft/channel-rename`): logged as a `RENAME` record.
- **Multiline messages** (`draft/multiline=max-bytes=16384,max-lines=200`): one logical message, logged as one record whose `text` joins the lines with `\n`.

## The event log

NDJSON, one record per line, append-only, in the order dsc-ircd accepted the events. The sidecar's reader (`sidecar/src/ingest.rs`) follows the contract in EVENT-LOG.md section 11:

| Rule | How the sidecar implements it |
|------|--------------------------------|
| Open read-only, never write | `File::open`, read only. |
| File order is authoritative, not `ts` | Rows get a `seq` in file order; pages sort by `seq`. |
| Skip lines that do not parse | Malformed lines are skipped (debug log). |
| Refuse unknown versions | Records with `v` other than `1` are skipped (warning). |
| Ignore unknown fields and commands | Unknown fields are ignored; unknown commands are dropped. |
| De-duplicate by `msgid` | A `seen` table records every applied `msgid`. |
| Survive a torn last line | A line without a trailing `\n` waits for the next poll. A single line longer than 4 MiB is stepped over. |
| Survive replacement or truncation | The byte offset and the file's inode are saved in the same transaction as the rows. A smaller file or a new inode restarts from offset 0, and `msgid` de-duplication makes the replay harmless. |
| Wait for the file | The sidecar may start before the log exists. |

dsc-ircd has no log rotation, size cap, or reload. Stop the daemon before moving or truncating the log. See [operations.md](operations.md#event-log-growth).

## Records the sidecar reads

| `command` | Sidecar effect |
|-----------|----------------|
| `PRIVMSG`, `NOTICE` to a channel | A message in that channel. |
| `PRIVMSG`, `NOTICE` to a nick | A DM between `account` and `target_account`, only when both are set. Otherwise not stored. |
| `PRIVMSG` with `+dsc/edit=<msgid>` | Replaces the target's text if the same account wrote it in the same conversation. Not a new message. |
| `TAGMSG` with `+draft/react` / `+react` and a reply tag | A reaction on the parent (at most 32 bytes, at most 20 distinct values per message). |
| `TAGMSG` with `+draft/unreact` / `+unreact` and a reply tag | Removes that account's reaction (all of them when the value is empty). |
| `TAGMSG` with `+dsc/delete=<msgid>` | Deletes the target if the same account wrote it in the same conversation. |
| `TAGMSG` with only `+typing` or other tags | Dropped. Typing is never stored. |
| `JOIN` | Grants membership. The first join marks existing history read. The server-set `dsc/op` tag (`"1"` / `"0"`) sets operator status. |
| `PART`, `KICK` | Revokes membership and operator status. |
| `OP`, `DEOP` | Sets operator status of a current member. Ignored for non-members. |
| `ARCHIVE`, `UNARCHIVE` | Sets the channel's archived flag. |
| `RENAME` | Moves every channel-keyed row to the new name in one transaction and keeps the old name as an alias. Later records that still use the old name are mapped to the new one. |

Only the exact server-set key `dsc/op` is trusted for operator status. Clients can set `+` tags, so `+dsc/op` is ignored.

## Capabilities the web client uses

The web client requests only what the server advertises, from this list (`web/public/js/core/caps.js`):

| Capability | Used for |
|------------|----------|
| `sasl` | Sign-in (PLAIN only) |
| `message-tags` | Threads, reactions, edits, deletes, forwards, file links, typing |
| `server-time` | Message times |
| `account-tag` | Author accounts |
| `batch` | `CHATHISTORY` replies and multiline batches |
| `away-notify` | Away state of other people |
| `draft/chathistory` | Channel scrollback |
| `echo-message` | Learning the `msgid` of a sent message (needed for replies, reactions, edits) |
| `draft/multiline` | Long and multi-paragraph messages as one message (org mode) |
| `draft/channel-rename` | `RENAME` instead of a PART/JOIN pair (org mode) |

## Message tags

Client tags Toight sends and reads. dsc-ircd relays and logs them; the sidecar enforces their meaning.

| Tag | On | Meaning |
|-----|----|---------|
| `+draft/reply=<msgid>` (also reads `+reply`) | `PRIVMSG`, `TAGMSG` | Thread reply, or the parent of a reaction. A reply to a reply joins the root's thread. |
| `+draft/react=<value>` (also reads `+react`) | `TAGMSG` | Add a reaction. |
| `+draft/unreact=<value>` (also reads `+unreact`) | `TAGMSG` | Remove a reaction. |
| `+dsc/edit=<msgid>` | `PRIVMSG` | Edit your own message. |
| `+dsc/delete=<msgid>` | `TAGMSG` | Delete your own message. |
| `+dsc/file=<id>` | `PRIVMSG` | Link the message to an upload the sender made to the same conversation. |
| `+dsc/quote=<msgid>` | `PRIVMSG` | Forward: quote another message by id. The quoted text never travels on the wire. |
| `+dsc/broadcast` | `PRIVMSG` | A thread reply also shown in the conversation ("Also send to #channel"). |
| `+typing=active\|paused\|done` | `TAGMSG` | Typing indicator. Never stored. |

## Session tickets

dsc-ircd checks tickets; the sidecar mints them. Both read the same secret file. The format and rules are in [protocol.md, "Session tickets"](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/protocol.md#session-tickets). Toight's side is in [auth.md](auth.md#session-tickets).

## WebSocket

- The browser offers the `irc` subprotocol. dsc-ircd's `require_irc_subprotocol` defaults to `true`.
- dsc-ircd checks `Origin` against `allowed_origins` before the upgrade. The gateway forwards `Origin` and `Sec-WebSocket-Protocol` unchanged, so this check still applies behind it.
- The scheduled-send worker connects without an `Origin` header, which `allow_missing_origin = true` (the default) allows.

## Compatibility

- The sidecar ignores fields it does not know and skips records with an unknown `v`, so additive daemon changes do not break it.
- A dsc-ircd without org mode can still serve the web client as a plain IRC chat (with SASL accounts), but the sidecar's per-account authorization depends on SASL accounts in the log, and features such as offline DMs, operators, archive, and rename need org mode.
- The web client checks every capability before using it and hides what the server does not offer.
