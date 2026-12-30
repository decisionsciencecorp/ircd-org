# Adding a feature end to end

A checklist for a feature that stores data in the sidecar and shows it in the web client. Example used throughout: a hypothetical per-conversation "notes" feature, with routes `GET /v1/notes?conv=` and `PUT /v1/notes`. Adapt the names; skip steps that do not apply.

## Contents

- [1. Decide where the data comes from](#1-decide-where-the-data-comes-from)
- [2. Sidecar: schema and migration](#2-sidecar-schema-and-migration)
- [3. Sidecar: routes and authorization](#3-sidecar-routes-and-authorization)
- [4. Sidecar: ingest (only for IRC-carried data)](#4-sidecar-ingest-only-for-irc-carried-data)
- [5. Sidecar: change feed](#5-sidecar-change-feed)
- [6. Sidecar: API documentation](#6-sidecar-api-documentation)
- [7. Sidecar: tests](#7-sidecar-tests)
- [8. Web client: API client](#8-web-client-api-client)
- [9. Web client: logic and state](#9-web-client-logic-and-state)
- [10. Web client: UI](#10-web-client-ui)
- [11. Web client: tests](#11-web-client-tests)
- [12. Configuration, Android, and docs](#12-configuration-android-and-docs)

## 1. Decide where the data comes from

| If the data... | Then |
|----------------|------|
| Is part of a message others see live (a reply, a reaction, a marker on a message) | Carry it on IRC as a client tag (`+dsc/...`). dsc-ircd relays and logs `+` tags without changes. The sidecar reads it from the event log. See [ircd-contract.md](ircd-contract.md#message-tags). |
| Belongs to the sidecar only (settings, lists, attachments) | Write it through a sidecar API route. Other clients learn about it from the change feed. |
| Needs the server to enforce something on IRC (who may send, channel modes) | It needs a dsc-ircd change. Propose that in the dsc-ircd repository first, including the event log record it would write. |

Never authorize on a client-settable tag. Only server-set data (`account`, `target_account`, membership records, `dsc/op`) is trustworthy.

## 2. Sidecar: schema and migration

1. Create `sidecar/src/notes.rs` with a module doc comment that states the rules (who may read and write, limits).
2. Add a `SCHEMA` constant with `CREATE TABLE IF NOT EXISTS` and indexes, and a `pub fn migrate(conn: &Connection) -> Result<()>` that runs it.
3. Register the module in `src/lib.rs` (`pub mod notes;`) and call `crate::notes::migrate(conn)?` in `store::migrate` (`src/store.rs`). Mind the order if your migration reads other tables.
4. Store account and channel names ASCII-lowercased in key columns, like the rest of the schema. Use `store::Conv` for conversation keys.
5. If the table has a channel or conversation column, add it to `renames::MOVED` so channel renames carry the rows along. A test fails if you forget.
6. For a later column addition use `store::add_column`. For a one-time backfill use `store::once(conn, "notes_backfill", f)`.

Migrations must be idempotent; they run on every start. See [sidecar.md](sidecar.md#migrations).

## 3. Sidecar: routes and authorization

1. Write handlers in `notes.rs` and a `pub fn routes() -> Router<Shared>`. Merge it in `api::router` (`src/api.rs`).
2. In every handler:
   - Get the caller with `api::caller(&st, &headers)?` (`401` without a valid token).
   - Parse `conv` with `api::parse_conv`; clamp `limit` with `api::parse_limit` or `api::clamp_limit`.
   - Check visibility (`Conv::visible_to`, membership, or ownership) and answer `ApiError::not_found()` when the caller may not see the resource, the same as for a missing one.
   - Refuse writes in an archived channel with `403 channel is archived` if the feature writes to a channel (see `channel_meta.rs`).
   - Run SQL through `api::with_db` with bound parameters only.
   - Parse bodies with `api::json_body`; cap body size with `DefaultBodyLimit` on the route.
3. Put limits in named constants (`pub const MAX_...`) and enforce them.
4. Return errors as `ApiError` (`{"error": "..."}`) with short, plain messages. The web client shows them to users.
5. Do not log message text, tokens, or other personal content.

## 4. Sidecar: ingest (only for IRC-carried data)

1. In `src/ingest.rs`, handle the new tag in `apply_message` or `apply_tagmsg`. Everything runs inside the ingest transaction; do no network I/O there.
2. Validate against the stored data: same conversation, right author, target exists, not already deleted. Drop anything else.
3. If clients should refetch something when the record arrives, add a hint in `ingest::change_hints`.
4. If the feature should notify people, look at `activity.rs` and `push::alert_kind`; both run from ingest.
5. Remember replays: the same record may be applied again after a log replacement. De-duplication by `msgid` covers new rows; make other effects idempotent too.

## 5. Sidecar: change feed

Every mutating route must either publish a change or be listed as untracked:

1. Add a rule to `changes::RULES` (`src/changes.rs`): methods, the route pattern exactly as registered, a topic, and where the conversation comes from (`Source::Account` for personal data, `Source::All` for shared data, a path parameter, a msgid, or the response body).
2. For a new topic, add it to the `topic` constants and to `TOPICS`.
3. If the route changes nothing other clients need to see, add it to `changes::UNTRACKED` instead.

## 6. Sidecar: API documentation

In [sidecar/docs/API.md](../../sidecar/docs/API.md):

1. Add a section for each route with the heading form `` ### `METHOD /path` `` (backticks included).
2. Add a row to the route index.
3. Mention any new change topic in backticks in the change feed section.

The unit test `every_documented_write_is_covered` in `changes.rs` reads API.md. It fails when a documented write has no change rule, when a write with a rule is not documented, or when a topic is not documented.

## 7. Sidecar: tests

- Unit tests in `notes.rs` with the fixture in `src/testutil.rs`: handlers through `tower::ServiceExt::oneshot`. Cover success, `400` on bad input, `401` without a token, `404` for a non-member or another account, limits, and archived channels.
- Ingest tests in `ingest.rs` for new tags.
- If the data must survive a restart or crosses features, add a case to `tests/features_e2e.rs`.
- Keep line coverage of the library at 90% or more ([sidecar/docs/TESTING.md](../../sidecar/docs/TESTING.md#coverage)).

## 8. Web client: API client

In `web/public/js/core/api.js`, add one method per route inside `createApi`'s returned object, using `get(path, query)` or `request(method, path, { json: body })`. Encode path segments with `seg()`. Validate ids before sending when the format is known.

## 9. Web client: logic and state

1. Put pure logic (validation mirroring the sidecar's rules, normalizing responses, the store) in a new `web/public/js/core/notes.js`. No DOM, no direct `fetch`; take dependencies as parameters.
2. Wire it in `core/features.js`:
   - Load on each sidecar session start.
   - Treat `404` from an older sidecar as "feature unavailable" and hide it, instead of showing an error.
   - Add the topic to `topicRefresh` so change feed hints refetch it.
   - Reset it on sign-out.
3. Keep sidecar-backed state under `state.side`.

## 10. Web client: UI

1. Render in `web/public/js/ui/` with `h()` and `textContent`. No `innerHTML`, no inline styles or scripts.
2. Add static markup (dialogs) to `index.html` and styles to `css/app.css` if needed. Give elements that tests drive a `data-testid`.
3. Check the mobile layout (768 px and below) and keyboard access.
4. If you added a new file under `public/` that loads at startup, add it to `SHELL` in `public/sw.js`.

## 11. Web client: tests

- Unit tests for the core module in `web/tests/notes.test.mjs`.
- Add the routes to the fake sidecar (`web/tests/helpers/fake-sidecar.mjs`), with bearer checks and per-account scoping, so `features.test.mjs` can drive the feature through the real controller.
- Add the route paths and bodies to `api.test.mjs`.
- Run `node tools/coverage.mjs`; the gate is 90% on `public/js/core/`.
- For a visible flow, consider a Playwright script under `web/tools/e2e/` using the shared harness `parity_e2e.py`.

## 12. Configuration, Android, and docs

- A new sidecar config key: add it to `config.rs` with a default and validation, to `config.example.toml` with a comment, and to [configuration.md](configuration.md).
- A new `/config.json` key: add it to `normalizeConfig()` and to [configuration.md](configuration.md#web-client-configjson).
- Android usually needs nothing: it runs the same web client. Changes to push payloads need matching changes in `PushPayload.kt` and `sw.js`.
- Update the user guide in `docs/user/` for anything users see, and [limitations.md](limitations.md) if the feature has known limits.
