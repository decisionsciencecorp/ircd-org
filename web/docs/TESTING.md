# Testing

Tests for the web client and the gateway. None of them needs npm packages. The JavaScript tests need Node 20 or newer, the gateway tests need Python 3, and the browser end-to-end scripts need Playwright and a dsc-ircd binary.

## 1. JavaScript unit and integration tests (`node:test`)

Requires Node 20 or newer.

```bash
node --test tests/*.test.mjs        # same as: npm test
```

| File | Covers |
|------|--------|
| `irc.test.mjs` | Line parsing, prefixes, tag escaping/unescaping, serialization safety, ISUPPORT |
| `caps-sasl.test.mjs` | CAP LS (incl. 302 multiline), cap choice, ACK/NAK, SASL PLAIN payload and 400-byte chunking |
| `pacer.test.mjs` | Outbound pacing: the sliding window never exceeds the limit; urgent PONG; re-entrancy |
| `text.test.mjs` | Control stripping, byte splitting, nick/channel sanitizing, `findMentions`, linkify, tokenizing, composer @-completion, broadcast words (`@channel` / `@everyone` / `@here`) and user groups in tokenizing, mention detection, autocomplete, and the broadcast confirm threshold |
| `format.test.mjs` | Times, day labels, author grouping and day separators |
| `messages.test.mjs` | Message store: ordering, msgid dedupe, echo reconciliation (FIFO), failures, history selectors |
| `history.test.mjs` | Serialized CHATHISTORY requests and binding of the `draft/chathistory` batch |
| `state.test.mjs` | The reducer: JOIN/PART/KICK/QUIT/NICK/MODE/TOPIC, NAMES/WHO, away, invites, LIST, DMs |
| `config-storage.test.mjs` | `/config.json` normalization, `wss:` resolution, insecure refusal, remembered channels |
| `client.test.mjs` | The controller against a fake socket: sign-in, join, send, history and paging, DM, away, reconnect, failure paths |
| `client-meta.test.mjs` | Thread reply tags and reply counts, reactions (send, echo, unreact, escaping, size limit), edits and deletes (author only), file messages, servers without `message-tags` |
| `meta.test.mjs` | Tag readers, sidecar message mapping and merging, reactions, authorship, timeline/thread selectors, the unread divider, conversation labels |
| `api.test.mjs` | The sidecar client: bearer header (never in a URL), 401 re-login shared by concurrent calls, ingest-lag retry, every route's path and body (Web Push included), tag chunking, blobs, logout and its cleanup hook bound to the old token; session tickets: storage dumps hold only the token (never the password or a ticket), sessionStorage vs Stay signed in, resume via `/v1/session/irc-ticket`, revoked / malformed / tickets-off / sidecar-down resumes, sign-out clears storage and revokes |
| `push.test.mjs` | `core/push.js` against a fake Push API: no prompt unless Enable is tapped, subscribe only with permission granted, VAPID key reuse and replacement, sidecar without push, 409 full, service-worker timeout, sign-out unsubscribe |
| `files-search.test.mjs` | Inline image types, sizes, upload names, file URLs, the blob-URL cache; search hints (with `has:`), whole-word highlighting, and `has:` parsing (deduplicated, quoted text ignored, unknown values named). `features.test.mjs` covers sending `has:` queries and refusing an unknown one without a request |
| `bookmarks.test.mjs` | Conversation bookmarks (`core/bookmarks.js`): safe URLs (`javascript:`, `data:`, `file:`, userinfo, whitespace, control and bidi characters, overlong all refused), the add form (scheme added, title from the host, limits), normalizing sidecar rows (an unsafe URL gets no href), error text, the API routes against the fake sidecar (bad ids never sent), and the store: load on open, add, remove own, an operator's `can_delete`, 403 for others, already-gone removes, the 50 cap, hidden for a non-member / older sidecar (404) / not-yet-ready channel, sidecar down, stale answers after a switch or a local change, reset. `features.test.mjs` covers loading on open, the reconcile refresh, following a DM, sidecar down, sign-out, and an older sidecar |
| `features.test.mjs` | `features.js` driving the real controller and API client against a fake sidecar: initial load, tags after history, DM paging, threads, reactions/edits/deletes, Activity, unread and mark-unread, search, jumps with context, uploads (404 retry, 413), file resolution, blobs, Files/Pins tabs, saves, sidecar down and recovery, token expiry, sign-out, no sidecar at all, the mobile action sheet's actions run through the sidecar, Web Push after sign-in / Enable / sign-out, opening a conversation from a notification, and session tickets (password dropped after login, reconnect and reload sign in with a fresh ticket, pageHide keeps a stored session, sign-out clears storage, revoked or refused tickets end the sign-in, password-only sidecars store nothing), and drafts (saved to Web Storage at once, one PUT after 800 ms of quiet, thread drafts by `reply_to`, restored after a reload and from `GET /v1/drafts` in a fresh browser, erase/send deletes, a delete made while the sidecar is down is not undone by the stale copy, one account never sees another's drafts on a shared browser, an older sidecar without the routes keeps drafts local; the sidebar pencil; Drafts & sent open, delete, and jump to a sent message; the view's tabs, text-only rendering, and the Scheduled empty state; the draft store's merge and tombstones), and broadcasts and user groups (groups load on sign-in, `@channel` / `@here` / my groups count as mentions while NOTICEs and my own do not, a sidecar without `/v1/groups` keeps defaults, Activity shows broadcast and here items and jumps, timeline highlights, `@` autocomplete) |
| `notify-prefs.test.mjs` | Mute and do-not-disturb: sidebar flags (a muted item is dimmed with the bell-off glyph and no unread dot or count; with `mute_mentions` only an unread @mention breaks through), the DND preset helper (30 min, 1 h, 2 h, until tomorrow at 09:00 local, quiet hours in the current UTC offset), quiet hours and `dnd_until` evaluated like the sidecar, the status line, the reducer filling mutes from `GET /v1/unread`, and the mute / preference routes against the fake sidecar (another account sees and changes nothing). `features.test.mjs` covers loading on sign-in, optimistic mute / unmute with rollback, presets, and an older sidecar without the routes |
| `sections.test.mjs` | Custom sidebar sections (`core/sections.js`): labels and names validated like the sidecar, normalizing a server list, create / rename / delete / collapse / move with their limits, the sidebar layout (a moved conversation shows only in its section, labels the user is not in skipped, a collapsed section keeps unread and active rows, the DMs-only mode lists every DM), display order for Alt+Shift+↑/↓, and the store: optimistic changes, one PUT at a time with later changes coalesced, rollback on failure, an older sidecar (404), reset dropping late answers, and the routes against the fake sidecar (per account). `features.test.mjs` covers loading on sign-in, the toast on a refused PUT, sign-out, and an older sidecar |
| `moderation.test.mjs` | Moderation and archived channels (`core/moderation.js`): ban masks, archive support from `CHANMODES`, description rules (500 characters, newline only), menu items (no operator change for an offline member), confirm text, the message menu in an archived channel (no react, edit, pin, delete) and "Moderate…", member rows (connected first, then offline, minus self and people who left), who may moderate (never in group DMs or on yourself), the Browse split; the reducer's ban list (367/368, live `+b`/`-b`) and `modesLoaded`; the controller's `MODE` lines, 482 / 441 / 474 / archived 404 texts, and no typing to an archived channel; through features and the fake sidecar: details on sign-in, after an archive / operator MODE, and on the reconcile poll, live state winning over a lagging sidecar, offline members and a stale list not bringing back someone who left, kick / ban / op / unban / archive lines, settings (topic over IRC, description to the sidecar, 400/403/404, sidecar down), an older sidecar (404) and no sidecar; archived rendering on the mini DOM (no react button, read-only chips, no Unpin) |
| `scheduled.test.mjs` | Scheduled send: the API routes and bodies against the fake sidecar, another account getting 404 for every action on a row, the store (unavailable when the sidecar has no scheduled send, schedule/edit/send now/cancel/remove, follow-up refresh until a due row is sent, a failed row's reason and retry, the 50-pending cap, reset), time presets and local date-time parsing, Schedule for later in the composer (hidden until available, clears only once queued, keeps text typed meanwhile, refuses commands), the picker (one-click presets, inline errors, edit mode), and the Scheduled tab (actions per status, empty/loading/error/not set up, text-only rendering) |
| `triage.test.mjs` | Home Unreads and Threads (`core/triage.js`) against the fake sidecar: feed and thread mapping, muted conversations left out (feed default and client mutes), live messages joining their group (replies only when they mention you) including ones that arrive while the feed loads, mark as read up to the newest message shown with ingest-lag retry and rollback, mark all read and its per-conversation fallback, an older sidecar (counts only; Threads unavailable), the Catch Up pass (N of M, keep unread, restart, continuing after back), threads marked read while viewed (not while the tab is hidden) with the dot kept, load more, live replies and the delayed refetch for unknown roots, inline replies, reset, and the Unreads / Threads panels. `features.test.mjs` covers the same through the real controller: the conversation behind the view is not marked read, badges clear, `+draft/reply` on inline replies, and opening a thread pane marks it read |
| `mobile.test.mjs` | `core/mobile.js`: bottom-nav tabs, the sheet stack and where back lands, browser-history sync, message actions (Copy link everywhere, Forward only when offered), the visual-viewport box above the soft keyboard, the connection banner |
| `switcher.test.mjs` | Quick switcher and shortcuts (`core/switcher.js`, `ui/switcher.js` on the mini DOM): match quality order, `#` / `@` filters, candidates (joined channels, DMs, group DMs by label and participants never `#gdm-…`, people without a DM, no sidecar), ranking with an empty query (unread and mentions, then recent, open conversation last) and with one (match, then unread, then recent), unread cycling (wrapping, muted skipped), Ctrl/Cmd+K, Ctrl/Cmd+/, Alt+Shift+↑/↓ and their guards (login screen, other dialogs), the dialogs' keys, clicks, and focus return |
| `pwa.test.mjs` | The manifest and icon sizes, `index.html` PWA tags, the service worker run in a `vm` sandbox (install, activate, network first, offline fallback, never `/api`/`/irc`/`/config.json`; push notifications with and without previews, click to focus or open the conversation, resubscribe on `pushsubscriptionchange`), the Forward dialog's test ids, and repo-wide guards: no `innerHTML` |
| `forward.test.mjs` | Forward (`core/forward.js`): the PRIVMSG body (note on one line, or the placeholder), quote ids, which messages can be forwarded, hiding the placeholder, `quoted` normalization (visible, unavailable, deleted, malformed), the card view (loading, unavailable, visible, deleted, sidecar down), targets (joined channels, group DMs, DMs; filter and order) and the chosen target, the `GET /v1/quotes` resolver (batching, ingest-lag retries then unavailable, an older sidecar's 404, failures, reset); the message model (tags, echo, sidecar objects, tag info, edits keep and deletes drop the quote); the menu and sheet entries; through the real controller and fake sidecar: the outgoing line is exactly `@+dsc/quote=<msgid> PRIVMSG <target> :<note or placeholder>` and never carries the quoted text, own echoes and incoming forwards stay loading until the sidecar answers (never guessed), channel tags and DM pages fill the card, and no sidecar hides Forward; the quote card on the mini DOM (author, conversation, time, text, click to jump; the unavailable box is not a button) |
| `permalink.test.mjs` | Message permalinks (`core/permalink.js`): the four hash routes and malformed hashes, building links (a reply links into its thread, the query string dropped), the clipboard API with its textarea fallback, opening a link with fake deps (DM conversation taken from the context response, threads, the JOIN wait, one identical error for missing / forbidden / unknown, only loaded messages without the sidecar), the wait helper, and the hash router (waits until ready, clears the hash, one link at a time). `features.test.mjs` opens links through the real features against the fake sidecar (a DM link copied by alice opens as `@alice` for bob, the fetched context is reused, a 404 is not retried, features stay quiet) |
| `profiles.test.mjs` | Profiles (`core/profiles.js`): field rules like the sidecar (lengths in characters, control and bidi characters, time zone shape), avatar file checks, status emoji (Unicode sequences, `:custom:`, built-in shortcodes), `/status` argument parsing, expiry choices (end of the local day), normalizing profiles, hiding expired statuses, tooltips, presence, time zone lists with and without `Intl.supportedValuesOf`; the store against the fake sidecar: list and lookups by nick, 404 from an older sidecar, rate-limited retries, saves, avatars as blob URLs keyed by `avatar_id` and revoked on replace / remove / sign-out, failed and stale avatar loads, late answers after sign-out, the status-set away (sent, cleared with the status or on expiry, left alone when changed by hand), keeping the current expiry, and every API route. `features.test.mjs` covers loading at sign-in, the reconcile refresh, IRC `AWAY` from a status, sign-out, and an older sidecar; `slash.test.mjs` covers `/status`; `profile-ui.test.mjs` renders message headers (exactly the nick without a display name), avatars, status badges, and the profile card on the mini DOM |
| `broadcast.test.mjs` | "Also send to #channel" (`+dsc/broadcast`): message objects, the timeline marker, the composer label, scheduled replies, Unreads, and the "Remind me about this" menu action |
| `changes.test.mjs` | `core/changes.js`: hint grouping, the per-topic rerunner, and the long-poll loop (cursor, backoff, reset, 404 fallback, pause, stop) |
| `change-feed.test.mjs` | `features.js` with the change feed on the fake sidecar: the cursor before the first loads, per-topic refetches, `X-Dsc-Client` on writes, pause while hidden, sign-out, reset, and an older sidecar's 404 |
| `emoji.test.mjs` | Built-in emoji data, search and recently used, grid keys, `:shortcode:` autocomplete, custom emoji over the sidecar API (including magic-byte rejects), and the blob URL registry (revoked on sign-out) |
| `emoji-picker.test.mjs` | The emoji picker on a fake DOM: search, Enter to pick, recently used, category tabs, keyboard navigation, custom emoji, reaction mode (values over the 32-byte cap not offered), composer autocomplete |
| `emoji-render.test.mjs` | `:name:` in text and reactions rendered as the custom emoji image when known; placeholder while loading; plain text when unknown, failed, or inside code |
| `format_text.test.mjs` | The message formatting parser, XSS strings kept as literal text, flattening for IRC |
| `multiline.test.mjs` | `draft/multiline`: planning, wire lines, reassembly, and the client's send, receive, history, edit, and forward paths against a fake socket |
| `notify-levels.test.mjs` | The alert rule (the sidecar's push decision order), notify levels, thread following, keywords (folding and matching like the sidecar), the settings dialog's body, and the renderers for keywords and Follow actions |
| `previews.test.mjs` | Link previews: normalizing, what shows, the per-account setting, message plumbing, API calls, the menu action, and `features.js` on the fake sidecar (`previews` refetch, images as `blob:` URLs, removal) |
| `reminders.test.mjs` | Reminder presets, the `/remind` parser, item helpers, and the store against the fake sidecar |
| `reminders-ui.test.mjs` | The "Remind me" picker, the Later view's Reminders section, and in-app notices (mini DOM) |
| `rename.test.mjs` | Channel rename: `core/rename.js`, the controller's `RENAME`, `FAIL RENAME`, `FAIL JOIN CHANNEL_RENAMED`, and `470` handling, the stores that rekey (channel memory, drafts, sections, moderation, visits), `/rename`, and `features.js` wiring |
| `typing.test.mjs` | Typing indicators: outbound throttle, pause, and done; inbound expiry, self, and threads; the status line |

`tests/helpers/fakes.mjs` has the fake clock and fake WebSocket.
`tests/helpers/fake-push.mjs` is a fake Notification permission and service
worker registration with a `pushManager`.
`tests/helpers/fake-sidecar.mjs` is an in-memory stand-in for the toight-sidecar
API behind a fake `fetch()`, with bearer checks and per-test route overrides.
The controller and the features layer take the socket factory, fetch, timers,
clock, randomness, and storage as parameters, so the tests are deterministic.

## 2. Coverage gate

```bash
node tools/coverage.mjs             # threshold 90
COVERAGE_MIN=95 node tools/coverage.mjs
```

This runs every `tests/*.test.mjs` with `--experimental-test-coverage` and the
`lcov` reporter (written to `coverage/lcov.info`). It computes line coverage
across every `.js` file under `public/js/core/` and prints a per-file table. A
core file that no test loads counts as 0%. The script exits nonzero when the
tests fail or the total is below the threshold.

## 3. Gateway tests (`unittest`)

```bash
python3 -m unittest discover -s tests -p 'test_*.py' -v
```

They start the gateway on ephemeral ports with a fake WebSocket upstream and a
fake API upstream, and cover:

- static serving, MIME types, HEAD, and 404s
- path traversal (`..`, `%2e%2e`, `%2f`, `%5c`, NUL, symlink escape, dotfiles)
- security headers on every response (CSP with `'self'` only and no inline
  script, `nosniff`, `no-referrer`, frame denial), including early errors
- `/config.json`, including `apiEnabled` (true only with `--api-upstream`,
  unless a client config sets a boolean), and `blob:` allowed in `img-src`
  only
- the API proxy: prefix stripping, header forwarding, 3 MiB bodies, the body
  limit (413), chunked uploads (411), and a missing or down upstream
- the WebSocket proxy: Origin and `irc` subprotocol forwarded unchanged, bytes
  relayed both ways, upstream refusal, bad `Sec-WebSocket-Accept`, an unoffered
  subprotocol, and the optional origin allowlist
- configuration safety: plain `ws://` upstream needs `--allow-plain-upstream`,
  plain HTTP only on loopback, and `wss://` verifies by default
- TLS, when `openssl` is on `PATH`: the gateway terminates TLS; the `wss://`
  upstream is verified against the CA file; a wrong CA or wrong name is refused

## 4. Browser end-to-end (Playwright)

```bash
pip install playwright && python3 -m playwright install chromium
IRCD_BIN=/path/to/target/release/ircd python3 tools/e2e/shell_e2e.py --shots e2e-shots
```

Local mode builds a throwaway world in a temp dir (removed afterwards unless
`--keep` or `KEEP_TMP=1` is set):

- ircd with three listeners: plaintext IRC (used only to seed history), WSS
  (the real path), and plain WS (for the negative check). It uses a self-signed
  cert from `ircd gen-cert`, `[security] require_tls_for_auth = true`, history,
  `event_log`, raised flood limits, and two accounts (`alice`, `bob`) with
  random passwords.
- the gateway with TLS on that cert, and `[websocket] allowed_origins` set to
  the gateway origins
- two extra gateways: HTTPS in front of the plain WS listener, and plain HTTP
  with `allowInsecure: false`

The flow, using two browser contexts (alice and bob):

1. Show the login screen (screenshots at 1280×800 and 390×844); a wrong
   password shows "Sign-in failed".
2. Seed 70 messages into `#general`; sign in both users; `#general` shows the
   latest history.
3. Exchange messages (no duplicates, nothing left pending, safe links).
4. @mention with the suggestion list (keyboard only); highlighted on both sides,
   strongly for the mentioned user.
5. Create a private channel (lock icon), invite bob, bob accepts from the
   invite banner, and they talk.
6. DM from the member list both ways; a DM to an offline nick shows "is not
   online".
7. Away on and off, seen in bob's member list and DM list.
8. Mobile at 390×844: no horizontal overflow; the conversation as a sheet
   with back to the Home list and bottom nav (screenshots), DMs tab, member
   sheet with back, browser back closes the conversation sheet, and the
   manifest, `sw.js`, and icons are served.
9. Reload: back to login, no password in `localStorage`; sign in again and see
   channel history. (With session tickets on the daemon and sidecar, a reload
   signs back in instead; storage then holds only the bearer token.)
10. Scroll to the top to page older history: the first seed message appears,
    all 70 are in order, and the scroll position is kept.
11. Leave the private channel.
12. Negative checks: ircd refuses SASL through the plain-WS path ("Sign-in
    failed"), and over plain HTTP the client refuses before it opens a
    WebSocket.

The run fails on any uncaught page error or console error. The expected
failure sections are excluded. On failure it saves `FAIL-*.png` and prints the
ircd and gateway log tails.

### Against a deployed preview

```bash
CHAT_E2E_USER_A=... CHAT_E2E_PASS_A=... CHAT_E2E_USER_B=... CHAT_E2E_PASS_B=... \
  python3 tools/e2e/shell_e2e.py --url https://chat.example.com --shots shots
```

The same flow runs on a unique `#e2e-<random>` channel. Alice creates it and
bob joins through the Browse dialog. Seeding, history paging, and the
plaintext checks are skipped. The test channels are left at the end. Do not
put these credentials in files in the repository.

## 5. Sidecar features end-to-end

```bash
IRCD_BIN=/path/to/ircd TOIGHT_SIDECAR_BIN=/path/to/toight-sidecar \
  python3 tools/e2e/features_e2e.py --shots e2e-shots [--only 5,6]
```

Local mode starts, in a temp dir, ircd with `[org] enabled = true`, history,
and the event log; `toight-sidecar --config FILE` with `accounts_file` set to
the ircd config, `poll_ms = 50`, and `max_upload_bytes = 200000`; and the
gateway with `--api-upstream`. Accounts are alice, bob, and carol with random
passwords. Org mode requires SASL, so the seeder signs in as carol over the
plaintext listener (`require_tls_for_auth = false` in this throwaway config).
Processes and the temp dir are cleaned up afterwards (`--keep` keeps the dir).

Two browser contexts (A and B) work in a unique `#feat-<random>` channel. The script is split into parts numbered 5 to 9; `--only` takes those numbers:

- **5**: reply in a thread from the toolbar, "N replies" link, live thread
  updates, replies kept out of the timeline; reactions added, seen, and
  toggled; a DM to offline carol from the people picker; a nonexistent DM
  name dropped from the sidebar; after a reload, channels, the DM and its
  history, reply counts, and reactions are back.
- **6**: unread and mention badges while looking elsewhere, the "New
  messages" divider and read on open, Activity items for a mention and a
  thread reply (badge cleared), jumping from them (the reply opens its
  thread), and mark-unread staying put.
- **7**: hints, a `from:` search with highlighted matches, jump and
  highlight, plain 404/400 errors, a thread-reply result opening its thread,
  and (local only) a message 60 lines back loaded via context with "Jump to
  latest".
- **8**: upload by file picker, drag-and-drop, and paste; inline image from a
  `blob:` URL; a file card with download; (local only) a 413 error; the Files
  tab, with delete only for the uploader.
- **9**: inline edit seen live ("(edited)"), no edit/delete for others,
  delete with confirm and placeholder, edits in a thread and a DM, all
  surviving a reload; pin, seen by the other side and in the Pins tab, and
  unpin; save for later, Later list, done toggle, jump, remove.
- Finally, at 390×844: no horizontal overflow, Invite/Leave in the header
  overflow menu, a tap on a message opens the action sheet (react, reply,
  pin, save, mark unread, Copy link, Forward; screenshot; Forward opens its
  dialog without overflow; Copy link closes
  the sheet with a toast), back to the
  Home list and bottom nav, the search sheet and back, the Activity tab.

Screenshots at 1280×800 and 390×844 of thread+reactions, Activity, search,
Files, Pins, and Later. It prints `[e2e] slice N PASS` per part and
`[e2e] PASS` at the end, and exits nonzero on failure (saving
`FAIL-features-*.png`). Uncaught page errors and console errors fail the run,
except 403/404 responses from `/api/` (the bounded ingest-lag retries) and the
deliberate 413.

Against a deployed preview that runs the sidecar:

```bash
CHAT_E2E_USER_A=... CHAT_E2E_PASS_A=... CHAT_E2E_USER_B=... CHAT_E2E_PASS_B=... \
CHAT_E2E_USER_C=... CHAT_E2E_PASS_C=... \
  python3 tools/e2e/features_e2e.py --url https://chat.example.com --shots shots
```

Channel names and message text are unique per run, so reruns on a persistent
server work. The deep-history and 413 checks are skipped remotely. User C is
only a DM target: do not sign in as C elsewhere during the run.

`shell_e2e.py` is meant to keep passing in both modes: locally there is no sidecar
(`apiEnabled: false`), and remotely the features layer avoids 4xx responses
during the shell flow (it checks membership before channel calls and asks
about DMs only for known people).

## 6. Mobile, PWA, and push end-to-end

```bash
IRCD_BIN=/path/to/ircd TOIGHT_SIDECAR_BIN=/path/to/toight-sidecar \
  python3 tools/e2e/slice10_e2e.py --shots e2e-shots
```

Local only. The stack is the same as section 5, plus sidecar `[push]` with
`push_preview = false` and a loopback mock push service
(`allow_insecure_endpoints = true`, test-only). Checks:

- 390×844: Home, DMs, Activity, Later, and Search on the bottom bar; thread
  sheet and message action sheet; composer visible; no horizontal overflow.
  Screenshots at 390×844 and 1280×800.
- `/manifest.webmanifest` is valid; `sw.js` is served; the service worker
  registers (Chromium launched with `--ignore-certificate-errors` so the lab
  self-signed cert does not block the worker script).
- A DM and an @mention enqueue encrypted pushes to the mock; the decrypted
  payload has no `body`; a mock `410` removes the dead subscription.

Mute and do-not-disturb suppression is covered by `slice14_e2e.py` (section 7), not this run.


## 7. Feature end-to-end scripts

Each of these scripts starts its own local stack in a temporary directory (dsc-ircd in org mode, `toight-sidecar`, and the gateway, on ephemeral ports), signs two or more users in with Playwright, and checks one feature area. They are local only (no `--url`).

```bash
IRCD_BIN=/path/to/ircd TOIGHT_SIDECAR_BIN=/path/to/toight-sidecar \
  python3 tools/e2e/<script> --shots e2e-shots
```

All take `--shots DIR`, `--headed`, and `--keep` (keep the temporary directory; `KEEP_TMP=1` does the same). The scripts from `slice15_e2e.py` on share the harness in `tools/e2e/parity_e2e.py`.

| Script | Checks |
|--------|--------|
| `slice11_e2e.py` | Group DMs: create, rename, add a member, reload, and a non-member's `404` |
| `slice12_e2e.py` | Typing indicators, formatting (an XSS string stays literal text), custom emoji in text and reactions, slash commands |
| `slice13_e2e.py` | Session tickets: Stay signed in, reload, reconnect, no password in Web Storage, sign-out revokes; drafts sync; scheduled send delivers |
| `slice14_e2e.py` | `@channel` and `@here`, mute, do-not-disturb, and desktop notification gating |
| `slice15_e2e.py` | Unreads and Catch Up, the Threads view, the quick switcher and shortcuts, sidebar sections |
| `slice16_e2e.py` | Permalinks, forwarding (no leak to a third user), bookmarks, `has:` search |
| `slice17_e2e.py` | Moderation: offline kick, operators, bans, topic and description, archive and unarchive |
| `slice18_e2e.py` | Profiles, avatars, and custom status |
| `slice19_e2e.py` | Notification settings, keyword alerts, following threads, and the Android delivery setting; checks both in-page notifications and decrypted Web Push from a mock push service |
| `slice20_e2e.py` | Long and multi-paragraph messages stay one message (needs `batch` and `draft/multiline`), in channels, DMs, threads, and edits; search; the 16,384-byte limit |
| `slice21_e2e.py` | Live updates through the change feed, reminders, broadcast thread replies, link previews (against a local test site, with `[link_previews] allow_private = true`) |
| `slice22_e2e.py` | Channel rename: who may rename, live follow in both browsers, history, bookmarks, mutes, and drafts kept, old names and links |

Most scripts also take screenshots at desktop and mobile sizes into `--shots`.
