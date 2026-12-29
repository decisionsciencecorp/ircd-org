# Install

Read [REQUIREMENTS.md](REQUIREMENTS.md) first. This page covers two layouts:

1. **Monolith.** Pages, daemon, and sidecar on one host.
2. **Split web.** Pages on one host, daemon and sidecar on another. A multihost site is this layout: the document root is `web/public/`, and the page points at the IRC server and the sidecar.

Replace the example hostnames with your own. Do not put real passwords in files you commit.

## 1. Daemon, either layout

Build dsc-ircd from the `org-chat` branch. In its config, turn on the pieces the sidecar and the browser client need:

```toml
[[listen]]
bind = "127.0.0.1:7668"
websocket = true
tls = true
cert = "/etc/dsc-ircd/certs/cert.pem"
key = "/etc/dsc-ircd/certs/key.pem"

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

`allowed_origins` is the origin of the page the browser loaded, including the scheme and, if it is not 443, the port. On a monolith that origin is the public chat URL. On a split install it is the multihost (or other static) site URL, which is a different host from the daemon.

A browser will not trust a lab self-signed certificate. For anything a person opens, put a real certificate on the WSS listen, or terminate TLS in front of it.

## 2. Sidecar, either layout

From this repository:

```bash
cd sidecar
cargo build --release
```

Copy `config.example.toml`, point `event_log` at the daemon's log, and point `accounts_file` at the daemon config. Run the binary as the same user as dsc-ircd:

```bash
./target/release/ircd-history --config /etc/ircd-org/sidecar.toml
```

Keep `bind` on loopback. The process speaks plain HTTP.

### Reload-safe sign-in (optional)

By default a page reload returns to the login screen: the browser keeps the password in memory only, and nothing is stored. To let a reload sign back in without storing the password, give the daemon and the sidecar one shared session secret. The sidecar then mints short-lived IRC session tickets, and the browser keeps only a revocable sidecar bearer token.

1. Create the secret once, as the daemon's user, with no group or other access. Do not copy its contents anywhere else, and never commit it:

   ```bash
   (umask 077; head -c 32 /dev/urandom > /etc/dsc-ircd/session.key)
   ```

2. Point the daemon at it (`[org]` must be enabled), then restart the daemon:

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

- **Sign in** still takes the password. The browser sends it to the daemon (SASL) and to the sidecar once, then drops it. The sidecar answers with a bearer token and an IRC ticket.
- **Storage.** Only the bearer token and account name are saved, in `sessionStorage` (this tab, until it closes), or in `localStorage` when **Stay signed in** is checked on the login form. The password and IRC tickets are never stored.
- **Reload or reconnect.** The page trades the stored token for a fresh ticket (`POST /v1/session/irc-ticket`) and signs in to IRC with it.
- **Sign out** revokes the token on the sidecar at once and clears browser storage.
- **Persistence.** With `persist_sessions = true` the sidecar stores only the SHA-256 of each token (with account and expiry), so a sidecar restart does not sign anyone out. Without it, a sidecar restart ends every session and the next reload shows the login form.
- **Revoke everything.** Write a new value to `/etc/dsc-ircd/session.key.nonce` (`0600`) and restart both the daemon and the sidecar. Every outstanding ticket stops working; stored bearer tokens stay valid until they expire or are signed out, and mint tickets with the new nonce.

Leave `session_secret_file` unset on both sides to keep password-only sign-in. **Stay signed in** then has no effect. If only the sidecar has the secret, reconnects with a ticket fail and the page asks for the password again, so set it on both or neither.

### Scheduled send (optional)

With the shared session secret in place, the sidecar can also post messages people schedule for later. Its delivery worker is an ordinary IRC client: when a message is due it mints a two-minute ticket for the author, connects to the daemon, signs in with SASL, joins the channel (only if the author is still a member), sends the `PRIVMSG`, and quits. No password is stored and the daemon needs no plugin. Point the sidecar at a daemon listener it can reach over TLS:

```toml
# sidecar config (needs session_secret_file, above)
irc_upstream = "wss://127.0.0.1:7668/"          # or ircs://host:port for an IRC-over-TLS listener
irc_ca_file = "/etc/dsc-ircd/certs/cert.pem"    # only for a self-signed daemon certificate
irc_tls_name = "localhost"                      # only if the certificate name is not the irc_upstream host
```

The WSS listener from section 1 works as is: the worker sends no `Origin` header (allowed by the daemon's default `allow_missing_origin = true`) and offers the `irc` subprotocol. The daemon allows one connection per account, so a delivery briefly replaces the author's own connection (`Session replaced by a new connection`); the web client reconnects by itself. Without `irc_upstream`, `/v1/scheduled` answers 404 and the web client hides **Schedule for later**.

## 3. Monolith

One public origin serves the pages and reaches both backends on that same origin.

The included gateway can do that job. It serves `web/public/`, answers `/config.json`, proxies `/irc` to the daemon, and proxies `/api/` to the sidecar:

```bash
python3 web/gateway/gateway.py \
  --listen 127.0.0.1:8080 \
  --public web/public \
  --irc-upstream wss://127.0.0.1:7668/ \
  --irc-ca /etc/dsc-ircd/certs/cert.pem --irc-tls-name localhost \
  --api-upstream http://127.0.0.1:7680 \
  --workspace "Org chat" --default-channel '#general' \
  --allowed-origin https://chat.example.com
