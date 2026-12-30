# Architecture

How Toight's parts fit together, how a message moves through them, and where each part lives in the repository.

## Contents

- [Components](#components)
- [Diagram](#diagram)
- [Data flow](#data-flow)
  - [Sign-in](#sign-in)
  - [Sending a message](#sending-a-message)
  - [Reading history](#reading-history)
  - [Writes that do not go through IRC](#writes-that-do-not-go-through-irc)
  - [Live updates](#live-updates)
  - [Notifications](#notifications)
- [Design rules](#design-rules)
- [Repository layout](#repository-layout)

## Components

| Component | Language | Where | Role |
|-----------|----------|-------|------|
| dsc-ircd | Rust | separate repository | The IRC server. Holds accounts, channels, and live delivery. In org mode it binds each nick to a SASL account and writes every accepted message and membership change to a local event log. |
| Toight sidecar (`toight-sidecar`) | Rust (axum, SQLite) | `sidecar/` | A separate process beside dsc-ircd. Tails the event log, stores what IRC does not keep (DMs, threads, reactions, edits, unread state, and more), and serves it over an authenticated JSON API. Runs background workers for Web Push, scheduled send, reminders, and link previews. |
| Toight web client | Plain ES modules, no build step | `web/public/` | The browser app. Speaks IRC to dsc-ircd over a secure WebSocket and calls the sidecar API over HTTPS. Installable as a PWA. |
| Gateway (optional) | Python 3 standard library | `web/gateway/` | Serves `web/public/`, answers `/config.json`, and on one host proxies `/irc` to dsc-ircd and `/api/` to the sidecar. |
| Toight Android app | Kotlin | `android/` | A WebView around the web client on the operator's origin, plus native push delivery and notification taps. |

The web client works without the sidecar (plain IRC chat with channels, DMs to online people, and dsc-ircd's own channel history). Everything beyond that needs the sidecar.

## Diagram

```mermaid
flowchart LR
  subgraph Browser["Browser or Android WebView"]
    UI["Web client<br/>web/public/"]
    SW["Service worker<br/>sw.js"]
  end

  subgraph Host["Server host"]
    TLS["TLS terminator<br/>(nginx or similar)"]
    GW["Gateway (optional)<br/>gateway.py"]
    IRCD["dsc-ircd<br/>WSS listener"]
    LOG[("Event log<br/>events.ndjson")]
    SC["toight-sidecar<br/>HTTP on loopback"]
    DB[("SQLite<br/>history.sqlite3")]
    FILES[("files/, emoji/,<br/>avatars/")]
  end

  PUSH["Push services<br/>(browser vendors, FCM,<br/>UnifiedPush)"]
  WEB["Linked websites<br/>(link previews)"]

  UI -- "IRC over WSS (/irc)" --> TLS
  UI -- "JSON over HTTPS (/api)" --> TLS
  TLS --> GW
  GW -- "WSS" --> IRCD
  GW -- "HTTP" --> SC
  IRCD -- "appends" --> LOG
  SC -- "tails (read-only)" --> LOG
  SC --> DB
  SC --> FILES
  SC -- "scheduled send:<br/>IRC client over TLS/WSS" --> IRCD
  SC -- "encrypted pushes" --> PUSH
  PUSH --> SW
  SC -- "fetches (SSRF-guarded)" --> WEB
```

In a split install the gateway is absent: a static host serves `web/public/` and `/config.json`, and the browser connects straight to public URLs for dsc-ircd and the sidecar. See [INSTALL.md](../INSTALL.md).

The same picture as text:

```
browser ──wss /irc──▶ [TLS] ──▶ gateway ──wss──▶ dsc-ircd ──append──▶ events.ndjson
   │                                │                                     │
   └──https /api──▶ [TLS] ──▶ gateway ──http──▶ toight-sidecar ◀──tail────┘
                                                   │   │   └──▶ SQLite + upload dirs
                                                   │   └──────▶ push services ──▶ service worker / Android
                                                   └──────────▶ dsc-ircd (scheduled send, as an IRC client)
```

## Data flow

### Sign-in

1. The page fetches `/config.json` for the IRC URL, the API URL, and whether sidecar features are on (`apiEnabled`).
2. With the sidecar on, the page posts the account and password to `POST /v1/session`. The sidecar checks them against the same `[[accounts]]` list dsc-ircd uses and returns a bearer token, plus an IRC session ticket when it shares dsc-ircd's session secret.
3. The page opens the WebSocket, negotiates capabilities (`CAP LS 302`), and authenticates with SASL PLAIN, using the ticket if it has one and the password otherwise.
4. In org mode dsc-ircd requires SASL and requires the nick to equal the account name.

Details, including reloads and sign-out: [auth.md](auth.md).

### Sending a message

1. The client sends `PRIVMSG` over IRC, with IRCv3 client tags for threads (`+draft/reply`), forwards (`+dsc/quote`), file links (`+dsc/file`), and similar. Long or multi-line text goes as one `draft/multiline` batch when the server offers it.
2. dsc-ircd checks permissions, delivers the line live to everyone present, echoes it to the sender (`echo-message`, so the sender learns the `msgid`), and appends one record to the event log.
3. The sidecar polls the log (every `poll_ms`, default 250 ms). In one SQLite transaction per batch of lines it stores the message, updates threads, reactions, read markers, Activity, the search index, and the Web Push outbox, and saves its byte offset in the log.
4. After the commit it publishes change hints and wakes the link-preview worker.

The sidecar never writes to the event log and never talks to dsc-ircd to store anything. Edits, deletes, and reactions travel the same way: they are IRC messages with client tags, and the sidecar applies them when it reads the log.

### Reading history

- Channel scrollback comes from dsc-ircd over IRC (`CHATHISTORY`), bounded by dsc-ircd's `[history]` settings.
- DM history, thread replies, reactions, edit and delete state, pins, files, search, and context around a message come from the sidecar.
- The client merges both by `msgid`. For messages it already has from IRC, it asks the sidecar for their metadata (`GET /v1/channels/{channel}/tags`).

A read can race ingest: the client may ask about a message the sidecar has not read from the log yet. The web client retries such reads a few times with short delays (`INGEST_RETRY_MS` in `web/public/js/core/api.js`).

### Writes that do not go through IRC

Some state belongs only to the sidecar and is written over its API: uploads, pins, saves, bookmarks, drafts, scheduled messages, reminders, profiles, custom emoji, user groups, mutes and notification preferences, sidebar sections, channel descriptions, and group-DM metadata. The sidecar authorizes these against the membership it has read from the event log.

Uploads are two steps: the file goes to `POST /v1/files`, then the client sends an ordinary `PRIVMSG` tagged `+dsc/file=<id>` so the message appears in the conversation.

### Live updates

IRC carries live messages. Everything stored only in the sidecar reaches other open clients through the change feed: `GET /v1/changes` is a long poll (up to 25 s) that returns hints such as `{"topic": "pins", "conv": "#general"}`. A hint carries no data; the client refetches through the normal routes, which apply the normal authorization. The web client also runs a slower reconcile poll as a fallback.

### Notifications

- **Web Push.** With `[push]` configured, ingest queues one outbox row per subscription of each recipient of a fresh message. A delivery task encrypts each payload (RFC 8291, `aes128gcm`), signs it with VAPID (RFC 8292), and posts it to the browser's push service. The service worker (or the Android app) shows the notification.
- **In-page notifications.** Without Web Push, an open tab shows browser notifications itself, using the same rule.
- **Reminders** fire from a sidecar worker and use the same push path.

## Design rules

These hold across the codebase. Changes that break one need a strong reason.

- **The event log is the only input.** The sidecar does not link against dsc-ircd, read its databases, or use a plugin interface. The contract is the event log format: [ircd-contract.md](ircd-contract.md).
- **Authorize by account, never by nick.** Every read checks current membership (channels), the account pair (DMs), or ownership, at request time.
- **Hints, not data.** The change feed and push payloads (without `push_preview`) carry ids and names, not message text.
- **Loopback and plain HTTP for the sidecar.** TLS is the reverse proxy's job.
- **No secrets at rest in the browser.** The password is never stored; only a revocable bearer token, and only when session tickets are on.
- **No HTML from strings in the client.** UI code builds DOM nodes and sets text with `textContent`.
- **Degrade, do not break.** The web client checks for each sidecar feature and hides it when the sidecar is off, down, or an older version that answers `404`.

## Repository layout

```
.
├── README.md                 Project overview
├── CONTRIBUTING.md           How to contribute
├── SECURITY.md               How to report a vulnerability
├── LICENSE, LICENSE-*        Dual license (AGPL-3.0-only for program source, CC-BY-SA-4.0 for the rest)
├── docs/
│   ├── README.md             Documentation index
│   ├── REQUIREMENTS.md       Prerequisites
│   ├── INSTALL.md            Install guide
│   ├── user/                 User guide
│   └── dev/                  Developer and operator docs (this directory)
├── examples/
│   ├── config.monolith.json  /config.json for one host
│   └── config.split.json     /config.json for a separate page host
├── sidecar/                  toight-sidecar (Rust crate)
│   ├── Cargo.toml, Cargo.lock
│   ├── config.example.toml   Annotated sidecar config
│   ├── docs/API.md           HTTP API reference
│   ├── docs/TESTING.md       Sidecar tests
│   ├── src/                  Library and binary (one module per feature)
│   ├── tests/                End-to-end tests over real HTTP
│   └── tools/ircd_e2e.sh     End-to-end run against a real dsc-ircd
├── web/
│   ├── package.json          Test scripts only; no dependencies
│   ├── public/               Everything the browser loads
│   │   ├── index.html, css/, icons/, favicon.svg
│   │   ├── manifest.webmanifest, sw.js
│   │   └── js/core/, js/ui/  Logic (no DOM) and rendering
│   ├── gateway/gateway.py    Optional gateway
│   ├── docs/DEPLOY.md        Gateway deployment
│   ├── docs/TESTING.md       Web client tests
│   ├── tests/                node:test suites and gateway unittest
│   └── tools/                Coverage gate, icon generator, browser end-to-end scripts
└── android/
    ├── build.gradle.kts, settings.gradle.kts, gradle.properties, gradlew, gradle/wrapper/
    ├── toight.properties.example   Device runtime config template
    └── app/src/
        ├── main/             Manifest, Kotlin sources, push shim, resources
        └── test/             JVM unit tests and the shim's node test
```

Per-component internals: [sidecar.md](sidecar.md), [web-client.md](web-client.md), [gateway.md](gateway.md), [android.md](android.md).
