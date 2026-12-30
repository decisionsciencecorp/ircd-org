# Toight web client

The browser client for Toight. It speaks IRC to [dsc-ircd](https://github.com/decisionsciencecorp/ircd) over a secure WebSocket and calls the Toight sidecar's JSON API for everything IRC does not store. Plain HTML, CSS, and ES modules: no framework, no bundler, no npm dependencies. It installs as an app (PWA) on desktop and mobile, and the Toight Android app runs the same files.

This directory also holds the optional gateway (`gateway/gateway.py`), a small Python server that serves the client and proxies to dsc-ircd and the sidecar on one origin.

What users can do with the client is described in the [user guide](../docs/user/README.md). This README is for people who deploy or change it.

```
browser ──https/wss──▶ gateway (Python stdlib) ──wss──▶ dsc-ircd
                          │
                          └──http(s)──▶ toight-sidecar (/api/*)
```

The gateway is optional. Any HTTP server can serve `public/`, as long as `/config.json` names reachable URLs for dsc-ircd and the sidecar. Install layouts are in [docs/INSTALL.md](../docs/INSTALL.md).

## Contents

- [Layout](#layout)
- [Quick start (lab)](#quick-start-lab)
- [Runtime config](#runtime-config)
- [What needs the sidecar](#what-needs-the-sidecar)
- [Tests](#tests)
- [Deploying](#deploying)
- [License](#license)

## Layout

| Path | What |
|------|------|
| `public/` | Everything the browser loads: `index.html`, `css/`, `js/`, `icons/`, `favicon.svg` |
| `public/js/core/` | Logic with no DOM: IRC parsing, capabilities, SASL, pacing, the state reducer, history, the sidecar API client, every feature's store. Runs under `node:test`. |
| `public/js/ui/` | Rendering and event wiring; `app.js` is the entry point |
| `public/manifest.webmanifest`, `public/sw.js` | PWA manifest and the service worker (app-shell cache, push notifications) |
| `gateway/gateway.py` | Optional gateway: static files, `/config.json`, `/irc` WebSocket proxy, `/api/` proxy |
| `tests/*.test.mjs` | `node:test` unit and integration tests; `tests/helpers/` has the fakes, including an in-memory sidecar |
| `tests/test_gateway.py` | Gateway tests (`unittest`) |
| `tools/coverage.mjs` | Runs the JS tests with coverage; fails below 90% on `public/js/core/` |
| `tools/make-icons.mjs` | Redraws the PWA icon PNGs (no dependencies) |
| `tools/e2e/` | Playwright end-to-end scripts against a real dsc-ircd and sidecar |
| `docs/DEPLOY.md`, `docs/TESTING.md` | Gateway deployment, tests |

Module-by-module internals: [docs/dev/web-client.md](../docs/dev/web-client.md). Gateway internals: [docs/dev/gateway.md](../docs/dev/gateway.md).

## Quick start (lab)

With a dsc-ircd WSS listener on `127.0.0.1:7668` using a certificate from `ircd gen-cert`, and the sidecar on `127.0.0.1:7680`:

```bash
python3 gateway/gateway.py \
  --listen 127.0.0.1:8443 --tls-cert certs/cert.pem --tls-key certs/key.pem \
  --irc-upstream wss://127.0.0.1:7668/ --irc-ca certs/cert.pem --irc-tls-name localhost \
  --api-upstream http://127.0.0.1:7680 \
  --workspace "Lab" --default-channel '#general'
```

Open `https://localhost:8443/` and sign in with a dsc-ircd `[[accounts]]` entry. dsc-ircd's `[websocket] allowed_origins` must list that exact origin. Without `--api-upstream` the client runs as a plain IRC client with sidecar features off.

A complete local stack, with configs for dsc-ircd and the sidecar: [docs/dev/development.md](../docs/dev/development.md#run-a-local-stack).

## Runtime config

The page reads `/config.json` from its own origin at startup. The gateway generates it; a static host must provide it.

```json
{
  "workspace": "Toight",
  "ircUrl": "/irc",
  "apiUrl": "/api",
  "defaultChannels": ["#general"],
  "allowInsecure": false,
  "apiEnabled": true,
  "sendLimit": 24
}
```

| Key | Default | Meaning |
|-----|---------|---------|
| `workspace` | `"Toight"` | Name shown in the client |
| `ircUrl` | `"/irc"` | dsc-ircd WebSocket URL, resolved against the page (`wss:` on HTTPS pages); may be an absolute `wss://` URL on another host |
| `apiUrl` | `"/api"` | Sidecar base URL: a same-origin path or an absolute `https://` URL |
| `defaultChannels` | `["#general"]` | Joined on sign-in |
| `allowInsecure` | `false` | Only `true` allows sending credentials over `ws:`. Lab only. |
| `apiEnabled` | `false` | Only `true` turns on sidecar features |
| `sendLimit` | `24` | IRC lines per 10 seconds (5 to 1000). Keep it below dsc-ircd's `flood_lines_per_window`. |

If the file is missing, the client falls back to same-origin `/irc` and `/api` and leaves sidecar features off. With the gateway, `apiEnabled` is `true` when `--api-upstream` is given, unless a `--client-config` file sets it. Full reference: [docs/dev/configuration.md](../docs/dev/configuration.md#web-client-configjson).

## What needs the sidecar

Without the sidecar (`apiEnabled` false, or the sidecar down), the client is an IRC client: sign-in, channels (create, join, browse, invite, topic, leave), direct messages to people who are online, channel history from dsc-ircd, mentions, away state, typing indicators, and the mobile layout.

Everything else needs the sidecar: DM history and offline DMs, threads, reactions, edits and deletes, unread state, Activity, search, files, pins, bookmarks, saved messages, drafts sync, scheduled send, reminders, group DMs, user groups, profiles, custom emoji, link previews, notification preferences, Web Push, 1:1 audio calls (also needs the sidecar's `[calls]` and the gateway's `--calls`), and live updates of all of these. Each feature hides itself when the sidecar is off or does not offer it.

Edits also need dsc-ircd's org mode, which keeps `+dsc/edit` lines out of channel history. Without it an edit replays as a separate message after a reload.

## Tests

See [docs/TESTING.md](docs/TESTING.md). In short:

```bash
npm test                 # or: node --test tests/*.test.mjs
node tools/coverage.mjs  # tests plus the 90% line coverage gate on public/js/core/
python3 -m unittest discover -s tests -p 'test_*.py' -v
IRCD_BIN=/path/to/ircd python3 tools/e2e/shell_e2e.py --shots e2e-shots
IRCD_BIN=/path/to/ircd TOIGHT_SIDECAR_BIN=/path/to/toight-sidecar \
  python3 tools/e2e/features_e2e.py --shots e2e-shots
```

## Deploying

See [docs/DEPLOY.md](docs/DEPLOY.md): the gateway on loopback behind nginx with TLS, with dsc-ircd's WSS listener and the sidecar as upstreams. For a static host instead of the gateway, see [docs/INSTALL.md](../docs/INSTALL.md#4-split-web).

After an update, replace `public/` (keeping your `config.json`). The service worker is network first, so clients load the new files on their next visit. When you add a file the app loads at startup, add it to `SHELL` in `public/sw.js`.

## License

Program source (`public/js/`, `gateway/`, `tests/`, `tools/`) is AGPL-3.0-only. Everything else in this directory, including this README, `docs/`, and `public/` outside `public/js/`, is CC-BY-SA-4.0. See the repository's [LICENSE](../LICENSE).