```

Put a TLS terminator in front of `127.0.0.1:8080`. The gateway's `/config.json` then uses same-origin paths:

```json
{
  "workspace": "Org chat",
  "ircUrl": "/irc",
  "apiUrl": "/api",
  "defaultChannels": ["#general"],
  "allowInsecure": false,
  "apiEnabled": true
}
```

Any other HTTP server can serve `web/public/` instead of the gateway. In that case the same host still has to expose the daemon WebSocket and the sidecar API on that origin, or `/config.json` has to name their public URLs as in the split layout.

Leave the sidecar `cors_origin` unset on a monolith that proxies `/api` on the page origin. The browser never talks to the sidecar directly.

## 4. Split web

The page host serves files only. The browser opens the IRC WebSocket and the sidecar API on the URLs named in `/config.json`.

### Page host

Copy `web/public/` to the document root. Add `config.json` beside `index.html`. Example: [examples/config.split.json](../examples/config.split.json).

```json
{
  "workspace": "Org chat",
  "ircUrl": "wss://irc.example.com:7668/",
  "apiUrl": "https://irc.example.com/history",
  "defaultChannels": ["#general"],
  "allowInsecure": false,
  "apiEnabled": true,
  "sendLimit": 24
}
```

`ircUrl` must be `wss:` on an HTTPS page. `apiUrl` is the public base of the sidecar API, with no trailing path beyond that base. The client appends `/v1/...`.

A multihost site can host this document root. The site only has to serve the static files and `config.json`. It does not have to run the daemon or the sidecar.

If `/config.json` is missing, the client falls back to same-origin `/irc` and `/api` and turns the sidecar features off. A split install therefore needs that file.

### Daemon and sidecar host

On the backend host:

- Publish the daemon WSS listen with a certificate the browser trusts.
- Set `allowed_origins` to the page origin, for example `https://chat.example.com`. That is the static site, not the IRC hostname.
- Publish the sidecar through a TLS terminator. The sidecar stays on loopback.
- Set `cors_origin` in the sidecar config to that same page origin. The sidecar allows one exact origin. It does not accept `*`.

```toml
# sidecar config, split layout
bind = "127.0.0.1:7680"
event_log = "/var/lib/dsc-ircd/data/events.ndjson"
db = "/var/lib/ircd-history/history.sqlite3"
accounts_file = "/etc/dsc-ircd/config.toml"
cors_origin = "https://chat.example.com"
```

The browser sends the sidecar session as an `Authorization: Bearer` header. It does not use cookies. Cross-origin calls still need that CORS header, because the request is not a simple form post.

## 5. Checks

On the page host:

```bash
curl -sI https://chat.example.com/ | head
curl -s https://chat.example.com/config.json
```

Open the page, sign in with an `[[accounts]]` name, and confirm the channel list loads. With `apiEnabled` true, a direct message, a search, and a file drop should work after the sidecar has caught up with the event log.

## 6. Android app (optional)

`android/` is a thin native wrapper around the same web client. It adds
background notifications (Google push by default, UnifiedPush as an opt-in
"Private" setting) and opens the message when a notification is tapped. Details: [android/README.md](../android/README.md).

Server side, nothing new is needed beyond a working install with `apiEnabled`
true and a `[push]` section in the sidecar config (sidecar `docs/API.md`,
"Web Push"). The app registers its push endpoint at `/v1/push/subscribe`
through the page, with the page's bearer token, the same way a browser does.
The page origin needs a certificate from a CA the phone trusts. The app does
not accept user-installed CAs or cleartext.

Build on a host with JDK 17 or later and the Android SDK (platform 36):

```bash
cd android
gradle wrapper --gradle-version 8.14.3 \
  --gradle-distribution-sha256-sum bd71102213493060956ec229d946beee57158dbd89d0e62b91bca0fa2c5f3531
./gradlew :app:testDebugUnitTest :app:assembleDebug
adb install app/build/outputs/apk/debug/app-debug.apk
```

The normal build bundles the embedded FCM distributor (`orgChat.fcm`, on by
default) for Standard (Google push) delivery. It needs no
`google-services.json`. Never commit one, or any key. Add
`-PorgChat.fcm=false` for a build without Google code; users then need a
UnifiedPush app.

Each device needs a runtime config file. No URL is compiled in. Start from
[android/org-chat.properties.example](../android/org-chat.properties.example):

```properties
origin=https://chat.example.com
```

Write it to the device after the app's first start:

```bash
adb push org-chat.properties \
  /sdcard/Android/data/chat.ircd.android/files/org-chat.properties
```

Alternatively, the user can pick the file on the app's setup screen. The file
holds no passwords; users sign in on the page.

For notifications, users tap **Enable notifications** in the user menu.
Delivery is Standard (Google push, needs Google Play services) unless the
user picks **Private (UnifiedPush)** under **Notification settings >
Notification delivery**. Private needs a UnifiedPush distributor app such as
ntfy; the app never moves a Private user back to Google on its own. The
sidecar accepts only public `https://` push endpoints, so a self-hosted ntfy
server needs a public HTTPS name.

## Related

- Daemon sidecar contract: [ircd SIDECARS.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/SIDECARS.md)
- Sidecar process notes: [sidecar/README.md](../sidecar/README.md)
- Gateway flags: [web/docs/DEPLOY.md](../web/docs/DEPLOY.md)
- Android app: [android/README.md](../android/README.md)
