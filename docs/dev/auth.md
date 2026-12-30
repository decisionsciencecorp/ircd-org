# Authentication and sessions

Toight has one set of accounts: the `[[accounts]]` entries in the dsc-ircd config. Two services check them: dsc-ircd (SASL PLAIN on the IRC connection) and the sidecar (`POST /v1/session` on the HTTP API). This page describes both, how they connect through session tickets, and what the browser stores.

## Contents

- [Accounts](#accounts)
- [Two sign-in modes](#two-sign-in-modes)
- [Password mode](#password-mode)
- [Ticket mode](#ticket-mode)
- [Bearer sessions on the sidecar](#bearer-sessions-on-the-sidecar)
- [Session tickets](#session-tickets)
- [What the browser stores](#what-the-browser-stores)
- [Sign-out and revocation](#sign-out-and-revocation)
- [Login rate limits](#login-rate-limits)
- [The Android app](#the-android-app)

## Accounts

- Accounts live in the dsc-ircd config as `[[accounts]]` with `name` and `password`. The `password` is either an Argon2id PHC string (`$argon2id$...`) or a legacy plaintext password. Protect the file either way (`0600`, owned by the daemon's user): a hash can still be guessed offline.
- The sidecar reads the same entries from `accounts_file`. It may point at the dsc-ircd config itself: every other key in that file is ignored. The sidecar warns at startup if the file is readable by group or others.
- Both read the list only at startup. After adding, removing, or changing an account, restart dsc-ircd and then the sidecar.
- Names compare ASCII case-insensitively in both services. In org mode dsc-ircd requires every account name to be a valid nick, and the signed-in nick must equal the account name.
- The sidecar compares the password against every plaintext entry in constant time, so the time taken does not reveal which account matched. Argon2id runs only for the entry whose name matches; when no hashed entry matches, the sidecar still runs one Argon2id check so an unknown name takes about as long as a known one.

There is no self-service sign-up, password change, or password reset. An operator edits the config. See [operations.md](operations.md#accounts).

## Two sign-in modes

| | Password mode | Ticket mode |
|---|---|---|
| Turned on by | Default | `session_secret_file` set on **both** dsc-ircd (`[org]`) and the sidecar |
| IRC SASL uses | The password | A short-lived ticket minted by the sidecar |
| Password kept by the page | In memory, for the life of the page | Dropped as soon as the sidecar answers the login |
| After a reload | Login screen | Signed back in |
| "Stay signed in" | No effect | Keeps the bearer token in `localStorage` |

Set the secret on both services or on neither. If only the sidecar has it, the page receives tickets that dsc-ircd rejects, and every reconnect falls back to the login screen.

## Password mode

1. The user enters account and password.
2. The page calls `POST /v1/session` with both (when `apiEnabled` is true) and keeps the bearer token in memory.
3. The page signs in to IRC with SASL PLAIN using the password.
4. The password stays in a closure in memory, so that a `401` from the sidecar (expired token) can sign in again once, and an IRC reconnect can authenticate again.
5. Nothing is written to Web Storage except non-secret data (remembered channels, drafts, recent emoji).

A reload loses the in-memory state, so the user signs in again.

## Ticket mode

1. The user enters account and password, and optionally checks **Stay signed in**.
2. `POST /v1/session` with `{"account", "password", "remember"}` returns `token`, `account`, `expires_in`, and also `irc_ticket` and `irc_ticket_expires_in`.
3. The page drops the password, stores `{v, token, account}` under the key `toight.session` (in `sessionStorage`, or in `localStorage` with **Stay signed in**), and signs in to IRC with the ticket as the SASL password.
4. On every IRC reconnect and every page load, the page trades the stored token for a fresh ticket with `POST /v1/session/irc-ticket`.
5. If that call answers `401` (expired or revoked token) or `404` (tickets turned off), the page clears storage and shows the login screen.

## Bearer sessions on the sidecar

| Property | Value |
|----------|-------|
| Token | 32 random bytes, hex encoded (64 characters) |
| Sent as | `Authorization: Bearer <token>` on every request. Never in a URL, never as a cookie. |
| Stored server side as | SHA-256 of the token. The raw token is never kept or logged. |
| Lifetime | `session_ttl_secs` (default 3600). With `remember: true`, `remember_ttl_secs` (default 30 days, never shorter than `session_ttl_secs`). |
| Renewal | Sliding. When less than half the lifetime is left, a successful request extends it by a full lifetime. |
| Across sidecar restarts | Lost by default. With `persist_sessions = true`, token hashes, accounts, and expiry times are stored in the `sessions` table and reloaded at startup. With it off, any stored rows are deleted at startup. |
| Capacity | At most 10,000 live sessions in memory. A login beyond that answers `503 too many sessions`. |

A sidecar session is independent of the IRC connection. An expired bearer token does not disconnect IRC; the page's next API call gets `401` and the page signs in again (password mode) or returns to the login screen (ticket mode).

## Session tickets

The ticket format belongs to dsc-ircd: [protocol.md, "Session tickets"](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/protocol.md#session-tickets). In short:

```text
dsc-t1.<account>.<exp_unix>.<sig>
```

`<sig>` is hex HMAC-SHA256 keyed with the exact bytes of the secret file, over `account 0x00 exp_unix`, followed by `0x00 nonce` when a nonce file exists.

On the sidecar side:

- `session_secret_file` must name the same file as dsc-ircd's `[org] session_secret_file`. The sidecar must run as the same Unix user to read it.
- The file must be a regular file with no group or other permission bits and hold at least 32 bytes. The sidecar refuses to start otherwise. It never creates or chmods the file.
- An optional nonce file sits beside it: `<secret>.nonce`, also `0600`, trimmed, not empty. Both services read it only at startup.
- A ticket expires after `irc_ticket_ttl_secs` (default 300, at most 3600), or when the bearer session expires, whichever comes first. It is needed only until SASL completes.
- An account name that cannot appear in a ticket (one containing `.`, whitespace, or control characters) gets no ticket at login, and `POST /v1/session/irc-ticket` answers `409`.
- The scheduled-send worker mints its own two-minute tickets to post as the author. See [sidecar.md](sidecar.md#background-workers).

Creating the secret: see [INSTALL.md](../INSTALL.md#reload-safe-sign-in-optional).

## What the browser stores

| Key | Storage | Contents | When |
|-----|---------|----------|------|
| `toight.session` | `sessionStorage`, or `localStorage` with Stay signed in | `{v, token, account}` | Ticket mode only |
| `toight:v1:channels:<account>` | `localStorage` | Channels the account joined, to rejoin on sign-in (at most 100) | Always |
| `toight.drafts.<account>…` | `localStorage` | Composer drafts not yet synced to the sidecar, and pending deletes | Always |
| `toight.emoji-recent` | `localStorage` | Recently used emoji values | Always |
| Cache `toight-shell-v1` | Cache Storage | The app shell files (HTML, CSS, JS, icons) | When the service worker is installed |

The password and IRC tickets are never written to storage. Files, avatars, and custom emoji are fetched with the bearer token and shown through `blob:` URLs that are revoked on sign-out.

## Sign-out and revocation

| Action | Effect |
|--------|--------|
| User signs out | The page deletes its push subscription, calls `DELETE /v1/session` (the token is revoked at once, in memory and in the database), clears `toight.session`, and closes the IRC connection. |
| Bearer token expires | The next API call answers `401`. |
| Sidecar restarts without `persist_sessions` | Every bearer token is gone. Pages in ticket mode return to the login screen on their next reconnect or reload. |
| Revoke every IRC ticket | Write a new value to `<secret>.nonce` (`0600`) and restart dsc-ircd and the sidecar. Outstanding tickets stop working. Bearer tokens stay valid and mint tickets with the new nonce. |
| Revoke every bearer token | Restart the sidecar with `persist_sessions = false`, or stop it and delete the rows of the `sessions` table. |
| Revoke one person's access | Remove or change their `[[accounts]]` entry and restart dsc-ircd and the sidecar. A changed password does not end existing bearer sessions on its own; with `persist_sessions = true`, delete that account's rows from `sessions` while the sidecar is stopped. |

There is no route that lists or revokes another account's sessions.

## Login rate limits

Failed `POST /v1/session` attempts are counted in a 60-second window:

| Limit | Value |
|-------|-------|
| Failures per account name | 5 |
| Failures across all names | 100 |

Over either limit the sidecar answers `429 {"error": "too many failed logins; try later"}` until the window passes. A wrong account or password answers `401 {"error": "invalid credentials"}`. dsc-ircd has its own rules for SASL failures and connection floods.

## The Android app

The app is the web client in a WebView, so sign-in works exactly as above. The bearer token lives in the WebView's DOM storage. The app itself stores no account data, and its config file holds no credentials. See [android.md](android.md).
