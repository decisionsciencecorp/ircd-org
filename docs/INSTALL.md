# Install

Read [REQUIREMENTS.md](REQUIREMENTS.md) first. This guide covers two layouts:

1. **Monolith.** Pages, dsc-ircd, and the sidecar on one host, on one public origin.
2. **Split web.** Pages on a static host; dsc-ircd and the sidecar on another host. `/config.json` on the page host names the other two.

Replace the example names (`chat.example.com`, `irc.example.com`) and paths with your own. Never put real passwords or keys in files you commit.

## Contents

- [1. dsc-ircd, either layout](#1-dsc-ircd-either-layout)
- [2. Sidecar, either layout](#2-sidecar-either-layout)
  - [Reload-safe sign-in (optional)](#reload-safe-sign-in-optional)
  - [Scheduled send (optional)](#scheduled-send-optional)
  - [Web Push (optional)](#web-push-optional)
  - [Link previews](#link-previews)
- [3. Monolith](#3-monolith)
- [4. Split web](#4-split-web)
- [5. Checks](#5-checks)
- [6. Android app (optional)](#6-android-app-optional)
- [Next steps](#next-steps)

## 1. dsc-ircd, either layout

Build dsc-ircd from its `org-chat` branch and turn on what Toight needs:

```toml
[server]
name = "irc.example.com"

[[listen]]
bind = "127.0.0.1:7668"
websocket = true
tls = true
cert = "/etc/dsc-ircd/certs/cert.pem"
key = "/etc/dsc-ircd/certs/key.pem"

[history]
enabled = true
path = "/var/lib/dsc-ircd/data/history.sqlite3"

[event_log]
enabled = true
path = "/var/lib/dsc-ircd/data/events.ndjson"

[org]
enabled = true
path = "/var/lib/dsc-ircd/data/org.sqlite3"

[security]
require_tls_for_auth = true

[websocket]
allowed_origins = ["https://chat.example.com"]
require_irc_subprotocol = true

[[accounts]]
name = "alice"
password = "replace-me"
```

- `allowed_origins` is the origin of the page the browser loaded: scheme, host, and the port if it is not 443. On a monolith that is the public chat URL. On a split install it is the static site's URL, which is a different host from dsc-ircd.
- Keep the config file `0600`: `[[accounts]]` holds passwords. A `password` may be an Argon2id PHC string (`$argon2id$...`) instead of plaintext; the sidecar accepts both. Check that your dsc-ircd build accepts hashes before you switch an account to one.
- In a monolith the listener stays on loopback and the gateway connects to it; a lab certificate from `ircd gen-cert` is enough, because the gateway pins it. In a split install browsers connect to it directly, so it needs a certificate browsers trust.
- With the gateway, every browser connects from the gateway's address. Raise `[limits] max_clients_per_ip` (default 32) to the number of concurrent sessions you expect.

Details of each key: dsc-ircd [configuration.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/configuration.md).

## 2. Sidecar, either layout

From this repository:

```bash
cd sidecar
cargo build --release
install -m 0755 target/release/toight-sidecar /usr/local/bin/
```

Create the config from [config.example.toml](../sidecar/config.example.toml). The minimum:

```toml
# /etc/toight/sidecar.toml
bind = "127.0.0.1:7680"
event_log = "/var/lib/dsc-ircd/data/events.ndjson"
db = "/var/lib/toight-sidecar/history.sqlite3"
accounts_file = "/etc/dsc-ircd/config.toml"
```

Run it as the same Unix user as dsc-ircd:

```bash
toight-sidecar --config /etc/toight/sidecar.toml
```

Keep `bind` on loopback; the sidecar speaks plain HTTP. A systemd unit is in [dev/operations.md](dev/operations.md#systemd-units). Every key is in [dev/configuration.md](dev/configuration.md#sidecar-config-file).

The sidecar reads accounts only at startup. Restart it (and dsc-ircd) after changing `[[accounts]]`.

### Reload-safe sign-in (optional)

By default a page reload returns to the login screen: the browser keeps the password in memory only, and nothing is stored. To let a reload sign back in without storing the password, give dsc-ircd and the sidecar one shared session secret. The sidecar then mints short-lived IRC session tickets, and the browser keeps only a revocable bearer token.

1. Create the secret once, as dsc-ircd's user, with no group or other access. Do not copy its contents anywhere else, and never commit it:

   ```bash
   (umask 077; head -c 32 /dev/urandom > /etc/dsc-ircd/session.key)
   ```

2. Point dsc-ircd at it (`[org]` must be enabled), then restart dsc-ircd:

   ```toml
   [org]
   enabled = true
   path = "/var/lib/dsc-ircd/data/org.sqlite3"
   session_secret_file = "/etc/dsc-ircd/session.key"
   ```

3. Point the sidecar at the **same file**, then restart the sidecar. It reads the file directly, so it must run as the same Unix user. It refuses to start if the file is missing, shorter than 32 bytes, or readable by group or others.

   ```toml
   # sidecar config
   session_secret_file = "/etc/dsc-ircd/session.key"
   persist_sessions = true      # optional: keep sessions across sidecar restarts
   # remember_ttl_secs = 2592000  # "Stay signed in" lifetime, default 30 days
   # irc_ticket_ttl_secs = 300    # IRC ticket lifetime, default 5 minutes
   ```

With the secret on both sides:

- **Sign in** still takes the password. The browser sends it to the sidecar once and gets a bearer token and an IRC ticket, then signs in to IRC with the ticket and drops the password.
- **Storage.** Only the bearer token and account name are saved, in `sessionStorage` (this tab, until it closes), or in `localStorage` when **Stay signed in** is checked on the login form. The password and IRC tickets are never stored.
- **Reload or reconnect.** The page trades the stored token for a fresh ticket (`POST /v1/session/irc-ticket`) and signs in to IRC with it.
- **Sign out** revokes the token on the sidecar at once and clears browser storage.
- **Persistence.** With `persist_sessions = true` the sidecar stores only the SHA-256 of each token (with account and expiry), so a sidecar restart does not sign anyone out. Without it, a sidecar restart ends every session and the next reload shows the login form.
- **Revoke every ticket.** Write a new value to `/etc/dsc-ircd/session.key.nonce` (`0600`) and restart dsc-ircd and the sidecar. Outstanding tickets stop working; stored bearer tokens stay valid until they expire or are signed out, and mint tickets with the new nonce.

Leave `session_secret_file` unset on both sides to keep password-only sign-in; **Stay signed in** then has no effect. If only the sidecar has the secret, reconnects with a ticket fail and the page asks for the password again, so set it on both or neither. More: [dev/auth.md](dev/auth.md).

### Scheduled send (optional)

With the shared session secret in place, the sidecar can also post messages people schedule for later. Its delivery worker is an ordinary IRC client: when a message is due it mints a two-minute ticket for the author, connects to dsc-ircd, signs in with SASL, joins the channel (only if the author is still a member), sends the message, and quits. No password is stored and dsc-ircd needs no plugin. Point the sidecar at a dsc-ircd listener it can reach over TLS:

```toml
# sidecar config (needs session_secret_file, above)
irc_upstream = "wss://127.0.0.1:7668/"          # or ircs://host:port for an IRC-over-TLS listener
irc_ca_file = "/etc/dsc-ircd/certs/cert.pem"    # only for a self-signed daemon certificate
irc_tls_name = "localhost"                      # only if the certificate name is not the irc_upstream host
```

The WSS listener from section 1 works as is: the worker sends no `Origin` header (allowed by dsc-ircd's default `allow_missing_origin = true`) and offers the `irc` subprotocol. The delivery signs in as the author on its own connection, beside any other devices that account already has open. Nobody is disconnected. Without `irc_upstream`, `/v1/scheduled` answers `404` and the web client hides **Schedule for later**.

### Web Push (optional)

Notifications that arrive while the page or app is closed. Add at the **end** of the sidecar config (TOML keys after a table header belong to that table):

```toml
[push]
vapid_key_file = "/var/lib/toight-sidecar/vapid.pem"   # created 0600 on first start
subject = "mailto:admin@example.com"                   # contact for push services
# push_preview = false                                 # true puts message text in notifications
```

Keep the key file and back it up: a new key invalidates every subscription. Payloads are encrypted, but they pass through the browser vendors' push services; by default they carry only the sender, conversation, and ids. The sidecar host needs outbound HTTPS to those services. Users turn notifications on with **Enable notifications** in the web client. Details: [sidecar API, "Web Push"](../sidecar/docs/API.md#web-push).

### Link previews

On by default. For links in new messages the sidecar fetches the page title, description, and image from public websites and serves the image itself. To turn previews off:

```toml
[link_previews]
enabled = false
```

Details: [sidecar API, "Link previews"](../sidecar/docs/API.md#link-previews).

## 3. Monolith

One public origin serves the pages and reaches both backends on that same origin.

The included gateway does that job. It serves `web/public/`, answers `/config.json`, proxies `/irc` to dsc-ircd, and proxies `/api/` to the sidecar:

```bash
python3 web/gateway/gateway.py \
  --listen 127.0.0.1:8080 \
  --public web/public \
  --irc-upstream wss://127.0.0.1:7668/ \
  --irc-ca /etc/dsc-ircd/certs/cert.pem --irc-tls-name localhost \
  --api-upstream http://127.0.0.1:7680 \
  --workspace "Example" --default-channel '#general' \
  --allowed-origin https://chat.example.com
```

The gateway runs as any unprivileged user; it needs to read `web/public/` and the certificate given to `--irc-ca` (the certificate, never the key). Put a TLS terminator in front of `127.0.0.1:8080`: [web/docs/DEPLOY.md](../web/docs/DEPLOY.md) has a full nginx example. The gateway's `/config.json` then uses same-origin paths:

```json
{
  "workspace": "Example",
  "ircUrl": "/irc",
  "apiUrl": "/api",
  "defaultChannels": ["#general"],
  "allowInsecure": false,
  "apiEnabled": true
}
```

Any other web server can take the gateway's place, as long as it serves `web/public/` and a `/config.json`, and exposes dsc-ircd's WebSocket and the sidecar API on that origin (forwarding WebSocket upgrades with `Origin` and `Sec-WebSocket-Protocol` unchanged), or names their public URLs in `/config.json` as in the split layout.

Leave the sidecar's `cors_origin` unset on a monolith that proxies `/api` on the page origin. The browser never talks to the sidecar directly.

## 4. Split web

The page host serves files only. The browser opens the IRC WebSocket and the sidecar API at the URLs named in `/config.json`.

### Page host

Copy `web/public/` to the document root. Add `config.json` beside `index.html`. Example: [examples/config.split.json](../examples/config.split.json).

```json
{
  "workspace": "Example",
  "ircUrl": "wss://irc.example.com:7668/",
  "apiUrl": "https://irc.example.com/history",
  "defaultChannels": ["#general"],
  "allowInsecure": false,
  "apiEnabled": true,
  "sendLimit": 24
}
```

- `ircUrl` must be `wss:` on an HTTPS page.
- `apiUrl` is the public base of the sidecar API. The client appends `/v1/...`.
- Serve `sw.js` from the site root, and `config.json` without long-lived caching.
- If `/config.json` is missing, the client falls back to same-origin `/irc` and `/api` and turns sidecar features off. A split install needs the file.
- If the host sends a Content-Security-Policy, it must allow the IRC and sidecar origins in `connect-src` and `blob:` in `img-src`. A suitable policy is in [dev/operations.md](dev/operations.md#content-security-policy-on-a-static-host).

### dsc-ircd and sidecar host

- Publish dsc-ircd's WSS listener with a certificate the browser trusts.
- Set `allowed_origins` to the page origin, for example `https://chat.example.com`. That is the static site, not the IRC host name.
- Publish the sidecar through a TLS terminator. The sidecar stays on loopback. An nginx example is in [dev/operations.md](dev/operations.md#split-layout-publishing-the-sidecar).
- Set `cors_origin` in the sidecar config to that same page origin. The sidecar allows one exact origin and never `*`.

```toml
# sidecar config, split layout
bind = "127.0.0.1:7680"
event_log = "/var/lib/dsc-ircd/data/events.ndjson"
db = "/var/lib/toight-sidecar/history.sqlite3"
accounts_file = "/etc/dsc-ircd/config.toml"
cors_origin = "https://chat.example.com"
```

The browser sends its sidecar session as an `Authorization: Bearer` header, not a cookie. Cross-origin calls still need CORS, because the requests are not simple form posts.

## 5. Checks

On the page host:

```bash
curl -sI https://chat.example.com/ | head
curl -s https://chat.example.com/config.json
```

On the sidecar host:

```bash
curl -s http://127.0.0.1:7680/health      # {"ok":true}
```

Open the page, sign in with an `[[accounts]]` name, and confirm the channel list loads. With `apiEnabled` true, a direct message, a search, and a file upload should work once the sidecar has caught up with the event log. Problems: [dev/troubleshooting.md](dev/troubleshooting.md).

## 6. Android app (optional)

`android/` is a native shell around the same web client. It adds background notifications (Google push by default, UnifiedPush as an opt-in "Private" setting) and opens the message when a notification is tapped. Details: [android/README.md](../android/README.md).

Server side, nothing new is needed beyond a working install with `apiEnabled` true and a `[push]` section in the sidecar config. The app registers its push endpoint at `/v1/push/subscribe` through the page, with the page's bearer token, the same way a browser does. The page origin needs a certificate from a CA the phone trusts; the app does not accept user-installed CAs or cleartext.

Build on a host with JDK 17 or later and the Android SDK (platform 36). The Gradle wrapper is in the repository:

```bash
cd android
./gradlew :app:testDebugUnitTest :app:assembleDebug
adb install app/build/outputs/apk/debug/app-debug.apk
```

The normal build bundles the embedded FCM distributor (`toight.fcm`, on by default) for Standard (Google push) delivery. It needs no `google-services.json`. Never commit one, or any key. Add `-Ptoight.fcm=false` for a build without Google code; users then need a UnifiedPush app. Release signing is yours to set up; no keystore is in the repository.

Each device needs a runtime config file. No URL is compiled in. Start from [android/toight.properties.example](../android/toight.properties.example):

```properties
origin=https://chat.example.com
```

Write it to the device after the app's first start:

```bash
adb push toight.properties \
  /sdcard/Android/data/com.decisionsciencecorp.toight/files/toight.properties
```

Alternatively, the user can pick the file on the app's setup screen. The file holds no passwords; users sign in on the page.

For notifications, users tap **Enable notifications** in the user menu. Delivery is Standard (Google push, needs Google Play services) unless the user picks **Private (UnifiedPush)** under **Notification settings > Notification delivery**. Private needs a UnifiedPush distributor app such as ntfy; the app never moves a Private user back to Google on its own. The sidecar accepts only public `https://` push endpoints, so a self-hosted ntfy server needs a public HTTPS name.

## Next steps

- Run the services under systemd, set up backups, and plan upgrades: [dev/operations.md](dev/operations.md)
- Review the security checklist: [dev/security.md](dev/security.md#operator-checklist)
- Point users at the [user guide](user/README.md)
