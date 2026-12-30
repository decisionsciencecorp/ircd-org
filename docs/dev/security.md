# Security model

What Toight protects, against whom, how, and where it relies on the operator. To report a vulnerability, see [SECURITY.md](../../SECURITY.md).

## Contents

- [Scope and trust](#scope-and-trust)
- [Secrets and where they live](#secrets-and-where-they-live)
- [Transport](#transport)
- [Authentication](#authentication)
- [Authorization](#authorization)
- [Data at rest](#data-at-rest)
- [Browser client](#browser-client)
- [Uploads and served content](#uploads-and-served-content)
- [Outbound requests](#outbound-requests)
- [Web Push privacy](#web-push-privacy)
- [Calls](#calls)
- [Android app](#android-app)
- [What Toight does not protect against](#what-toight-does-not-protect-against)
- [Operator checklist](#operator-checklist)

## Scope and trust

Toight is chat for a closed group of accounts that one operator configures. The model assumes:

- **The operator and the server host are trusted.** Anyone with the dsc-ircd user's access on the host can read every message, every DM, every password, and every secret.
- **Signed-in users are trusted to use their own account**, not anyone else's. Each user can read what their account can see and nothing more.
- **The network is not trusted.** Everything that leaves the host should travel over TLS.
- **Other websites are not trusted.** The client is built to resist cross-site scripting and clickjacking, and the sidecar allows cross-origin calls from at most one configured origin.

There is no end-to-end encryption between users. Messages are readable on the server.

## Secrets and where they live

| Secret | Location | Protection |
|--------|----------|------------|
| Account passwords | dsc-ircd config `[[accounts]]`, plaintext; the sidecar's `accounts_file` (often the same file) | File mode `0600`. dsc-ircd does not hash them. The sidecar warns if the accounts file is readable by group or others. |
| Session ticket secret | `session_secret_file` (+ `.nonce`) | Both services refuse a file with group or other permission bits. Never commit it or copy it into a config. |
| Bearer tokens | Browser memory, plus Web Storage in ticket mode | 256-bit random. Only their SHA-256 is kept server side. Revocable. |
| IRC tickets | In flight only | Short lifetime (default 5 min), never stored. |
| VAPID private key | `[push] vapid_key_file` | Created `0600`; a looser existing file is refused. |
| TURN shared secret | `[calls] turn_secret_file`, and a copy in coturn's config | The sidecar refuses a file with group or other permission bits and never accepts the secret inline in its config. coturn's copy: `root:turnserver`, `0640`. |
| TURN credentials | Handed to the two parties of a call | HMAC of the secret, valid for `turn_credential_ttl_secs` (default 8 h), never stored or logged. |
| TLS keys | dsc-ircd and the TLS terminator | dsc-ircd refuses key files readable by group or others. |

Passwords, tokens, tickets, the ticket secret, push endpoint URLs, the TURN secret and credentials, and call signaling (SDP and ICE candidates) are never logged by the sidecar. The gateway never logs query strings.

## Transport

- **Browser to dsc-ircd:** IRC over WSS. The client refuses to send credentials over `ws:` unless `allowInsecure` is `true`. Set dsc-ircd's `require_tls_for_auth = true` (or `production = true`) so the server also refuses SASL on a plaintext connection.
- **Browser to the sidecar:** HTTPS through a TLS terminator. The sidecar itself speaks plain HTTP and binds loopback by default.
- **Gateway to dsc-ircd:** WSS, verified against the system CAs or a pinned CA file. `ws://` needs an explicit lab flag.
- **Sidecar scheduled-send worker to dsc-ircd:** TLS (`ircs://`) or WSS, verified against public web roots plus an optional CA file. Plaintext is allowed only on loopback with an explicit test flag.
- **Call audio:** WebRTC media between the two browsers, encrypted with DTLS-SRTP. When it goes through TURN, coturn relays the encrypted packets and cannot decrypt them. Signaling (SDP and ICE candidates) goes through the sidecar over HTTPS. See [Calls](#calls).
- **Android app:** HTTPS only, system CAs only, no cleartext, no user-installed CAs.
- **Origin checks:** dsc-ircd checks the WebSocket `Origin` against `allowed_origins` (an empty list denies every browser). The gateway forwards `Origin` unchanged and can add its own allowlist. The sidecar's CORS allows one exact origin and never `*`.

## Authentication

Covered in [auth.md](auth.md). Summary:

- Both services check the same account list. The sidecar compares passwords in constant time across all entries.
- Failed sidecar logins are rate limited (5 per account name and 100 overall per minute).
- Bearer tokens are sent only in the `Authorization` header, never in URLs or cookies, so there is no cookie-based CSRF surface.
- Tickets are HMAC-signed, short-lived, and bound to one account. Revocation of all tickets is a nonce change and a restart.

## Authorization

Every sidecar route except `/health` and login needs a bearer token. Access is decided per account at request time, never per nick:

- A DM is visible only to its two accounts.
- Channel content (messages, threads, reactions, files, pins, bookmarks, search hits, Activity items, forwarded quotes) is visible only to current members, as recorded from dsc-ircd's `JOIN`, `PART`, and `KICK` records. Leaving a channel ends access to its history at once.
- Personal data (drafts, saves, scheduled messages, reminders, preferences, mutes, sections, push subscriptions) is visible only to its owner.
- A resource the caller may not see answers `404`, the same as a missing one.
- Edits and deletes apply only to the author's own messages; channel descriptions and removing someone else's bookmark need channel operator status from org-mode records; user group management needs `group_admins`.
- A forwarded message carries only the source `msgid` on the wire. Each reader gets the quoted content only if they can see the source conversation at that moment. Search, Activity, and push read only the forwarding message's own text.
- Archived channels refuse sidecar writes as well as IRC writes.
- Operator status is taken only from the server-set `dsc/op` tag and `OP` / `DEOP` records. Client-settable tags are never trusted for authorization.

Details per resource: [sidecar.md](sidecar.md#authorization).

## Data at rest

| Data | Where | Mode |
|------|-------|------|
| Event log (all messages, including DMs) | dsc-ircd data directory | `0600`, directory `0700`; dsc-ircd refuses looser |
| Sidecar database (all messages, DMs, personal data) | `db` | `0600`, directory forced to `0700` |
| Call records (who called whom, when, how long, how it ended) | `calls` table in `db` | As the database. No audio, SDP, or ICE candidates are stored. |
| Uploads, emoji, avatars | Their directories | Directories `0700`, files `0600`, stored under random ids |

Nothing is encrypted at rest by Toight. Use disk encryption if the threat model needs it, and encrypt backups.

The sidecar keeps every message it has read for as long as the database exists. A delete (`+dsc/delete`) clears the text in the sidecar and removes the message's search entry, reactions, pins, saves, Activity items, file link, quote, and previews. It does not remove the original record from the event log, or channel history from dsc-ircd's own history store.

## Browser client

- No inline scripts or styles; compatible with a strict CSP. The gateway sends one (see [gateway.md](gateway.md#security-headers)).
- Message text is rendered with `textContent`. Formatting is parsed into nodes, never into HTML strings. A test fails on any `innerHTML` in the client.
- Links are limited to `http:` and `https:` and open with `rel="noopener noreferrer"`. Bookmark URLs are validated by the sidecar and checked again before rendering.
- Files, avatars, and custom emoji are fetched with the token and shown from `blob:` URLs, revoked on sign-out.
- The page never asks for notification permission on load, only after a user action.
- The password is never written to storage. In ticket mode only the bearer token is stored; with **Stay signed in** it is in `localStorage` and survives the browser closing, so anyone with access to that browser profile can use it until it expires or is signed out.
- Sign-out revokes the token on the sidecar and removes this browser's push subscription.

## Uploads and served content

- Uploads are stored under random ids; the display name is sanitized and never used as a path.
- Downloads carry `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`. Only PNG, JPEG, GIF, and WebP (detected from magic bytes, not the declared type) are served `inline`; everything else is an attachment.
- Custom emoji and avatars accept only image types detected from magic bytes, have size caps, and are served with the same headers.
- Every file, emoji, avatar, and preview image needs a bearer token and passes the same visibility checks as the conversation it belongs to.

## Outbound requests

The sidecar connects out for three reasons:

| Purpose | Destination | Guard |
|---------|-------------|-------|
| Web Push | The push endpoint a browser registered | Only `https://` endpoints on public hosts. Redirects are not followed. Endpoint URLs are not logged. |
| Link previews | Hosts named in links in new messages | Only `http`/`https` on ports 80 and 443, no userinfo; every resolved address must be public and the connection is pinned to the checked addresses; at most 3 redirects, each rechecked; no proxy, no cookies; 5 s timeout; 512 KiB of HTML and 2 MiB images. The sidecar serves the image itself, so browsers never contact the linked site. |
| Scheduled send | `irc_upstream` | Operator-configured; TLS required unless the explicit loopback test flag is set. |

Link previews are on by default. A linked site sees the sidecar host's address and a request shortly after someone posts the link. Turn them off with `[link_previews] enabled = false` if that matters.

## Web Push privacy

Payloads are encrypted end to end to the browser (`aes128gcm`), but they pass through the push services run by browser vendors (and Google's for the Android app's Standard delivery, or the user's UnifiedPush distributor for Private delivery). By default a payload carries the sender, the conversation, and message ids, not the text. `push_preview = true` adds the first 200 characters of the message.

## Android app

- Loads only the configured origin; other links open in the system browser.
- No credentials or keys in the app or its config file.
- The push bridge accepts messages only from the configured origin; the bearer token never crosses it.
- `allowBackup="false"`.

## Calls

Slice 1 calls are 1:1 audio between the two accounts of a DM. Details: [calls.md](calls.md).

- Every call route needs a bearer token. A call is visible only to its two accounts; anyone else gets `404`, the same as a missing call.
- Each side of an active call is bound to the session (bearer token) that started or answered it. Signals and hang-ups from another session of the same account are refused with `403`.
- TURN credentials are issued only to the session that started the call and the one that answered it, never to a third account and never before answering.
- Signals are capped in size, count, and rate, and are dropped when the call ends. They are held in memory only.
- The audio is encrypted between the two browsers (DTLS-SRTP). The sidecar and coturn never see it. This is not end-to-end encryption against the operator: the sidecar relays signaling, so a malicious operator could change the sidecar to intercept a call.
- WebRTC reveals each side's IP addresses to the other through ICE candidates. Slice 1 has no relay-only mode that would hide them.
- coturn must refuse relaying to private, loopback, and link-local addresses (`denied-peer-ip`), or a signed-in user could use it to reach internal services. The config in [calls.md](calls.md) does this.
- The microphone is available only when the gateway runs with `--calls` (`Permissions-Policy: microphone=(self)`); otherwise the page cannot ask for it. The Android app grants audio capture only to the configured origin and never the camera.

## What Toight does not protect against

- A compromised server host or a malicious operator.
- A compromised browser or device of a signed-in user.
- Reading of messages by members of a channel the message was sent to, including members who join later and read history.
- Metadata visible to push services (timing, and that a notification was sent).
- Call metadata: the operator, and coturn when relaying, see who called whom, when, and for how long. Each party sees the other's IP addresses.
- Denial of service beyond the built-in caps and rate limits. Put the public endpoints behind whatever protection your network needs.

## Operator checklist

- [ ] Public certificates on every endpoint a browser or phone reaches.
- [ ] dsc-ircd: `require_tls_for_auth = true` (or `production = true`), `allowed_origins` set to the exact page origin.
- [ ] `allowInsecure` is `false` in `/config.json`.
- [ ] The sidecar binds loopback; only a TLS terminator reaches it.
- [ ] `cors_origin` is unset (monolith) or the exact page origin (split).
- [ ] dsc-ircd config, accounts file, session secret, VAPID key, and data directories are owned by the dsc-ircd user with no group or other access.
- [ ] No secrets in version control: configs with passwords, `session.key`, `vapid.pem`, `google-services.json`, keystores.
- [ ] `link_previews.allow_private`, `irc_upstream_insecure`, and `push.allow_insecure_endpoints` are not set in production.
- [ ] With calls: the TURN secret is a `0600` file referenced by `turn_secret_file`, never committed; coturn has `use-auth-secret`, the `denied-peer-ip` ranges from [calls.md](calls.md), and no `allow-loopback-peers`.
- [ ] Without calls: the gateway runs without `--calls`, so `microphone=()` stays in `Permissions-Policy`.
- [ ] Backups are encrypted and access-controlled.
