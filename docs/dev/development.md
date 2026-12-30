# Development setup

How to build every part, run a complete local stack, and run the tests.

## Contents

- [Tools](#tools)
- [Get the code](#get-the-code)
- [Run a local stack](#run-a-local-stack)
  - [1. dsc-ircd](#1-dsc-ircd)
  - [2. Sidecar](#2-sidecar)
  - [3. Gateway and web client](#3-gateway-and-web-client)
  - [4. Optional parts](#4-optional-parts)
- [Working on the web client](#working-on-the-web-client)
- [Working on the sidecar](#working-on-the-sidecar)
- [Tests](#tests)
- [Before you send a change](#before-you-send-a-change)

## Tools

| Tool | Version | Needed for |
|------|---------|-----------|
| Rust (stable, with Cargo) | A recent stable release | dsc-ircd and the sidecar |
| Python 3 | Standard library only | The gateway, its tests, end-to-end scripts |
| Node.js | 20 or newer | Web client and Android shim tests only |
| Playwright for Python, with Chromium | Any recent | Browser end-to-end tests only |
| `sqlite3` CLI | Any | Inspecting databases (optional) |
| `openssl` | Any | Gateway TLS tests (optional; skipped without it) |
| JDK 17+ and Android SDK (platform 36) | | The Android app only |
| `cargo-tarpaulin` | | Sidecar coverage only |

The web client has no build step and no npm dependencies. Do not add a bundler or packages.

## Get the code

```bash
git clone https://github.com/decisionsciencecorp/ircd-org.git toight
git clone -b org-chat https://github.com/decisionsciencecorp/ircd.git dsc-ircd
```

## Run a local stack

This runs dsc-ircd, the sidecar, and the gateway on loopback, with a self-signed certificate. Paths are relative to a scratch directory, `lab/`. Use made-up passwords.

```bash
mkdir -p lab && cd lab
```

### 1. dsc-ircd

```bash
(cd ../dsc-ircd && cargo build)
../dsc-ircd/target/debug/ircd gen-cert --out certs --cn localhost
```

`lab/ircd.toml`:

```toml
[server]
name = "lab.example.com"

[[listen]]
bind = "127.0.0.1:7668"
websocket = true
tls = true
cert = "certs/cert.pem"
key = "certs/key.pem"

[history]
path = "data/history.sqlite3"

[event_log]
enabled = true
path = "data/events.ndjson"

[org]
enabled = true
path = "data/org.sqlite3"
session_secret_file = "session.key"

[security]
require_tls_for_auth = true

[websocket]
allowed_origins = ["https://127.0.0.1:8443", "https://localhost:8443"]

[[accounts]]
name = "alice"
password = "lab-password-a"

[[accounts]]
name = "bob"
password = "lab-password-b"
```

```bash
chmod 600 ircd.toml
(umask 077; head -c 32 /dev/urandom > session.key)
../dsc-ircd/target/debug/ircd --config ircd.toml
```

### 2. Sidecar

In a second terminal, from `lab/`:

```bash
(cd ../toight/sidecar && cargo build)
```

`lab/sidecar.toml`:

```toml
event_log = "data/events.ndjson"
db = "sidecar/history.sqlite3"
accounts_file = "ircd.toml"
poll_ms = 100
session_secret_file = "session.key"
irc_upstream = "wss://127.0.0.1:7668/"
irc_ca_file = "certs/cert.pem"
irc_tls_name = "localhost"
```

```bash
chmod 600 sidecar.toml
../toight/sidecar/target/debug/toight-sidecar --config sidecar.toml
```

It listens on `127.0.0.1:7680`. Check it:

```bash
curl -s http://127.0.0.1:7680/health
```

### 3. Gateway and web client

In a third terminal, from `lab/`:

```bash
python3 ../toight/web/gateway/gateway.py \
  --listen 127.0.0.1:8443 --tls-cert certs/cert.pem --tls-key certs/key.pem \
  --public ../toight/web/public \
  --irc-upstream wss://127.0.0.1:7668/ --irc-ca certs/cert.pem --irc-tls-name localhost \
  --api-upstream http://127.0.0.1:7680 \
  --workspace "Lab" --default-channel '#general'
```

Open `https://localhost:8443/`, accept the self-signed certificate warning, and sign in as `alice`. Open a private window and sign in as `bob` to test two people. Do not sign in to one account in two windows at once: dsc-ircd keeps one connection per account.

Browsers refuse to register a service worker for a page with an untrusted certificate, so Web Push and offline caching do not work with this lab certificate. The browser end-to-end scripts start Chromium with `--ignore-certificate-errors` for that reason.

### 4. Optional parts

- **Web Push.** Add to `sidecar.toml` (at the end of the file):

  ```toml
  [push]
  vapid_key_file = "sidecar/vapid.pem"
  subject = "mailto:admin@example.com"
  ```

- **Link previews** are on by default and fetch only public sites. `[link_previews] allow_private = true` lets them fetch local test pages; never set it elsewhere.
- **Without session tickets.** Remove `session_secret_file` from both files and `irc_upstream` from the sidecar's to test password mode.

## Working on the web client

- Edit files under `web/public/` and reload. The gateway serves them with `Cache-Control: no-cache`; the service worker (when registered) is network first.
- Keep logic in `js/core/` with tests in `web/tests/`; keep `js/ui/` thin. See [web-client.md](web-client.md).
- To run the client against the fake sidecar used in tests, read `web/tests/helpers/fake-sidecar.mjs`.

## Working on the sidecar

- `cargo run -- --config ../lab/sidecar.toml` from `sidecar/`, or rebuild and restart the binary.
- Inspect the database read-only: `sqlite3 -readonly lab/sidecar/history.sqlite3`.
- To replay everything from the event log, stop the sidecar and delete its database (and `-wal`, `-shm`). Sidecar-only data (uploads, pins, drafts, and so on) is lost; see [operations.md](operations.md#restore).
- Module map, storage, and workers: [sidecar.md](sidecar.md).

## Tests

| Part | Command | Details |
|------|---------|---------|
| Sidecar unit and HTTP tests | `cd sidecar && cargo test` | [sidecar/docs/TESTING.md](../../sidecar/docs/TESTING.md) |
| Sidecar coverage (90% gate) | `cargo tarpaulin --exclude-files 'src/main.rs' --ignore-tests --fail-under 90` | same |
| Sidecar against real dsc-ircd | `IRCD_BIN=/path/to/ircd sidecar/tools/ircd_e2e.sh` | same |
| Web client | `cd web && npm test` (or `node --test tests/*.test.mjs`) | [web/docs/TESTING.md](../../web/docs/TESTING.md) |
| Web coverage (90% gate on `js/core/`) | `cd web && node tools/coverage.mjs` | same |
| Gateway | `cd web && python3 -m unittest discover -s tests -p 'test_*.py' -v` | same |
| Browser end-to-end | `cd web && IRCD_BIN=... TOIGHT_SIDECAR_BIN=... python3 tools/e2e/features_e2e.py --shots e2e-shots` | same |
| Android JVM tests | `cd android && ./gradlew :app:testDebugUnitTest` | [android/README.md](../../android/README.md#tests) |
| Android push shim | `node --test android/app/src/test/js/*.test.mjs` | same |

There is no CI configuration in this repository. Run the relevant suites locally before sending a change.

## Before you send a change

See [CONTRIBUTING.md](../../CONTRIBUTING.md). For a feature that spans the sidecar and the client, follow [adding-a-feature.md](adding-a-feature.md).
