# Design: retention policies an operator can set

Status: **design only, not implemented.** Tracks [issue #4](https://github.com/decisionsciencecorp/ircd-org/issues/4). Nothing here changes behavior until a later card implements it.

Related: [delete-history-design.md](delete-history-design.md) ([issue #8](https://github.com/decisionsciencecorp/ircd-org/issues/8)) covers a user deleting one message. That is a different feature. This note covers messages and uploads leaving the server **because they are old**. The two must not be confused. See [Retention is not a delete](#retention-is-not-a-delete).

## In plain English

Today Toight keeps everything until the operator removes it by hand. The only automatic limits are size caps in dsc-ircd's channel history (`[history] max_per_channel`, default 1000 rows per channel, and the optional `max_total_rows`). They count rows. They do not count days.

This note proposes the following:

- **An operator can set "keep messages for N days".** After N days a message stops being served to anyone, by dsc-ircd (`CHATHISTORY`, JOIN replay) and by the sidecar (scrollback, direct messages, search, links, threads). This is the **recommended first slice**.
- **An operator can later set "keep uploads for N days".** Small, but a second slice.
- **The event log stays append-only.** dsc-ircd never rewrites it while running. An operator who wants old lines off the live disk archives the log offline, using the stop-move-start procedure that already exists. A later, optional offline tool can compact it. Neither is part of the first slice.
- **"Expired" means "no longer served", not "erased".** Until the event log is also archived or compacted, and until every older backup has aged out, the words are still on the server's disks. The docs must say so.

## What exists today

| Store | Written by | Served by | Limits today | Code |
|-------|-----------|-----------|--------------|------|
| dsc-ircd channel history, `history.sqlite3` table `channel_history` | dsc-ircd, channel `PRIVMSG` only | `CHATHISTORY`, JOIN auto-replay (`auto_replay_on_join`, default 50). The web client's channel scroll-up uses `CHATHISTORY`. | `max_per_channel` (default 1000) and `max_total_rows` (0 = off). Prune runs on `append` only when a cap is exceeded, oldest `id` first. No age limit. | `crates/ircd/src/history.rs` (`append`), `config.rs` (`HistorySection`) |
| Event log, `events.ndjson` | dsc-ircd, every message, membership, operator, archive, and rename record | Sidecar ingest only | None. "No rotation, no size cap, no retention" (EVENT-LOG.md § 8). Never rewritten by the running daemon. | `crates/ircd/src/event_log.rs`, `docs/EVENT-LOG.md` |
| Sidecar database, `history.sqlite3` | Sidecar ingest and API | Toight API: DMs, search, permalinks and context, threads, quotes, Activity, pins, saves, reminders | None. "Nothing is pruned" (operations.md, "Check disk use"). | `sidecar/src/store.rs`, `ingest.rs`, `search.rs`, `edits.rs` |
| Uploads, `files_dir` plus table `files` | Sidecar `POST /v1/files` | `GET /v1/files/{id}`, Files list per conversation | None. A file stays until its uploader deletes it (`files::remove`). | `sidecar/src/files.rs` |
| Link preview cache, `link_previews`, `preview_images` | Sidecar preview worker | Attached to messages | Bounded by row count and bytes. Holds the URLs people posted. | `sidecar/src/previews.rs` (`enforce_bounds`) |
| Backups | Operator | Operator | Whatever the operator's rotation keeps | operations.md § Backup |

Two facts drive the design:

1. **The sidecar rebuilds from the event log.** With an empty database it replays the whole log (operations.md § Restore). If the sidecar forgets an old message but the log still holds it, a rebuild brings it back. Retention in the sidecar must therefore also apply at **ingest**, not only in a periodic sweep.
2. **The event log holds state as well as content.** `JOIN`, `PART`, `KICK`, `OP`, `DEOP`, `ARCHIVE`, `UNARCHIVE`, and `RENAME` records are how the sidecar knows who may read a channel (EVENT-LOG.md rule 11 and 12). A join from two years ago can still decide today's membership. Nothing in this design expires a state record.

## 1. What an operator should be able to set

| Policy | Where | Proposed setting | First slice? |
|--------|-------|------------------|--------------|
| Keep **messages** for N days (channels and DMs) | dsc-ircd and sidecar, both | dsc-ircd `[history] max_age_days`, sidecar `[retention] messages_days`. `0` means keep forever (today's behavior, and the default). | **Yes** |
| Keep **uploads** for N days | Sidecar | `[retention] files_days`. `0` = keep until the uploader deletes. When unset and `messages_days` is set, default to `messages_days`, so files do not outlive the messages that carried them. | No, slice 2 |
| **Keep or archive the event log** | Operator procedure, not a daemon setting | Keep (default), archive offline by rotation (exists today), or, later, compact offline with a dsc-ircd subcommand. | No. The first slice documents that the log still holds expired messages. |

Notes on the settings:

- **Units are whole days**, measured from the time dsc-ircd accepted the message (`ts` in the log, `ts_ms` in channel history). An edit does not restart the clock. A reply does not restart its thread root's clock.
- **Two settings, one policy.** The two processes read different config files. The operator must set the same number in both. Because the sidecar already reads dsc-ircd's config as `accounts_file`, the sidecar should log a warning at startup when `[history] max_age_days` there differs from its own `messages_days`. It should not copy the value silently: each process owns its own keys, and ground rule 5 in AGENTS.md (unknown keys are ignored) makes silent coupling risky.
- **The caps still apply.** `max_per_channel` and `max_total_rows` keep working alongside `max_age_days`. Whichever removes a row first wins, so dsc-ircd keeps channel history for **at most** N days. An operator who wants a full N days of `CHATHISTORY` scrollback must raise `max_per_channel` too. The sidecar has no row cap, so it keeps exactly N days.
- **No exemptions in the first slice.** Pinned, saved, and reminded messages expire like any other. Per-channel windows, legal hold, and exempting archived channels are open questions (below).
- **Granularity of expiry.** A sweep runs at startup, before either process serves anything, and then hourly. A message is therefore served for at most N days plus about an hour. Docs should say "about N days", not "exactly".

## 2. What a user sees after a message ages out

An expired message **disappears**. It is not replaced with a placeholder. Retention would otherwise fill every old conversation with "message expired" rows. This is deliberately different from a user delete, which keeps a placeholder so a reader can see that something was removed from the middle of a conversation.

### Web client

- **Channel scrollback** (via `CHATHISTORY`) and **DM scrollback** (via the sidecar) end at the oldest message still inside the window. The client reaches the start of history as it does today for a new channel.
- **A tab that was already open** keeps showing the messages it loaded until it reloads. The server does not push removals for expiry. Expiry is not urgent the way a delete is, and the client holds messages only in memory: the service worker caches the app shell only, and `localStorage` holds remembered channel names, not messages.
- **Search** does not find expired messages.
- **A permalink or "jump to message"** gets `404` from `/v1/messages/{msgid}/context`. The client already shows "That message is no longer available."
- **A quote (forward) of an expired message** shows the existing "unavailable" card (`quotes::resolve`).
- **A reminder linked to an expired message** shows "A message that is no longer available" (`message_gone`). The reminder's own text is the owner's note and stays.
- **Pins, saves, Activity items, and reactions** for the message are removed with it.
- **Threads.** Each message expires on its own date. If a thread root expires while some of its replies are still inside the window, the first slice treats the thread like a missing message (`404` from the thread route). The surviving replies are still found by search, by permalinks to them, and in Activity, and they expire on their own dates. Slice 2 shows "The start of this thread is no longer available" above the remaining replies.
- **File links.** In the first slice, a message that expires loses its file link. The file stays in the conversation's Files list until its uploader deletes it, or until slice 2 expires it. With slice 2, an expired file's link shows the same "no longer available" state as a deleted file.
- **Slice 2: say it up front.** Add `GET /v1/retention` returning `{"messages_days": N, "files_days": M}` so the client can show "Messages older than N days are removed" at the start of a conversation's history and in Settings. Take this from the sidecar, not from `config.json`, which is static and could disagree with the server.

The wording must never be "deleted". Suggested user-facing text: "This workspace keeps messages for N days. Older messages are removed from the server."

### Ordinary IRC client using `CHATHISTORY` or JOIN replay

- **JOIN replay** sends only rows still in channel history. A channel quiet for longer than N days replays nothing.
- **`CHATHISTORY LATEST`, `BEFORE`, `AFTER`, `BETWEEN`** return only surviving rows. A selector that names an expired msgid still works as a bound, because `dsc<id>` row ids only grow: `BEFORE msgid=dsc<expired>` returns nothing older, which is correct.
- **`CHATHISTORY AROUND`** an expired msgid returns the surviving neighbors without the pivot.
- **`CHATHISTORY TARGETS`** stops listing a channel with no surviving rows.
- No placeholder line is sent. A row that no longer exists is simply not in the batch.
- **What the client already has stays.** IRC clients commonly keep their own logs. The server cannot reach them.
- Direct messages were never available through `CHATHISTORY`, before or after this change.

## 3. What stays on disk after expiry, and what "expired" honestly means

After the first slice, with the event log kept (the default), someone with access to the server account or to backups can still read an expired message in:

- **The event log.** Every expired message is still there until the operator archives the log offline and removes the archive, or (later) compacts it.
- **Freed SQLite pages.** Neither dsc-ircd nor the sidecar sets `PRAGMA secure_delete`. A `DELETE` leaves the old bytes in free pages of the database file and in the `-wal` file until they are reused. The sidecar's FTS5 index keeps removed terms in its segments until they are merged. The file does not shrink without `VACUUM`.
- **Uploaded files** attached to expired messages, until slice 2 or the uploader deletes them.
- **Archived event-log copies** moved aside during earlier rotations.
- **Every backup** taken before the message expired.
- **Clients' own copies:** open browser tabs, IRC client logs, Android WebView memory, files people downloaded, push payloads sent with `push_preview = true`, screenshots.

Use this wording in operator and user docs:

> Messages older than the retention period are removed from everything the server hands out: scrollback, search, links, and IRC history. Until the operator also archives or compacts the event log, and until older backups age out, the server's disks still hold them. Anyone who already received a message may have kept a copy. Retention is not secure erasure.

**If backups exist**, a message is not gone from the operator's systems until every backup that holds it has aged out under the backup rotation. An operator who promises "90 days" to their users needs a backup rotation of 90 days or less, encrypted, and an event-log archive policy to match. This design does not reach into backups.

**A restore brings expired data back to disk.** It does not bring it back to users: both sweeps run at startup, before anything is served, so a restored database is trimmed again before the first request. Rebuilding the sidecar from a log that still holds the messages is covered by the ingest rule in section 5.

**Raising the window does not bring messages back** in dsc-ircd, where rows are deleted. In the sidecar, the same is true unless the sidecar is rebuilt from an event log that still holds the older lines, in which case those inside the new window return. Lowering the window takes effect at the next sweep.

## 4. Recommended design

### Principles

1. **Expiry is a deletion by the store that serves the data, on that store's own clock.** dsc-ircd expires its channel history. The sidecar expires its database. Neither tells the other: both apply the same rule to the same timestamp, so they agree without a protocol.
2. **The live event log is never rewritten by a running process.** No new record kind, no signal, no in-place truncation. The event-log format does not change.
3. **State never expires; content does.** Membership, operator, archive, and rename records are kept by every store and every tool in this design.
4. **Ingest applies the cutoff too**, so a rebuild or a restore cannot resurrect what a sweep already removed.
5. **One cascade for "this message is gone".** The sidecar removes the same derived copies for an expired message as for a deleted one (search entry, reactions, pins, saves, Activity, previews, quote rows). Factor that into one function that both `edits::delete` and retention call, so a future feature that copies message text hooks one place (delete design, section 5 rule 4).

### dsc-ircd: `[history] max_age_days`

- New key `max_age_days` (integer, default `0` = off) in `HistorySection`.
- New `HistoryStore::expire_before(cutoff_ms) -> Result<usize>` with an `_async` wrapper on the blocking pool. It deletes in bounded batches (`DELETE FROM channel_history WHERE id IN (SELECT id FROM channel_history WHERE ts_ms < ?1 LIMIT 5000)`), taking and releasing the `inner` lock per batch so appends are not blocked for long.
- New index `idx_hist_ts ON channel_history(ts_ms)`. The existing `(channel, ts_ms)` index does not serve a cross-channel age query.
- After a sweep, reset `chan_counts` and `approx_total` as the global prune already does. These counts are already approximate after a restart, because they start at zero.
- Run once at startup before listeners bind, then hourly from a Tokio interval task. A failure logs a rate-limited warning and never blocks delivery, as with `append_async`.
- Query paths need no change. Between sweeps a row slightly past the cutoff may still be served for up to an hour.
- Works with org mode off too. Expiry needs no authorship test, unlike the daemon-side delete.

### Sidecar: `[retention] messages_days`

Config, as a table placed after the plain keys (AGENTS.md ground rule 6):

```toml
[retention]
messages_days = 90   # 0 or absent = keep forever
```

**Sweep.** A worker like the reminder worker runs at startup, before the API serves, and then hourly. It selects messages with `ts` older than the cutoff in batches of a few hundred (add an index on `messages (ts)`), and in one transaction per batch:

1. Runs the shared "message gone" cascade: unindex from `messages_fts`, delete reactions, unpin, remove saves, remove Activity and thread mentions, forget previews and preview jobs, and remove the expired message's own quote link.
2. If the message is a thread root with replies still inside the window, records `(msgid, conv)` in a new table `expired_roots` (see the next section). No text, no author, no timestamp.
3. Deletes the `messages` row. The row goes away completely; it is not a tombstone. It is not marked `deleted`, because it was not deleted.
4. Drops `thread_follows` and `thread_reads` rows for a root once neither the root nor any reply remains.
5. After the batches, drops `link_previews` rows that no message references any more, and the images only they used. Those rows hold URLs people posted.

`seen` keeps its msgids. They carry no content, and they stop an older log from being ingested twice.

**Ingest cutoff.** In `apply_message`, before storing a `PRIVMSG` or `NOTICE` that is not an edit, compare its `ts` (parsed as milliseconds) with the cutoff. If it is older:

- mark the msgid seen;
- record it in `expired_roots` with its conversation, in case a later reply in the log names it;
- store nothing else: no row, no search entry, no Activity, push, preview, or unread advance.

Edits, deletes, and reactions that target an expired message are already dropped, because their parent is not found (`editable`, reaction parent check). Membership, operator, archive, and rename records are always applied, whatever their age.

**Threads after expiry: `expired_roots`.** A reply's `reply_to` is set only when its parent is found in the same conversation (`apply_message`). Without help, a rebuild would turn a surviving reply to an expired root into a top-level message, while the live sidecar keeps it as a reply. `expired_roots (msgid TEXT PRIMARY KEY, conv TEXT NOT NULL)` closes that gap: the parent lookup used for threading only (not `editable`, quotes, or any read path) falls back to it. Every content query reads `messages` only, so nothing in `expired_roots` can reach a user. Rows are removed when their last reply expires. Rows that ingest added and that turn out to have no replies are removed by the sweep, but only once ingest has caught up with the log (stored offset equals file size), so a reply later in the log is not missed. A reply that arrives after its root's row was removed becomes a top-level message; that case is rare and harmless.

### Uploads: `[retention] files_days` (slice 2)

- The sweep removes files whose `files.ts` is older than the cutoff, with the existing `files::remove` (row, message links, bytes). This also covers files uploaded and never sent.
- When `messages_days` is set and `files_days` is not, use `messages_days`.
- A file is not kept alive by a newer message that links to it. The file's own date decides.
- The web client shows an expired file link as "no longer available", the same as a deleted file.

### Event log: keep, archive, or compact

**Keep (default).** Nothing changes. The log grows. Expired messages stay in it. Docs say so.

**Archive (works today, operator-run).** This is the "Event log growth" procedure in operations.md, run on a schedule the operator chooses:

1. **When:** in a maintenance window, for example monthly. It needs both services stopped briefly.
2. **Who:** the server operator (root or the `dsc-ircd` user), from a script or a systemd timer they own. dsc-ircd and the sidecar never do it themselves.
3. **How:** stop dsc-ircd; confirm the sidecar has read the whole file (`ingest_state` offset equals file size); move the file to an archive directory (`0700`, encrypted at rest if it leaves the host); start dsc-ircd. Delete archive files once everything in them is older than the retention window, that is, once the newest record in the file is more than N days old.
4. **How the sidecar learns:** it sees a new inode and reads the new file from offset 0 (EVENT-LOG.md rule 2). It needs nothing more, because it already ingested every line of the old file and its own sweep handles expiry. It does not need to know the old lines are gone.

The catch is a **rebuild**. A sidecar rebuilt from the current file alone loses the membership, operator, archive, and rename state recorded only in archived files. That is already true of today's rotation. The procedure for a rebuild: concatenate the archives that still exist and the current log, in order, into a temporary `0600` file; point `event_log` at it and start the sidecar on an empty database; once it has caught up, stop it, point `event_log` back at the live log, and start it. It sees a new inode, rereads the live log, and skips everything already seen. operations.md should document this. It works with today's code.

**Compact (later, optional, offline).** For operators who must not keep expired content in the live log but need the state records for rebuilds, add `ircd event-log compact --expire-before <RFC3339>` to dsc-ircd:

1. **When and who:** the operator, offline, on the same schedule as archiving. Never the running daemon, and never triggered by a user.
2. **How:** stop the sidecar and dsc-ircd and take an encrypted backup. The tool writes a **new** `0600` file in the same directory. It copies every state record byte for byte. It drops every content record (`PRIVMSG`, `NOTICE`, `TAGMSG`) whose `ts` is before the cutoff. It also drops later edits, deletes, and reactions that name a dropped msgid. For a dropped thread root that still has a reply after the cutoff, it writes a stub instead: the same `msgid`, `ts`, `command`, `target`, `account`, and `target_account`, with `text` set to `""`, `tags` to `{}`, and a new additive field `"expired": true`. It then atomically replaces the old file, removes the old file, and the operator starts dsc-ircd and then the sidecar.
3. **How the sidecar learns:** new inode, reread from 0, every surviving record skipped by `seen`. A sidecar rebuilt from the compacted file applies the ingest cutoff and gets the same result as a live one. A stub with `"expired": true` is stored only in `expired_roots`; a sidecar with retention on would skip it by its old `ts` anyway. A sidecar from before retention does not know the field and stores it as an empty message from the stub's author. That shows an empty line and is otherwise harmless. Operators should upgrade the sidecar before compacting.
4. **Contract change:** EVENT-LOG.md § 8 gains this offline tool, and § 11 gains the meaning of `"expired": true`. The writer and the "running daemon never rewrites" rule do not change.

Compaction pairs with the redaction compaction in the delete design. One offline tool with two passes is the likely shape. Both keep state records and the delete records themselves.

### Retention is not a delete

| | User delete ([delete-history-design.md](delete-history-design.md)) | Retention |
|---|---|---|
| Triggered by | The author, for one message | The operator's policy, by age, for everything |
| Sidecar row | Kept, `deleted = 1`, text blanked | Removed |
| Web client | "This message was deleted." in place | Nothing. The conversation starts later. |
| dsc-ircd history | Kept as `[message deleted]` (proposed) | Row removed |
| Event log | Delete appended later. Original stays unless redacted offline. | Untouched. Lines stay unless archived or compacted offline. |
| Reversible | No | Only by rebuilding from a log that still holds the lines |

Code must keep them separate. An expired message is never marked `deleted`. A delete record that names an expired message is a no-op. Neither feature should reuse the other's user-facing wording.

## 5. How sidecar features treat an expired message or upload

| Feature | Behavior |
|---------|----------|
| **Ingest** | Content records older than the cutoff are marked seen, recorded in `expired_roots`, and otherwise skipped. State records are always applied. Edits, deletes, and reactions to an expired message are dropped (parent not found). No push or preview for an expired record. Pushes are already suppressed for records more than 10 minutes old. |
| **Search** | The FTS row is removed in the sweep. Results never include expired messages. Date filters older than the window simply return nothing. |
| **Permalinks and context** | `404` from `/v1/messages/{msgid}/context`. The client says "That message is no longer available." Context around a surviving message near the edge shows only survivors. |
| **Threads** | Each message expires on its own date. A thread whose root expired returns `404` in the first slice. The surviving replies remain reachable through search, permalinks, and Activity. Slice 2 returns the surviving replies with `root_expired: true`. Followers and read markers go when the last message of the thread goes. |
| **Quotes** | The quoting message keeps its own text. The quoted card shows "unavailable". An expired quoting message takes its quote link with it. |
| **Files** | Slice 1: the expired message's `file_id` goes with its row, and the file remains in the Files list. Slice 2: the file expires on its own date through `files::remove`, and links to it show "no longer available". |
| **Pins, saves, Activity, reactions, previews** | Removed with the message. Unreferenced link-preview cache rows and their images are removed after each sweep. |
| **Reminders** | The reminder keeps its own text and shows the linked message as gone (`message_gone`). |
| **Unread markers** | Markers are by `seq` and need no change. A conversation whose messages all expired shows as read. |
| **Scheduled messages, drafts** | Not affected. They are not stored messages yet. |
| **Direct messages** | Same rules as channels. The sidecar is the only store, so the sidecar sweep is the whole policy for DMs. |

## 6. Smallest first slice

**Goal:** an operator sets one number of days, and after that many days a stored message is no longer served by dsc-ircd or the sidecar, and a sidecar rebuild or restore does not bring it back.

Both halves are needed. dsc-ircd alone would leave DMs and search untouched. The sidecar alone would leave channel scrollback served through `CHATHISTORY` for as long as `max_per_channel` allows, which on a quiet channel can be years. Each half is small and they share no code, so they can be reviewed separately, but they should be released and documented together.

**dsc-ircd (`org-chat`):**

1. `[history] max_age_days` (default `0`) in `HistorySection`.
2. `HistoryStore::expire_before` and `_async`, batched, with the `ts_ms` index.
3. Startup sweep before listeners bind, then an hourly task. Counts reset as in the global prune.
4. Tests: rows older than the cutoff are gone from `LATEST`, `BEFORE`, `AROUND`, `TARGETS`, and JOIN replay; newer rows and their msgids are unchanged; `0` changes nothing; the caps still apply alongside it; a renamed channel's rows expire by their own `ts_ms`.
5. Docs: `docs/configuration.md` (`[history]`), `EVENT-LOG.md` § 10 table ("Retention" row).

**Sidecar (this repository):**

1. `[retention] messages_days` in `config.rs`, with a startup warning when it differs from `[history] max_age_days` in `accounts_file`.
2. New `retention.rs`: the sweep and the `expired_roots` table, plus the `messages (ts)` index. Move the derived-data cleanup out of `edits::delete` into one shared function used by both.
3. The ingest cutoff in `apply_message`, and the threading-only `expired_roots` fallback for the parent lookup.
4. Tests: the sweep removes the message and every derived row and leaves state alone; a rebuild from a log holding old messages stores none of them; a surviving reply to an expired root stays a reply both live and after a rebuild; a delete, edit, or reaction naming an expired message is a no-op; the sweep runs before the API serves; `0` changes nothing.
5. Docs: `docs/dev/configuration.md`, `operations.md` ("Check disk use", Backup, Restore, and a "Retention" section with the archive and rebuild procedure from section 4), `limitations.md` ("Nothing is pruned from the sidecar" becomes accurate wording), `security.md`, the user guide (what members see), and `AGENTS.md` in **both** repositories: the "cannot do" list currently says retention policies are unavailable, and the needs table should gain "Keep messages for N days".

**Explicitly not in slice 1:** uploads (`files_days`), the `GET /v1/retention` endpoint and the client banner, the "start of this thread is no longer available" view, event-log compaction, per-channel windows or exemptions, `secure_delete`, and `VACUUM`.

**Suggested slice 2:** `files_days`; `GET /v1/retention` and the client notice; `root_expired` in the thread route and the web client; `PRAGMA secure_delete = ON` and an FTS5 `optimize` after large sweeps (shared with the delete design's slice 2); the archive and rebuild procedure as a script in `docs/`.

**Slice 3, if asked for:** `ircd event-log compact` in dsc-ircd, shared with the delete design's redaction compaction.

## 7. What this design does not solve

- **End-to-end encryption.** The server, and therefore the operator, can read every message while it is kept. Retention shortens that period. It does not remove the access.
- **Secure erasure of freed SQLite pages.** A `DELETE` frees pages; it does not overwrite them. Old bytes stay in the database and `-wal` files until reused, and in FTS5 segments until merged. Slice 2 turns on `secure_delete`, but even that does not reach copies already in backups or on reallocated disk blocks.
- **Copies already downloaded by clients.** Open tabs, IRC client logs, mobile apps, downloaded files, push payloads sent with `push_preview = true`, screenshots, and text pasted elsewhere.
- **A user deleting one message.** That is [delete-history-design.md](delete-history-design.md). Retention neither replaces it nor is a way to implement it.
- **Backups and archived log files.** The operator's backup and archive rotation decides how long those copies live. This design gives advice, not enforcement.
- **The event log's own growth.** Slice 1 stops serving expired messages. It does not shrink the event log. Disk use falls only in the sidecar and dsc-ircd databases, and only after `VACUUM`. The log shrinks only through archiving or compaction.
- **Metadata.** The `seen` table keeps msgids. `expired_roots` briefly keeps a msgid and a conversation, and for a direct message the conversation names the two accounts. Membership records are kept for good, by design.

## Open questions

1. Should pinned messages, or messages in archived (`+A`) channels, be exempt? The recommendation is no for slice 1: exemptions make the promise harder to state.
2. Per-channel or per-DM windows, and legal hold that suspends expiry. These need an admin surface that does not exist. Accounts are config entries.
3. Should dsc-ircd and the sidecar read one shared setting instead of two? Two keys plus a mismatch warning is proposed because each process owns its own config today.
4. Should a reminder's own text expire with the window? The proposal keeps it, because it is the owner's note, not a message.
5. Should the client remove expired messages from an open tab without a reload? Not proposed: expiry is not urgent, and the change feed has no hint for it.

## Code read for this note

- dsc-ircd (`org-chat`): `crates/ircd/src/history.rs` (`append` caps, `chan_counts`, `approx_total`, query paths, indexes), `crates/ircd/src/config.rs` (`HistorySection`, `auto_replay_on_join`), `docs/EVENT-LOG.md` (§ 2, 4, 8, 10, 11, 12).
- Sidecar: `sidecar/src/store.rs` (schema, `seen`, `thread`), `sidecar/src/ingest.rs` (`apply_message`, offset and inode handling), `sidecar/src/edits.rs` (`editable`, `delete` cascade), `sidecar/src/search.rs`, `sidecar/src/files.rs` (`remove`, `attach`, `delete_file`), `sidecar/src/quotes.rs` (`resolve`), `sidecar/src/reminders.rs` (`message_gone`), `sidecar/src/previews.rs` (cache tables, `enforce_bounds`, `forget_message`), `sidecar/src/threads.rs`.
- Web client: `web/public/js/core/features.js` (`loadOlder`, permalink `404` text), `web/public/sw.js` (shell-only cache), `web/public/js/core/storage.js`.
- Docs: `docs/dev/operations.md` (Backup, Restore, Event log growth, Check disk use), `docs/dev/limitations.md`, and `delete-history-design.md` (sibling design, issue #8).
