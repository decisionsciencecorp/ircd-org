# Testing ircd-history

## Unit and integration tests

```sh
cargo test
```

This runs:

- unit tests in `src/` for config, auth (password compare, sessions, rate
  limits), store (schema, permissions, queries, privacy, guarded migrations,
  upgrade from the slice 4 schema), ingest (record handling, offsets,
  truncation, replacement, partial lines, thread rooting, reaction limits),
  clock (dates), and every feature module with its HTTP handlers (through
  `tower::ServiceExt::oneshot`, using the fixture in `src/testutil.rs`):
  `messages`, `unread`, `activity`, `search` (including every `has:`
  filter alone, combined, with visibility and paging), `files`, `edits`,
  `pins`, `saves`, `ops` (the `dsc/op` JOIN tag, `OP` / `DEOP`, an ignored
  `OP` for a non-member, `PART` / `KICK`, `+dsc/op` never trusted), and
  `bookmarks` (URL and title rules, member-only access, delete by the adder,
  an operator, or nobody else, the per-conversation cap), and
  `channel_meta` (`ARCHIVE` / `UNARCHIVE` ingest deduplicated and never a
  membership change, details defaults and authz, description operator-only
  and validated, the members route, every refused mutation in an archived
  channel answering `403` and working again after `UNARCHIVE`, reads still
  `200`, and a kicked member getting `404` for history and `in:` search);
- `tests/e2e.rs`, which starts the service on an ephemeral loopback port with
  a temp event log and database, appends fixture records for alice and bob
  (JOIN, channel PRIVMSG, DM, thread reply, reactions, typing), logs in over
  real TCP HTTP, stops and restarts the service, and checks that the DM,
  thread, and reactions survive, that carol cannot read any of it, that PART
  revokes channel access, and that unauthenticated requests get `401`;
- `tests/features_e2e.rs`, the same setup with a 4 KiB upload cap, covering
  over real HTTP: activity (mention, reply, reaction, mark all read); search
  (channel hit, DM hit, `in:`/`from:`/`on:`/`before:`/`after:`, phrases,
  FTS syntax that must not error, bad dates, and carol not finding alice and
  bob's DM); context around a hit; file upload, fetch by another member with
  the safety headers, `404` for a non-member, `413` over the cap, and the
  `+dsc/file` link; edits and deletes by the author and rejection of others;
  pins and saves; unread counts, `POST /v1/read`, and `POST /v1/unread`;
  then a restart, after which all of it is still there. A separate restart
  test covers the threads index (`GET /v1/threads`), per-thread read
  markers, the unread feed, and `POST /v1/read/all`. Another covers
  forwarded messages (`+dsc/quote`): a third party's DM, a private channel,
  a group DM, an unknown id, and a member who left all answer the same
  `unavailable` quote, the raw bytes of every route carry none of the
  private text, and deleting the forward drops its quote across a restart
  (unit tests in `src/quotes.rs` cover every message route per caller).
  Another covers bookmarks and operator status: add with URL validation,
  `can_delete` per caller, `403` for a member who is not an operator, `OP`
  and `DEOP` records changing that, the operator removing someone else's,
  `has:link` / `has:file` / `has:pin` / `has:reaction` alone and combined
  (the upload's own URL is not a link), a restart, and `PART` ending both
  operator status and access. Another covers channel metadata: details,
  an operator-only description, the members route, an `ARCHIVE` record
  making uploads, pins, bookmarks, and file deletes answer `403` while
  reads keep working, a restart that keeps the archive state and
  description, an offline `KICK` ending the member's history, search, and
  member-list access, and `UNARCHIVE` making it writable again.

## Coverage

Target: at least 90% line coverage of the library (`src/main.rs` is a thin
wrapper and is excluded).

```sh
cargo install cargo-tarpaulin   # once
cargo tarpaulin --exclude-files 'src/main.rs' --ignore-tests --fail-under 90
```

## Against a real dsc-ircd

`tools/ircd_e2e.sh` runs the whole path with a real ircd binary: it writes a
temp ircd config with `[event_log] enabled = true` and three lab accounts,
starts ircd and the sidecar, drives two IRC clients from python3 (SASL PLAIN,
`message-tags`, JOIN, channel message, DM, `+draft/reply` reply,
`+draft/react` reactions, `+typing`), restarts the sidecar, checks the API
before and after, and checks that a live `PART` revokes channel access.

```sh
cargo build
IRCD_BIN=/path/to/dsc-ircd/target/debug/ircd tools/ircd_e2e.sh
```

Needs `python3` (standard library only). `SIDECAR_BIN` overrides the sidecar
binary path (default `target/debug/ircd-history`). `KEEP_TMP=1` keeps the
temp directory with both configs, logs, and databases.

The ircd binary must include the event-log fields this sidecar relies on:
`target_account` on records and `JOIN` / `PART` / `KICK` events.
