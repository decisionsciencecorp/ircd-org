# Known limitations

Current limits of Toight, as of this version. Each one follows from the code or from dsc-ircd's behavior; none is a promise of future work.

## Accounts and sign-in

- **Accounts are config entries.** They live in dsc-ircd's `[[accounts]]`, with each password stored as an Argon2id hash or as legacy plaintext. There is no sign-up, password change, password reset, admin UI, or external identity provider (LDAP, OIDC, SSO).
- **Account changes need restarts** of dsc-ircd and the sidecar. Restarting dsc-ircd disconnects everyone.
- **Several connections can share one account.** In org mode a second sign-in of the same account no longer disconnects the first. A laptop and a phone can stay signed in together. Messages reach every live connection. `QUIT` is sent to peers only when the last connection of that account leaves.
- **Scheduled send uses its own connection.** Each delivery signs in as the author beside the author's other devices. Nobody is disconnected.
- **Changing a password does not end existing sidecar sessions.** See [auth.md](auth.md#sign-out-and-revocation).
- **Without session tickets, a reload means signing in again.**

## History and storage

- **Channel scrollback is bounded by dsc-ircd.** Scrolling up in a channel pages through dsc-ircd's `CHATHISTORY`, which keeps `[history] max_per_channel` rows (default 1000). The sidecar keeps every channel message, so search, message links, and jumps can still open older messages with their surrounding context.
- **Nothing is pruned from the sidecar.** Messages, uploads, and the event log grow without limit. There are no retention policies, and no export tool.
- **Deletes leave the event log unchanged.** Deleting a message clears it in the sidecar. In org mode, the author's channel delete blanks dsc-ircd's history row, and scrollback shows `[message deleted]`. The original record stays in the append-only event log.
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
