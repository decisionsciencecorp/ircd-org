# Web client internals

How the browser client in `web/public/` is organized: modules, state, the IRC controller, the sidecar API client, UI conventions, and the service worker. For tests see [web/docs/TESTING.md](../../web/docs/TESTING.md). For what users see, see the [user guide](../user/README.md).

## Contents

- [Principles](#principles)
- [Startup](#startup)
- [Layers](#layers)
- [Module map](#module-map)
- [State](#state)
- [IRC controller](#irc-controller)
- [Sidecar API client](#sidecar-api-client)
- [Features layer](#features-layer)
- [UI conventions](#ui-conventions)
- [Service worker and PWA](#service-worker-and-pwa)
- [Runtime config](#runtime-config)
- [Changing the shell file list](#changing-the-shell-file-list)

## Principles

- **No build step, no dependencies.** Plain ES modules loaded by the browser from `index.html` (`<script type="module" src="/js/ui/app.js">`). Node is used only to run tests. `package.json` has scripts and no dependencies.
- **Logic without DOM.** `js/core/` holds pure modules that run under `node:test`. `js/ui/` renders and wires events.
- **Inject side effects.** The controller and features layer take the socket factory, `fetch`, timers, clock, randomness, and storage as parameters, so tests are deterministic.
- **Text only.** Nothing builds HTML from strings. A test fails the build if `innerHTML` appears.
- **Strict CSP compatible.** No inline scripts or styles, no `eval`.

## Startup

`js/ui/app.js` `main()`:

1. Draw icons, then fetch `/config.json` (`cache: 'no-store'`). If it is missing or invalid, use the defaults, which leave sidecar features off.
2. Create the IRC controller (`core/client.js`) with a real `WebSocket` factory and safe storage.
3. Create the sidecar API client (`core/api.js`) when `apiEnabled` is true, and the features layer (`core/features.js`), which stays off without an API client.
4. Subscribe to state changes and re-render once per animation frame.
5. Resume a stored session (ticket mode) or show the login form.
6. Register the service worker (`ui/mobile-shell.js`, scope `/`).

## Layers

```
ui/app.js, ui/*.js           DOM: render state, forward user intent
        │ subscribe / call
core/features.js             Sidecar-backed features on top of the controller
        │                        │
core/client.js               core/api.js, core/changes.js
IRC over WebSocket           HTTP to the sidecar, change feed long poll
        │
core/state.js (reducer)      One state object, mutated by actions
```

The IRC connection is the source of live events. The features layer listens to the controller, calls the sidecar, and writes results back with `client.apply(action)`. With `apiEnabled` false, or with the sidecar down, every feature degrades to the plain IRC shell.

## Module map

### `js/core/` (no DOM)

| Module | Responsibility |
|--------|----------------|
| `irc.js` | IRC line parsing and serialization, IRCv3 tag escaping, ISUPPORT, ASCII casefolding |
| `caps.js` | Capabilities the client wants and how it picks them |
| `sasl.js` | SASL PLAIN payload and 400-byte chunking |
| `pacer.js` | Outbound pacing, kept under dsc-ircd's flood limit (`sendLimit` lines per 10 s) |
| `client.js` | The controller: WebSocket, registration, SASL, reconnect with backoff, joins, sending, history, typing, renames; feeds the reducer |
| `state.js` | State shape and reducer |
| `messages.js` | Per-conversation message log, msgid de-duplication, echo reconciliation |
| `history.js` | `CHATHISTORY` request queue |
| `multiline.js` | `draft/multiline` batches |
| `meta.js` | Threads, reactions, edits, deletes, pins, files: tag readers and sidecar merges |
| `text.js` | Outgoing sanitizing and splitting; incoming links and mentions; broadcast words |
| `format.js`, `format_text.js` | Times and grouping; message formatting parser (bold, italic, code, quotes, lists) |
| `config.js` | `/config.json` normalization and URL policy (`wss:` only unless `allowInsecure`) |
| `storage.js` | Remembered channels per account |
| `api.js` | Sidecar HTTP client |
| `changes.js` | Change feed long poll |
| `features.js` | Every sidecar-backed feature (see below) |
| `drafts.js` | Drafts in Web Storage, synced to the sidecar |
| `triage.js` | Unreads (with Catch Up) and Threads views |
| `scheduled.js`, `reminders.js` | Scheduled send and reminders stores and time helpers |
| `notify-prefs.js` | Mutes, do-not-disturb, notify levels, keywords, the alert rule for in-page notifications |
| `push.js` | Web Push subscription for the signed-in account |
| `calls.js` | 1:1 audio calls: feature detection, microphone, `RTCPeerConnection`, signal long poll, ringing and ended texts (see "Calls" below) |
| `sections.js` | Custom sidebar sections |
| `bookmarks.js`, `forward.js`, `permalink.js` | Bookmarks, forwarding and quote cards, message links (hash routes) |
| `moderation.js`, `rename.js` | Kick, ban, operator actions, channel settings, archived channels; channel rename |
| `profiles.js` | Profiles, avatars, custom status |
| `previews.js` | Link previews and the per-account setting |
| `emoji.js` | Built-in emoji, shortcodes, recent emoji, custom emoji registry |
| `files.js`, `search.js` | File helpers and blob-URL cache; search hints and highlighting |
| `slash.js` | Slash commands |
| `switcher.js` | Quick switcher and shortcut logic |
| `typing.js` | Typing indicators |
| `mobile.js` | Mobile shell decisions (tabs, sheets, viewport, connection banner) |

### `js/ui/` (DOM)

| Module | Responsibility |
|--------|----------------|
| `app.js` | Entry point. Wires controller and features to the DOM; renders state |
| `dom.js` | `h()` element helper; text via `textContent` only |
| `icons.js` | Inline SVG icons built with `createElementNS` |
| `messages-view.js` | Message list rendering |
| `composer.js` | Composer: Enter, Shift+Enter, `@` suggestions |
| `panels.js` | Activity, Later, Drafts & sent, search results, Files and Pins tabs |
| `emoji-picker.js` | Emoji picker |
| `profile-ui.js` | Avatars, status badges, profile card, profile and status dialogs |
| `notify-settings.js` | Notification settings dialog |
| `calls-ui.js` | Ringing banner, call bar, the DM line of a call, the ring sound |
| `schedule-dialog.js`, `remind-dialog.js` | Time pickers |
| `switcher.js` | Quick switcher and shortcuts dialogs |
| `mobile-shell.js` | Bottom nav, action sheet, viewport tracking, back-button sync, service worker registration |

Static markup for dialogs lives in `index.html`; styles in `css/app.css`.

## State

`core/state.js` exports `createState()` and `reduce(state, action)`. The reducer mutates the state in place and bumps `state.rev`. Main fields:

| Field | Holds |
|-------|-------|
| `connection` | `status` (`idle`, `connecting`, `authenticating`, `registering`, `ready`, `reconnecting`, `failed`), `error`, `retryInMs` |
| `self` | Own nick, account, away state |
| `caps`, `isupport` | What the server negotiated and advertised |
| `users` | Known users by casefolded nick |
| `conversations` | Channels and DMs by key, each with its message log |
| `activeKey` | The open conversation |
| `side` | Sidecar-backed state, owned by `features.js`: status (`off`, `connecting`, `ok`, `down`), people, group DMs, groups, unread, Activity, and the rest |
| `typing` | Who is typing where; never persisted |

The UI subscribes with `client.subscribe(fn)` and schedules one render per animation frame on each change.

## IRC controller

`core/client.js` `createClient({config, location, createSocket, storage, …})`:

- Resolves `ircUrl` against the page (`resolveIrcUrl`) and refuses to send credentials over `ws:` unless `allowInsecure` is true.
- Registers with `CAP LS 302`, requests only advertised capabilities, authenticates with SASL PLAIN, and ends with `CAP END`.
- Keeps credentials in its closure only. In ticket mode the ticket is dropped once sent, and each reconnect asks for a fresh one.
- Reconnects with backoff (1 s up to 30 s) after an unexpected drop. A 30 s registration timeout applies.
- Joins default channels and remembered channels after sign-in.
- Paces output through `pacer.js`, with chat messages ahead of background queries.
- Sends long or multi-line text as one `draft/multiline` batch when offered; otherwise splits it into lines.

## Sidecar API client

`core/api.js` `createApi({baseUrl, fetch, setTimeout, sessionStorage, localStorage})` returns one method per sidecar route.

- **Auth.** Adds `Authorization: Bearer` to every call. In password mode a `401` signs in again once, shared by concurrent calls. In ticket mode a `401` ends the session.
- **Ingest lag.** `retrying()` retries reads that may race ingest (`403` / `404` by default) after 150, 300, 600, 1200, and 2400 ms.
- **Chunking.** Channel tag lookups are split into chunks of 100 msgids.
- **Blobs.** Files, avatars, custom emoji, and preview images are fetched with the token and shown as `blob:` URLs.
- **Change feed id.** Once the change feed runs, writes carry `X-Dsc-Client` so the tab does not refetch its own changes.
- **Errors.** `ApiError` carries `status` and the sidecar's `error` text; `errorText()` turns it into a user message.

`core/changes.js` runs one long poll to `GET /v1/changes` while signed in, paused while the page is hidden, and retries after 1, 2, 5, 15, then 30 s on errors. On `reset` it asks the features layer to reload everything.

## Features layer

`core/features.js` `createFeatures(...)` holds every sidecar-backed feature. On each sidecar session start it loads people, channels, DMs, group DMs, unread counts, preferences, mutes, notify levels, follows, sections, drafts, profiles, emoji, groups, channel details, and more. It then keeps them current from three sources:

1. Live IRC events from the controller (messages, joins, modes, renames).
2. Change feed hints.
3. A reconcile poll every 15 s and an unread poll every 30 s, as a fallback.

Each feature checks whether the sidecar offers it. An older sidecar that answers `404` for a route leaves that feature hidden instead of failing.

## UI conventions

- Build nodes with `h()` from `ui/dom.js` or `document.createElement`; set text with `textContent`. Never assign `innerHTML`.
- Links are limited to `http:` and `https:` and open with `rel="noopener noreferrer"`. Bookmark URLs are checked again before rendering.
- Icons are inline SVG from `ui/icons.js`. Emoji are content, not controls.
- Keep decisions in `core/` and test them there; `ui/` should only draw what `core/` returns.
- Mobile layout applies at 768 px wide and below, and on touch screens without hover for the action sheet. Decisions are in `core/mobile.js`.
- Elements that tests use carry `data-testid` attributes.

## Calls

1:1 audio from a DM, when the sidecar has `[calls]` (operator setup: [calls.md](calls.md)).

- `core/calls.js` owns the call; `ui/calls-ui.js` draws it. `app.js` passes in `navigator.mediaDevices.getUserMedia`, `RTCPeerConnection`, and `client.sendCallLine`.
- Feature detection: `GET /v1/calls/config` once per sign-in. `404` hides the **Call** button in the DM header. A browser without `getUserMedia` or `RTCPeerConnection` (many in-app browsers) gets "Open Toight in your browser or the Toight app to make calls."
- Start: the microphone first (`{audio: true, video: false}`), so a refusal never rings anyone; then `POST /v1/calls`; then the signal long poll. The caller sends one DM line over its own IRC connection, `@+dsc/call=<id> PRIVMSG <peer> :started a call in Toight`, only for a call it created. Call setup (offers, answers, ICE candidates) goes only through `/v1/calls/{id}/signal`, never over IRC.
- The caller offers once the call is active; the callee answers. Candidates trickle; ones that arrive before the remote description wait. `iceServers` are exactly what the sidecar returned (the operator's TURN); there is no public STUN default.
- ICE `disconnected`: "Reconnecting…", and the caller restarts ICE with a new offer. `failed` before ever connecting: leave with `reason: "failed"` ("Couldn't connect the call…"); after connecting: one more restart, then the sidecar ends the call when a leg stops polling.
- Incoming: the account-scoped `calls` change hint refreshes `GET /v1/calls`. A ringing incoming call not held by this tab shows the ringing banner (Answer, Decline), changes the tab title, and plays a soft ring if the browser allows audio. It never takes focus from the composer. If another device of the account answers, the banner goes and "Answered on another device" shows briefly.
- The call bar (peer, "Calling…" / timer, Mute, Hang up) sits above the app and stays while the person moves around. Remote audio plays in `<audio id="call-audio">`.
- The DM line: a message with `+dsc/call` renders from `GET /v1/calls/{id}` (cached; live calls refetched on a `calls` hint): "Call · 12 min", "Missed call", "Declined", "Call failed". When the call cannot be read (calls off, or `404`), the plain text shows, as in IRC clients.
- Activity: a `missed_call` item reads "Missed call from <caller>".
- Sign-out hangs up and forgets every call.
- Tests: `tests/calls.test.mjs` (fake `RTCPeerConnection`, microphone, sidecar, clock), `tests/calls-ui.test.mjs` (mini DOM).

## Service worker and PWA

`public/sw.js` is a classic script (not a module) with scope `/`. It must be served from the site root.

- **Caching.** On install it caches the files listed in `SHELL` into `toight-shell-v1`. Fetches for those paths are network first, falling back to the cache when offline. Every other request, including `/api`, `/irc`, `/config.json`, and files, goes straight to the network. On activate it deletes other caches whose names start with `toight-shell-`.
- **Push.** It turns the sidecar's push payload into a notification. Kinds: `dm`, `mention`, `reply`, `message`, `reminder`. Without a text preview it uses fixed text per kind.
- **Clicks.** A click focuses an open window and opens the message there, or opens `/?conv=<conv>#/c/<conv>/m/<msgid>` (`#/c/<conv>/t/<root>/m/<msgid>` for a thread reply). A reminder without a message opens `/?view=later`.
- **Subscription changes.** On `pushsubscriptionchange` it tells open windows to register the new subscription, because only the page holds the bearer token.

`manifest.webmanifest` declares the standalone app, its name, colors, and icons in `public/icons/`. `web/tools/make-icons.mjs` redraws the PNG icons.

Service workers need HTTPS (or `localhost`).

## Runtime config

`/config.json` keys, validated by `normalizeConfig()` in `core/config.js`. Full reference: [configuration.md](configuration.md#web-client-configjson).

## Changing the shell file list

When you add, rename, or remove a file under `public/` that the app loads at startup, update `SHELL` in `public/sw.js`. `tests/pwa.test.mjs` fails when a listed file is missing. If you change caching behavior, bump the cache name (`CACHE`) so old caches are removed on activate.
