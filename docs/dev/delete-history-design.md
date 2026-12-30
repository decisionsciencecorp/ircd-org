# Design: how a deleted message leaves server history

Status: **design only, not implemented.** Tracks [issue #8](https://github.com/decisionsciencecorp/ircd-org/issues/8). Nothing here changes behavior until a later card implements it.

## In plain English

When someone deletes a message in Toight today, the sidecar's copy is blanked and the web client shows "This message was deleted." The words themselves remain in two other places on the server:

1. **dsc-ircd's channel history.** It is a SQLite database that ordinary IRC clients read with `CHATHISTORY` and when they join a channel. The web client reads it too when you scroll up in a channel.
2. **The event log.** It is an append-only file that dsc-ircd writes and the sidecar reads. By design, dsc-ircd never changes a line once it has written it.

This note proposes the following:

- **Stop serving deleted text from dsc-ircd's channel history.** That history is served to clients, so a deleted message should become a placeholder there, just as it already does in the sidecar. This is the recommended first slice.
- **Leave the event log append-only.** The delete is already in the log as a later line. Everything that reads the log applies that line, so the old line is never shown again. Removing the old words from the file itself is a rare, offline operator task. It is not something a user's delete triggers.
- **Be honest about what "deleted" means.** It means other people can no longer see the message in Toight or through the server. It does not mean the bytes are gone from every disk, backup, or device that already received them.

## Where a channel message lives today

| Copy | Written by | Read by | After a delete today |
|------|-----------|---------|----------------------|
| Live delivery to connected clients | dsc-ircd | Every member online at the time | Already delivered. The web client applies the live `+dsc/delete`. Most IRC clients ignore it. |
| dsc-ircd channel history (`history.sqlite3`, table `channel_history`) | dsc-ircd, channel `PRIVMSG` only | `CHATHISTORY`, JOIN auto-replay | **Unchanged. Original text is served.** |
| Event log (`events.ndjson`) | dsc-ircd, every message | Sidecar ingest only | Original line stays. The delete is appended as a `TAGMSG` with `+dsc/delete`. |
| Sidecar database (`messages`, search index, previews, and so on) | Sidecar ingest | Toight API | Text cleared, `deleted = 1`. Search entry, reactions, pins, saves, Activity, file link, quote, and previews removed (`sidecar/src/edits.rs`). |
| Uploaded file attached to the message | Sidecar | `/v1/files/{id}` | The link from the message is removed. **The file itself stays** until its uploader deletes it. |
| Push notification payload | Sidecar | Browser vendor push service | Not sent if the delete is ingested before delivery. With `push_preview = true`, a payload already sent contained the text. |
| Backups of any of the above | Operator | Operator | Unchanged. |

Direct messages, notices, and `TAGMSG` never enter dsc-ircd history. A deleted DM's text therefore remains only in the event log, the sidecar's free pages (see below), and backups.

## 1. What a user should see after a delete

### Web client

The target behavior is the same as today, with one gap closed:

- The message keeps its place in the timeline and shows "This message was deleted." There is no text, file, reactions, previews, or quote.
- Search does not find it. A permalink or context view opens on the placeholder. Quotes of it show as deleted. Thread replies to it stay visible.
- **Gap closed by the first slice:** when the web client scrolls up in a channel, it fetches lines with `CHATHISTORY` and only then hides deleted ones using `GET /v1/channels/{channel}/tags`. Today the original text therefore reaches the browser, where it is visible in developer tools and on screen if the sidecar is slow or down. After the first slice, dsc-ircd sends only a placeholder, so the original text never reaches a browser that loads history after the delete.

### Ordinary IRC client using `CHATHISTORY` or JOIN replay

- **Members who were online** already received the original line live. An IRC client that does not understand `+dsc/delete` keeps showing the text in its own scrollback. The server cannot recall it.
- **After the first slice**, any later `CHATHISTORY` request or JOIN replay returns the row with the **same `msgid`, `time`, and sender**, and the text replaced by a fixed placeholder, `[message deleted]`. The row is kept rather than dropped so that paging by `msgid`, reply references, and the count against `max_per_channel` stay stable, and so readers can see that something was removed.
- Direct messages are not available through `CHATHISTORY` before or after this change.

## 2. What an operator can still read, and what "deleted" honestly means

Someone with access to the server account or to backups can still read the following:

- **The original line in the event log.** This remains true under this design unless the operator runs the offline compaction described below.
- **Freed SQLite pages.** Neither dsc-ircd nor the sidecar sets `PRAGMA secure_delete`, and the sidecar's full-text index (FTS5) keeps removed terms in its segments until they are merged. An `UPDATE ... SET text = ''` can therefore leave the old bytes in the database file and in the `-wal` file until those pages are reused or overwritten. Slice 2 below addresses this.
- **The uploaded file** attached to a deleted message.
- **Every backup** taken before the delete, and any copy of the event log moved aside during a manual rotation.
- **Server logs**, only if someone turned on debug logging that prints message bodies. Default logging does not.

Use this wording in user-facing and operator docs:

> Deleting a message removes it for everyone in Toight and from the history the server hands out. The server operator can still recover it from the event log and from backups taken before the delete, and anyone who already received it may have kept a copy. Delete is not secure erasure.

If backups exist, "deleted" never means "gone" until every backup taken before the delete has aged out under the operator's backup rotation. This design does not reach into backups and should not pretend to.

## 3. Recommended design

### Principles

1. **A delete is a fact appended later, not an edit of the past.** The `+dsc/delete` line in the event log is the durable record. Every store that serves text applies it.
2. **Each store that serves text to clients must apply deletes itself.** The sidecar already does. dsc-ircd's channel history does not yet, and that is the first slice.
3. **The live event log is never rewritten by a running process.** It stays append-only, and nothing a user does triggers a rewrite.
4. **Physical erasure is a separate, offline operator task**, for rare cases such as a leaked secret or a legal or HR request.

### dsc-ircd channel history: tombstone in place

In org mode, when dsc-ircd accepts a channel `TAGMSG` carrying `+dsc/delete=<msgid>`:

1. If `<msgid>` parses as a history row id (`HistoryStore::parse_msgid`, `dsc<id>`), look up that row.
2. Apply the delete only if all of these hold:
   - the row's channel is the message's target, after resolving renames through `HistoryStore::resolve` and with the same channel-name key the append path uses;
   - the nick in the row's `prefix` (the part before `!`) equals the sender's account, ASCII case-insensitively. In org mode the nick must equal the account ([protocol.md § Login and nick](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/protocol.md)), so this is the same authorship rule the sidecar applies (EVENT-LOG.md rule 14);
   - the row is not already deleted.
3. Blank the row's text and mark it in place: `UPDATE channel_history SET text = '', deleted = 1 WHERE id = ? AND channel = ? AND deleted = 0`. Keep the row, its id, and its timestamp.
4. On replay (`CHATHISTORY` and JOIN auto-replay), render a row with `deleted = 1` as the placeholder `[message deleted]`.

dsc-ircd still relays and logs the `TAGMSG` exactly as today, and the history write must not block or fail delivery. As with `append_async`, run it on the blocking pool. If it fails, log a rate-limited warning.

This changes one documented contract: dsc-ircd "only routes" deletes (EVENT-LOG.md § 12, protocol.md § Edits and deletes). After this change it routes them **and** applies an authorized delete to its own channel history. The event-log format does not change.

### Event log: append-only, no rewrite

- No change to the writer, the record format, or the "never rewrites earlier lines" guarantee.
- The delete record already follows the original in file order, so every reader that applies the log in order, including a sidecar rebuilding from an empty database, ends with the message deleted.

### If compaction or rewrite is ever required

Compaction is **not** part of the recommended path. It exists for the rare case where the original bytes must leave the live server, for example when a password was pasted into a channel.

- **When:** on an explicit request (leaked credential, legal or HR obligation), never on a schedule and never because of an ordinary delete.
- **Who:** the server operator (root, or the `dsc-ircd` service user), with a note of who asked and why. Users cannot trigger it.
- **How:** offline only, following the procedure already documented for log rotation ([operations.md](operations.md#event-log-growth)):
  1. Stop `toight-sidecar` and `dsc-ircd`, and take an encrypted backup first.
  2. Run an offline tool (a future `ircd event-log compact` subcommand, or a reviewed script) that writes a **new** file, `0600`, in the same directory. For every original whose authorized delete (rule 14) appears later in the log, it writes the original record with `text` set to `""`, client `tags` reduced to `{}`, and a new additive field `"redacted": true`. Every other line is copied byte for byte. **The delete record itself is always kept.**
  3. Atomically replace the old file, then securely remove the old file. Optionally also blank the matching rows in `history.sqlite3` and the sidecar database, and run `VACUUM` on both.
  4. Start `dsc-ircd`, then the sidecar.
- **How the sidecar learns the delete:** the sidecar sees a new inode and restarts at offset 0 (EVENT-LOG.md rule 2). It skips every record whose `msgid` it has already seen, including the blanked original. Because compaction keeps the delete record:
  - a sidecar that already applied the delete changes nothing;
  - a sidecar that ingested the original but not yet the delete still finds the delete and applies it;
  - a sidecar rebuilding from an empty database ingests the blanked original, which should be stored as deleted (see section 5), and then the delete.
- **What compaction cannot do:** reach backups, client devices, push payloads already sent, or old log copies moved aside earlier. The operator must handle those separately or accept them.

### Later: moderator removal

Deletes today are author-only. If channel operators later need to remove someone else's message, add a **daemon-written** record (for example a `REDACT` command record) that dsc-ircd emits only after it checks operator status. Do not use a client tag, because anyone could forge one. Under rule 13, older sidecars ignore an unknown `command`. Operators must therefore upgrade the sidecar before using moderator removal, or the sidecar would keep the text. This is out of scope for the first slice.

## 4. Smallest first slice

**Goal:** `CHATHISTORY` and JOIN replay stop returning the original text of a message deleted with `+dsc/delete`.

**Scope (dsc-ircd only, org mode with `[history]` on):**

1. `HistoryStore::redact(channel, id, account) -> Result<bool>` (with an `_async` wrapper). It performs the checks and the single `UPDATE` from section 3. Add a `deleted INTEGER NOT NULL DEFAULT 0` column to `channel_history` at open, using `ALTER TABLE ... ADD COLUMN` when it is missing, and select it in `row_hist`. An empty `text` alone cannot mark a delete: no code path in dsc-ircd was found that rejects an empty `PRIVMSG` (`412`), so a real message can have empty text.
2. Call it from the channel `TAGMSG` path in `crates/ircd/src/session/mod.rs`, after the message is accepted and relayed, when `org::has_client_tag(tags, org::DELETE_TAG)` is true and org mode is on. Ignore non-`dsc` msgids, which are not in history.
3. In `session/multiline.rs::replay` (used by both `CHATHISTORY` and JOIN auto-replay), render a deleted row as one `PRIVMSG` with `[message deleted]`, keeping `msgid` and `time`. Do not split it and do not wrap it in a multiline batch.
4. Tests in dsc-ircd:
   - The author's delete blanks the row, and `CHATHISTORY LATEST`/`BEFORE`/`AROUND` return the placeholder with the same msgid.
   - A non-author's delete, a delete naming a row in another channel, and a delete of a `dse` id leave history unchanged.
   - JOIN replay shows the placeholder.
   - A delete after a `RENAME` still finds the row.
   - A deleted multiline row replays as one line.
5. Docs: dsc-ircd `protocol.md` § Edits and deletes, `EVENT-LOG.md` § 12 and § 10, and in this repository `docs/dev/limitations.md` ("Deletes are soft at the source"), `docs/dev/security.md`, and the limitations list in `AGENTS.md` (both repositories).

**Explicitly not in slice 1:** rows deleted before the upgrade (no backfill from the log, because dsc-ircd does not read it), the event-log format, compaction, secure deletion of freed pages, the sidecar, the web client, edits, and moderator removal.

**Suggested slice 2:**

- Set `PRAGMA secure_delete = ON` on dsc-ircd's history database and the sidecar database.
- Turn on FTS5 `secure-delete` for the sidecar search index if the bundled SQLite supports it (3.44 or later).
- Let the web client recognize the placeholder line, or a server tag on it, so it shows "This message was deleted." even when the sidecar is unavailable.

## 5. Sidecar ingest: a delete when the original is still in the log

The sidecar's current behavior is correct, and these rules should stay or be made explicit:

1. **The sidecar serves only its own database.** It never reads the event log, or dsc-ircd history, to answer search, permalinks, context, threads, or quotes. An original line remaining in the log therefore never reaches a user through the sidecar.
2. **Deletes are state keyed by msgid and applied in file order.** On a full replay the original is inserted, then the delete clears it. On a partial replay after a truncate or replace, both lines are skipped as already seen (`store::mark_seen`), and the stored row stays deleted.
3. **A deleted row never comes back.** An edit or a second delete of a deleted message is dropped (`editable` requires `!deleted`). Any future ingest path, such as a backfill or an import, must keep this rule: it must not overwrite a row with `deleted = 1`.
4. **Every derived copy goes with the delete.** Today that is the search entry, reactions, pins, saves, Activity, file link, quote, previews, and pending push payloads (checked at delivery). A new feature that copies message text, such as a cache, digest, or export, must hook `edits::delete` too.
5. **A compacted original (`"redacted": true`) is stored as deleted from the start.** It must produce no mention, Activity item, push, or preview. A sidecar that does not know the field stores an empty message, and the kept delete record then marks it deleted. That is harmless.
6. **Rebuild window (optional improvement).** During a rebuild from an empty database the original text exists in the sidecar database and search index for the moment between ingesting the original and ingesting its delete. Pushes and preview fetches are already suppressed for records older than 10 minutes. If that window matters, a rebuild can make a first pass that collects delete targets and then store matching originals as deleted directly. This is not needed for slice 1.

## 6. What this design does not solve

- **End-to-end encryption.** The server, and therefore the operator, can read every message. A delete does not change that.
- **Retention by age.** Nothing is deleted automatically after N days. That is a separate feature with its own policy questions. dsc-ircd's `max_per_channel` and `max_total_rows` are capacity limits, not retention.
- **Copies already downloaded.** These include live deliveries to IRC clients, browser tabs, and mobile apps that were open at the time, screenshots, push payloads sent with `push_preview = true`, files saved locally, and text copied into other messages.
- **Backups and old log copies.** See section 2.
- **Uploaded files.** Deleting a message unlinks its file but does not delete it. Whether a delete should also remove the uploader's file is an open product question.
- **Edits.** In org mode `CHATHISTORY` still serves the pre-edit text, and the event log keeps every version. The tombstone mechanism could later store the latest edit in history the same way, but that is a separate card.

## Open questions

1. Placeholder wording on IRC: `[message deleted]` or something else? Should a server tag accompany it for `message-tags` clients?
2. Should the daemon-side history delete also run with org mode off, where nicks are not bound to accounts? The recommendation is **no**: without that binding, the `prefix` check is not a safe authorship test.
3. Should a message delete also remove the attached upload when the deleter is the uploader?

## Code read for this note

- Sidecar: `sidecar/src/edits.rs` (`delete`, `apply_delete`, `editable`), `sidecar/src/ingest.rs` (offset and inode handling, `mark_seen`), `sidecar/src/store.rs` (`channel_tags`), `sidecar/src/files.rs`.
- Web client: `web/public/js/core/features.js` (`loadOlder`: channels use `CHATHISTORY`), `web/public/js/core/meta.js` (`applyInfo`, `applyDelete`).
- dsc-ircd (`org-chat`): `crates/ircd/src/history.rs`, `crates/ircd/src/org.rs` (`DELETE_TAG`, `is_edit`), `crates/ircd/src/session/mod.rs` (JOIN replay, channel `TAGMSG`), `crates/ircd/src/session/multiline.rs` (`replay`), `docs/EVENT-LOG.md` (§ 2, 8, 10, 11, 12), `docs/protocol.md` (§ Org mode).
