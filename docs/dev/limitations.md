# Known limitations

Current limits of Toight, as of this version. Each one follows from the code or from dsc-ircd's behavior; none is a promise of future work.

## Accounts and sign-in

- **Accounts are config entries.** They live in dsc-ircd's `[[accounts]]` with plaintext passwords. There is no sign-up, password change, password reset, admin UI, or external identity provider (LDAP, OIDC, SSO).
- **Account changes need restarts** of dsc-ircd and the sidecar. Restarting dsc-ircd disconnects everyone.
- **One IRC connection per account.** dsc-ircd in org mode keeps one connection per account and disconnects the older one when the account signs in again. The web client reconnects after an unexpected disconnect, so two clients open at the same time on one account (two browsers, or a browser and the Android app) keep replacing each other's connection. Keep one client open per account at a time.
- **Scheduled send borrows the author's connection.** Each delivery signs in as the author, which briefly replaces the author's own connection.
- **Changing a password does not end existing sidecar sessions.** See [auth.md](auth.md#sign-out-and-revocation).
- **Without session tickets, a reload means signing in again.**

## History and storage

- **Channel scrollback is bounded by dsc-ircd.** Scrolling up in a channel pages through dsc-ircd's `CHATHISTORY`, which keeps `[history] max_per_channel` rows (default 1000). The sidecar keeps every channel message, so search, message links, and jumps can still open older messages with their surrounding context.
- **Retention covers messages only, and does not erase.** `[retention] messages_days` removes old messages from the sidecar (and dsc-ircd's `[history] max_age_days` from channel history). Uploads are never expired, and the event log is never rewritten: it keeps every expired line until the operator archives it. Freed database pages keep old bytes until reused or vacuumed. There are no per-channel windows, exemptions, or legal hold, and no export tool. Without `[retention]`, nothing is pruned.
- **A thread whose root expired shows as missing.** Its surviving replies stay replies and are found by search, links, and Activity, but the thread view answers `404` until they expire too.
- **Deletes are soft at the source.** Deleting a message clears it in the sidecar, but the original stays in the event log and in dsc-ircd's channel history.
- **Messages from before the event log was enabled** are not in the sidecar.
- **Only messages between two signed-in accounts are stored as DMs.** A nick message where either side has no SASL account is not stored.
- **One sidecar per event log.** The change feed and sessions live in the process; running two sidecars against one database is not supported.
- **The event log has no rotation in dsc-ircd.** Rotation is a manual, stop-the-daemon procedure ([operations.md](operations.md#event-log-growth)).
- **Schema downgrades are not supported.**

## Features

- **`@here` notifies every member**, like `@channel`. Presence is not tracked for it.
- **Typing indicators are live only** and never stored.
- **Link previews** cover at most three links per message, only public hosts on ports 80 and 443, and only messages that were fresh when ingested.
- **Pushes and previews are skipped for replayed history** (messages more than 10 minutes old when ingested).
- **User group management** over the API is limited to accounts in `group_admins`; IRC channel operators get no extra rights there.
- **Group DMs** hold 3 to 9 people (the creator plus 2 to 8 others).
- **No voice, video, or screen sharing.**
- **No end-to-end encryption.**
- **No native desktop or iOS app.** iOS users can install the PWA where the browser supports it.

## Web client

- **Needs a modern browser** with ES modules. Web Push needs HTTPS, a service worker, and the Push API.
- **Edits need org mode.** Without it, an edit replays as a separate message after a reload.
- **Feature detection by `404`.** Against an older sidecar, routes it lacks are hidden, not emulated.

## Android app

- **File downloads** do not work inside the app; it suggests opening a browser. Inline images display.
- **Push needs a WebView with `WEB_MESSAGE_LISTENER`** (Chrome 84-class or later). Older WebViews get chat without push.
- **The app shows every push it receives.** Muting and do-not-disturb are applied by the sidecar before sending.
- **No user-installed CAs.** The origin needs a certificate the device's system store trusts.
- **No release signing setup** in the repository; operators sign their own builds.

## Operations

- **No metrics endpoint.** `/health` reports only that the HTTP server answers.
- **No access log** in the sidecar.
- **Unknown top-level config keys are ignored silently.**
