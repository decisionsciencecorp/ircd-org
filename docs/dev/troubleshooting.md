# Troubleshooting

Symptoms, likely causes, and checks. Start with the browser's developer console and network tab, then the service logs (`journalctl -u toight-sidecar`, the gateway's stderr, dsc-ircd's log).

## Contents

- [Sign-in](#sign-in)
- [Connection and WebSocket](#connection-and-websocket)
- [Sidecar features missing or failing](#sidecar-features-missing-or-failing)
- [Sidecar does not start](#sidecar-does-not-start)
- [History and ingest](#history-and-ingest)
- [Notifications](#notifications)
- [Scheduled send](#scheduled-send)
- [Link previews](#link-previews)
- [Calls](#calls)
- [Gateway](#gateway)
- [Android app](#android-app)

## Sign-in

| Symptom | Cause and fix |
|---------|---------------|
| "This page is not using an encrypted connection, so sign-in was blocked to keep your password private." | `ircUrl` resolved to `ws:`. Serve the page over HTTPS and use a `wss:` URL. `allowInsecure: true` exists only for labs. |
| "Sign-in failed. Check your account name and password." | Wrong credentials, or the account is not in dsc-ircd's `[[accounts]]`. dsc-ircd reads accounts only at startup: restart it after editing. |
| "Sign-in failed. The server requires an encrypted connection." | dsc-ircd has `require_tls_for_auth` and the connection reached it without TLS. Check that the gateway or proxy uses `wss://` to dsc-ircd. |
| "Sign-in failed. The server does not offer password sign-in." | dsc-ircd has no `[[accounts]]`, so it does not advertise SASL. |
| "Too many sign-in attempts. Try again in a minute." | The sidecar's login rate limit (5 failures per name, 100 overall, per minute). Wait. |
| "Your saved sign-in has ended. Sign in again." | The stored bearer token expired or was revoked, or the sidecar restarted without `persist_sessions`. |
| Signed in to chat, but sidecar features say sign-in failed | The sidecar's `accounts_file` does not hold the same accounts as dsc-ircd, or the sidecar was not restarted after an account change. |
| A reload always returns to the login screen | Expected without session tickets. Set `session_secret_file` on both dsc-ircd and the sidecar ([INSTALL.md](../INSTALL.md#reload-safe-sign-in-optional)). |
| Reload signs in, then immediately asks for the password | Tickets are minted by the sidecar but refused by dsc-ircd: only one side has `session_secret_file`, the two point at different files, or a nonce file changed and only one service was restarted. |
| Nick error `432 ... Nickname must match your account name` | Org mode binds the nick to the account. The web client uses the account name; other IRC clients must too. |

## Connection and WebSocket

| Symptom | Cause and fix |
|---------|---------------|
| "Could not reach the chat server." and the WebSocket fails at once | dsc-ircd refused the `Origin`. `[websocket] allowed_origins` must contain the exact page origin (scheme, host, and port if not 443). An empty list denies every browser. |
| Same, behind the gateway | The gateway's `--allowed-origin` list (if set) does not include the origin, or the gateway cannot verify dsc-ircd's certificate (`--irc-ca`, `--irc-tls-name`). The gateway logs `irc upstream handshake failed`. |
| WebSocket fails only through nginx | nginx is not forwarding the upgrade (`Upgrade` and `Connection` headers), or rewrites `Origin` or `Sec-WebSocket-Protocol`. |
| Connections drop after about a minute of quiet | A proxy read timeout on `/irc` is too short. Use a long one (for example `proxy_read_timeout 1h`). |
| Users are disconnected with a "Session replaced by a new connection" quit | dsc-ircd allows one connection per account. Another tab, device, or a scheduled-send delivery signed in as the same account. The web client reconnects on its own. |
| New connections are refused when many people are online | Behind the gateway every connection comes from one address. Raise dsc-ircd `[limits] max_clients_per_ip` (default 32). |
| Disconnected while pasting or sending fast | dsc-ircd's flood limit. Keep `sendLimit` in `/config.json` below `flood_lines_per_window` (default 30 per 10 s). |

## Sidecar features missing or failing

| Symptom | Cause and fix |
|---------|---------------|
| No DMs history, threads, search, or files at all | `apiEnabled` is not `true` in `/config.json`, or `/config.json` is missing (the defaults turn sidecar features off). With the gateway, pass `--api-upstream`. |
| The console shows CORS errors (split layout) | The sidecar's `cors_origin` is not exactly the page origin. It allows one origin, never `*`. Do not add CORS headers in the proxy as well. |
| API calls answer `502 {"error": "api upstream unavailable"}` | The gateway cannot reach `--api-upstream`. Is the sidecar running and bound where the gateway expects? |
| API calls answer `404 {"error": "api not configured"}` | The gateway has no `--api-upstream`. |
| Uploads fail with "That file is too large to upload." | Over `max_upload_bytes`, the gateway's `--max-body`, or the proxy's `client_max_body_size`. Raise all three together. |
| Live updates arrive only after about 15 seconds | The change feed long poll is failing (the reconcile poll still works). A proxy timeout below 25 s on `/api`, or a proxy that buffers the response. |
| A feature is hidden after an upgrade of the web client only | The sidecar is older and answers `404` for the route. Upgrade the sidecar too. |
| Someone still sees a channel's history after leaving | They are still a member in the sidecar's view: the `PART` or `KICK` has not been ingested yet, or the record was not written (event log off). |

## Sidecar does not start

The reason is printed on stderr. Common ones:

| Message contains | Fix |
|------------------|-----|
| `parse config` | TOML syntax. Remember that keys after a `[table]` belong to that table. |
| `read accounts file` | `accounts_file` path or permissions. |
| `session secret ... group/world accessible; chmod 600 it` | `chmod 600` the secret (and its `.nonce`). The sidecar never changes it. |
| `session secret must hold at least 32 bytes` | Create the secret as shown in INSTALL.md. |
| `irc_upstream needs session_secret_file` | Scheduled send needs tickets. |
| `cors_origin must be one exact origin` | Set a full origin such as `https://chat.example.com`, or remove the key. |
| `push.subject must be a mailto: or https:// contact URL` | Fix `[push] subject`. |
| `calls.` in the message | A `[calls]` key is wrong: unknown key, `turn_urls` not `turn:`/`turns:`, `turn_secret_file` missing while `turn_urls` is set, or a value out of range. See [configuration.md](configuration.md#calls). |
| `calls.turn_secret_file ... group/world accessible` or `must hold at least 32 characters` | `chmod 600` the secret file (owned by the sidecar's user) and make sure it holds at least 32 printable characters, such as `openssl rand -hex 32`. The sidecar never changes it. |
| VAPID key refused | An existing key file is readable by group or others. `chmod 600` it. |
| `bind ...` | The address is in use or not allowed. |
| `chmod 700` / `open db` errors | The sidecar user cannot create or own the database directory. |

A misspelled top-level key is not an error: it is ignored and the default applies. Compare your file with [configuration.md](configuration.md#top-level-keys).

## History and ingest

| Symptom | Cause and fix |
|---------|---------------|
| Nothing new appears in DMs, search, or Activity | The sidecar is not reading the log. Check that `event_log` matches dsc-ircd's `[event_log] path`, that `[event_log] enabled = true`, and that the sidecar runs as dsc-ircd's user. Compare `ingest_state.byte_offset` with the file size ([operations.md](operations.md#event-log-growth)). |
| Log: `skipping event log record with unknown version` | dsc-ircd writes a newer record format. Upgrade the sidecar. |
| Log: `event log replaced or truncated; reading from the start` | The log was rotated or replaced. Expected after a planned rotation. |
| DMs to an offline person are refused (`401` from dsc-ircd) | Offline DMs need org mode **and** the event log on dsc-ircd, and the person must be a configured account. |
| An edit shows as a second message after reload | dsc-ircd is not in org mode, so the edit line was stored in channel history. |
| Old channel messages cannot be scrolled to | Channel scrollback comes from dsc-ircd and is capped by `[history] max_per_channel` (default 1000). Search and message links still reach older messages through the sidecar. |
| A DM sent before the sidecar was set up is missing | The sidecar only knows what is in the event log. Messages from before the log was enabled were never written. |

## Notifications

| Symptom | Cause and fix |
|---------|---------------|
| No **Enable notifications** option, or it says unavailable | The sidecar has no `[push]` (push routes answer `404`), the page is not on HTTPS, or the browser has no Push API. In-page notifications still work while the tab is open. |
| Notifications enabled but none arrive | Check the sidecar log for push errors. The recipient may have muted the conversation, be in do-not-disturb or quiet hours, or have the level set to mentions only. Messages older than 10 minutes when ingested are never pushed. |
| Notifications stopped for everyone | The VAPID key changed. Each client must subscribe again (it does so when it syncs push with permission already granted). |
| "full" when enabling | The account has 10 subscriptions. Sign out on old devices, or they are removed when their push service answers `404` or `410`. |
| Notifications show no message text | Expected: `push_preview` is off by default. |

## Scheduled send

| Symptom | Cause and fix |
|---------|---------------|
| **Schedule for later** does not appear | `irc_upstream` is not set (`/v1/scheduled` answers `404`). It also needs `session_secret_file`. |
| Rows fail with a TLS or connection reason | `irc_upstream` must be reachable from the sidecar host; use `irc_ca_file` and `irc_tls_name` for a self-signed daemon certificate. |
| Rows fail with an origin error | The worker sends no `Origin`. dsc-ircd must keep `allow_missing_origin = true` (the default). |
| Rows fail with a sign-in error | The ticket was refused: the sidecar and dsc-ircd do not share the same secret and nonce. |
| A row says it may or may not have been delivered | The sidecar stopped during delivery. Check the conversation before retrying. |

## Link previews

| Symptom | Cause and fix |
|---------|---------------|
| No previews at all | `[link_previews] enabled = false`, the person turned previews off for themselves, or the sidecar host cannot reach the sites (outbound firewall, DNS). |
| No preview for an internal site | By design: only public addresses on ports 80 and 443 are fetched. |
| No preview for a link | At most three links per message are previewed, links inside code are skipped, and a page with neither a title nor a description produces no card. Failures are cached for an hour. |

## Calls

See [calls.md](calls.md) for setup.

| Symptom | Cause and fix |
|---------|---------------|
| No **Call** button in a DM | The sidecar has no `[calls]` table or `enabled = false` (`GET /v1/calls/config` answers `404`), the sidecar is older than the web client, or the conversation is a channel or group DM. Calls are 1:1 only. |
| "Microphone blocked" or the browser never asks for the microphone | The gateway runs without `--calls`, so it sends `Permissions-Policy: microphone=()`. With a static host, its `Permissions-Policy` must allow `microphone=(self)`. The page must be on HTTPS. Otherwise the person denied the permission in the browser's site settings. |
| The call rings and connects, but there is no audio, or it ends as **failed** | Media cannot flow. Without TURN, two people behind different NATs cannot connect. With TURN: check that UDP 3478 (and TCP 5349 for `turns:`) and coturn's relay port range are open, that `external-ip` is set when coturn is behind NAT, that coturn's secret equals the sidecar's `turn_secret_file`, and that the host and port in `turn_urls` are right. coturn's log shows `401` for a secret mismatch. |
| Works on the office network, fails from phones on mobile data | The same TURN problem: on one LAN the peers connect directly. |
| `turns:` fails, `turn:` works | coturn's certificate is missing, expired, or not readable by coturn. |
| The other side shows **busy** | They are already in a call or ringing on another call. |
| The call ended by itself after about 40 seconds of silence on one side | That side stopped polling (closed tab, sleeping phone, lost network). The call ends as **lost**. |
| Calls end when the phone screen turns off or the app goes to the background | A known limit: calls need the page in the foreground on phones. |
| Calls drop every time the sidecar restarts | Call state lives in memory. Open calls end with reason **restart**. |
| No ring notification when the app is closed | Push is not configured, the person has notifications off or is in do-not-disturb, or the ring window passed before delivery. |
| Signaling requests time out behind a proxy | `/api` must allow long polls over 25 s. See [operations.md](operations.md#tls-and-reverse-proxies). |

## Gateway

| Message | Fix |
|---------|-----|
| `gateway: refusing plain ws:// upstream for IRC` | Use `wss://`, or `--allow-plain-upstream` in a lab. |
| Refuses to listen on a public address | Plain HTTP is loopback only. Put TLS in front, use `--tls-cert`/`--tls-key`, or (not recommended) `--insecure-public-http`. |
| `gateway: public dir not found` | Fix `--public`. |
| Browser shows `502 chat server unavailable` | The gateway cannot connect to or complete the handshake with dsc-ircd. See its log line. |
| Images, avatars, or emoji do not load with another static host | That host's CSP lacks `blob:` in `img-src`. |

## Android app

| Symptom | Cause and fix |
|---------|---------------|
| Setup screen with a reason | The config file is missing, too large, or `origin` is not a bare `https://` origin. The screen shows the path it checked. |
| Blank page or certificate error | The origin's certificate is not trusted by the device's system CAs. The app does not accept user-installed CAs. |
| Standard delivery unavailable | No Google Play services, or a build with `-Ptoight.fcm=false`. Use Private delivery with a UnifiedPush distributor. |
| Private delivery fails | No distributor app installed, or a self-hosted distributor without a public HTTPS name (the sidecar accepts only public `https://` endpoints). |
| File downloads do not open | A known limit: the app shows a hint to use a browser. |

More: [android/README.md](../../android/README.md).
