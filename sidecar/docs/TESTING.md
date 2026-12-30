# Testing toight-sidecar

Three layers: unit and handler tests inside `src/`, end-to-end tests over real HTTP in `tests/`, and a run against a real dsc-ircd in `tools/`.

## Unit and integration tests

```sh
cargo test
```

### Unit tests in `src/`

Every module has tests next to its code. Handler tests call the router through `tower::ServiceExt::oneshot`, using the shared fixture in `src/testutil.rs` (a temporary database, accounts, and helpers to append event log records and sign in). Highlights:

| Area | Covered |
|------|---------|
| `config` | Defaults, every validation error, table parsing |
| `auth` | Account file parsing, case-insensitive names, Argon2id hash verify, legacy constant-time compare, sessions (sliding renewal, remember lifetime, persistence), rate limits, ticket minting and the secret and nonce file checks |
| `store` | Schema, file permissions, guarded migrations, upgrading an older schema, queries, privacy of DMs and channels |
| `ingest` | Record handling, malformed and unknown-version lines, de-duplication, offsets, truncation and replacement, partial and oversized lines, thread rooting, reaction limits, multiline text, broadcast replies, preview queueing and change hints for fresh messages only |
| `changes` | Cursors and resets, scopes per account and conversation, the writing client's own changes, coalescing, shutdown, and `every_documented_write_is_covered` (see below) |
| Feature modules | `messages`, `unread`, `threads`, `activity`, `search` (every `has:` filter alone and combined, with visibility and paging), `files`, `edits`, `pins`, `saves`, `bookmarks`, `quotes`, `drafts`, `scheduled`, `reminders`, `group_dms`, `groups`, `prefs`, `sections`, `ops` (`dsc/op` on `JOIN`, `OP` / `DEOP`, `+dsc/op` never trusted), `channel_meta` (archive state and refused writes), `renames` (aliases, chains, and a schema check that every channel column is moved), `profiles`, `emoji`, `previews` (URL extraction, the SSRF guard, cache, image serving), `push` (the alert rule, encryption, VAPID, delivery outcomes) |

`every_documented_write_is_covered` in `src/changes.rs` reads [API.md](API.md). Every `` ### `POST|PUT|PATCH|DELETE /path` `` heading must have a change feed rule or be listed as untracked, every rule must be documented, and every topic must appear in backticks. Keep that heading form when editing API.md.

### End-to-end tests in `tests/`

Each test starts the real service on an ephemeral loopback port with a temporary event log and database, appends fixture records, talks to it over real HTTP, and usually restarts it to check that state survives.

| Test | Covers |
|------|--------|
| `e2e.rs` `history_survives_restart_and_stays_private` | DM, thread, and reactions survive a restart; another account cannot read them; `PART` revokes channel access; unauthenticated requests get `401` |
| `e2e.rs` `tickets_revoke_and_persistent_sessions_survive_restart` | IRC ticket format and signature (checked against a reference implementation), revocation on sign-out, persistent sessions across a restart |
| `e2e.rs` `without_a_secret_login_is_password_only_and_memory_only` | No tickets and no stored sessions without a secret |
| `features_e2e.rs` `toight_features_survive_restart` | Activity, search (modifiers, phrases, FTS syntax that must not error, bad dates, privacy), context, uploads (safety headers, `404` for non-members, `413` over the cap, the `+dsc/file` link), edits and deletes, pins, saves, unread, across a restart |
| `custom_emoji_over_http_survive_restart` | Custom emoji upload, use, delete |
| `drafts_and_sent_over_http_survive_restart` | Drafts and sent messages |
| `group_dms_over_http_survive_restart` | Group DM creation, naming, access |
| `web_push_for_dms_and_mentions` | Pushes to a fake push service, decrypted and checked; removal of dead subscriptions |
| `alert_rules_for_group_dms_threads_and_keywords` | The push rule for group DMs, followed threads, and keywords |
| `scheduled_send_over_http_and_irc` | Scheduled send against a fake IRC server |
| `broadcast_mentions_and_user_groups` | `@channel`, `@here`, and user group mentions |
| `mutes_and_dnd_over_http_survive_restart` | Mutes and do-not-disturb |
| `thread_markers_and_read_all_survive_restart` | Threads index, per-thread read markers, the unread feed, mark all read |
| `sidebar_sections_survive_restart_and_stay_per_account` | Sidebar sections |
| `forwarded_quotes_never_leak_private_text` | Forwards of a third party's DM, a private channel, a group DM, an unknown id, and a member who left all answer the same `unavailable` quote; no route's raw bytes carry the private text |
| `bookmarks_operators_and_has_search_over_http_survive_restart` | Bookmarks, operator status from `OP` / `DEOP`, `has:` filters |
| `channel_meta_and_archive_over_http_survive_restart` | Descriptions, `ARCHIVE` / `UNARCHIVE`, offline `KICK` ending access |
| `profiles_avatars_and_status_over_http_survive_restart` | Profiles, avatars, status |

## Coverage

Target: at least 90% line coverage of the library (`src/main.rs` is a thin wrapper and is excluded).

```sh
cargo install cargo-tarpaulin   # once
cargo tarpaulin --exclude-files 'src/main.rs' --ignore-tests --fail-under 90
```

## Against a real dsc-ircd

`tools/ircd_e2e.sh` runs the whole path with a real dsc-ircd binary: it writes a temporary dsc-ircd config with `[event_log] enabled = true` and three lab accounts, starts dsc-ircd and the sidecar, drives two IRC clients from Python (SASL PLAIN, `message-tags`, `JOIN`, channel message, DM, `+draft/reply` reply, `+draft/react` reactions, `+typing`), restarts the sidecar, checks the API before and after, and checks that a live `PART` revokes channel access.

```sh
cargo build
IRCD_BIN=/path/to/dsc-ircd/target/debug/ircd tools/ircd_e2e.sh
```

Needs `python3` (standard library only). `SIDECAR_BIN` overrides the sidecar binary (default `target/debug/toight-sidecar`). `KEEP_TMP=1` keeps the temporary directory with both configs, logs, and databases.

The dsc-ircd binary must be built from the `org-chat` branch, which writes `target_account` on records and `JOIN` / `PART` / `KICK` events.

The web client's browser end-to-end scripts also exercise the sidecar against a real dsc-ircd; see [web/docs/TESTING.md](../../web/docs/TESTING.md).
