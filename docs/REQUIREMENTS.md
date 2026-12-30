# Requirements

What must be in place before you install Toight. Install steps are in [INSTALL.md](INSTALL.md).

## Contents

- [Overview](#overview)
- [dsc-ircd](#dsc-ircd)
- [Sidecar](#sidecar)
- [Web client](#web-client)
- [TLS and names](#tls-and-names)
- [Optional parts](#optional-parts)
- [What Toight does not need](#what-toight-does-not-need)

## Overview

| Part | Runs on | Needs |
|------|---------|-------|
| dsc-ircd | Linux server | Rust to build; its own config and data directory |
| Toight sidecar | The same host as dsc-ircd | Rust to build; read access to the event log (same Unix user as dsc-ircd) |
| Toight web client | Any static file host, or the included gateway | An HTTPS origin |
| Gateway (optional) | The dsc-ircd host, usually | Python 3 (standard library only) |
| Android app (optional) | Android 8.0 or later | JDK 17+ and the Android SDK to build |

The sidecar uses Unix file permissions and signals and is built and tested on Linux.

## dsc-ircd

This repository does not include the IRC server. Build [dsc-ircd](https://github.com/decisionsciencecorp/ircd) from its `org-chat` branch.

| Need | Why |
|------|-----|
| dsc-ircd built from `org-chat` | It writes the event log records and org-mode behavior Toight relies on |
| `[event_log] enabled = true` | The sidecar's only input is that file |
| `[org] enabled = true` | SASL-only sign-in with the nick bound to the account, persistent channels, offline DMs, edits kept out of channel history, operators, archive, rename, multiline messages |
| `[[accounts]]` entries | Every Toight user signs in with one. In org mode each name must be a valid nick |
| A WSS listener (`websocket = true`, `tls = true`) | Browsers speak IRC over a secure WebSocket |
| `[websocket] allowed_origins` | The exact page origin. An empty list denies every browser |
| `[security] require_tls_for_auth = true` | Passwords must not travel on a plaintext socket |
| `[history] enabled = true` (the default) | Channel scrollback |

dsc-ircd creates the event log `0600` and refuses to start if it is group- or world-accessible. The sidecar must therefore run as the same Unix user as dsc-ircd (or as root). See [SIDECARS.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/SIDECARS.md) and [EVENT-LOG.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/EVENT-LOG.md).

All of Toight's dependencies on dsc-ircd are listed in [dev/ircd-contract.md](dev/ircd-contract.md).

## Sidecar

| Need | Why |
|------|-----|
| A recent stable Rust toolchain | Builds `toight-sidecar`. SQLite is bundled; no system library is needed. |
| Read access to the event log | Same Unix user as dsc-ircd |
| A private directory for the database and uploads | The database holds direct messages. The sidecar sets the directory to `0700`. |
| The account list dsc-ircd uses | `accounts_file` may point at the dsc-ircd config |
| Disk space | History, uploads (default cap 20 MiB per file), avatars, and custom emoji. Nothing is pruned automatically. |
| A TLS terminator for anything off the host | The sidecar speaks plain HTTP and binds loopback by default |

Outbound network access from the sidecar host is used for Web Push (to browser push services) and link previews (to linked public websites). Both are optional; see [Optional parts](#optional-parts).

## Web client

The browser loads static files from `web/public/`. There is no build step and no `npm install`.

| Need | Why |
|------|-----|
| An HTTP server for the files | nginx, the included gateway, or any static host |
| HTTPS on the page | The client refuses to send a password over `ws:` unless `allowInsecure` is set; service workers and Web Push need HTTPS |
| A reachable `wss://` URL for dsc-ircd | `ircUrl` in `/config.json` |
| A reachable `https://` URL for the sidecar | `apiUrl` in `/config.json`, with `apiEnabled: true` |
| A `/config.json` beside `index.html` | On a static host you provide it; the gateway generates it |
| A current browser | ES modules; for push, a service worker and the Push API |

## TLS and names

- A certificate that browsers trust (and, for the Android app, that the phone's system store trusts) on every URL a browser opens: the page, the WebSocket, and the sidecar API. The Android app does not accept user-installed CAs.
- On one host (monolith), one name serves all three.
- With the web client on another host (split), dsc-ircd's WSS listener and the sidecar need public HTTPS names of their own, and the sidecar must allow the page origin (`cors_origin`).

## Optional parts

| Part | Needs |
|------|-------|
| Reload-safe sign-in (session tickets) | A shared secret file readable by dsc-ircd and the sidecar (same user) |
| Scheduled send | Session tickets, and a dsc-ircd listener (TLS or WSS) the sidecar can reach |
| Web Push | A `[push]` section; outbound HTTPS to browser push services |
| Link previews | On by default; outbound HTTP(S) to public websites |
| Android app | JDK 17+, Android SDK platform 36; Google Play services on phones for Standard delivery, or a UnifiedPush distributor app for Private delivery |
| Running the tests | Node.js 20+ (web client), Python 3 (gateway), Playwright with Chromium (browser end-to-end), a dsc-ircd binary (end-to-end) |

## What Toight does not need

- A database server. The sidecar uses an embedded SQLite file.
- PHP, a Node.js runtime in production, or any web framework.
- A custom nginx module. A split install needs dsc-ircd and the sidecar to accept the page origin; the page host does not have to proxy IRC.
- A Firebase project or `google-services.json` for the Android app.
