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
- [Incoming webhooks](#incoming-webhooks)
- [Link previews](#link-previews)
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

## Incoming webhooks

| Symptom | Cause and fix |
|---------|---------------|
| Every request gets `401` | The answer is the same for a wrong or missing token, an unknown name, and `enabled = false`. Check the URL name, that the header is `Authorization: Bearer <token>`, and that `token_sha256` is the SHA-256 of the token without a trailing newline. A token in the URL is never accepted. |
| `429` | Too many refused requests (5 per name, 100 overall per minute; even a correct token waits), more than 10 messages in a burst or 1 per second, or 100 messages already waiting. Wait for `Retry-After`. |
| `403 destination not allowed` | `to` is not in the integration's `destinations`. Names are compared without case. A request without `to` and an integration without `default_destination` gets `400`. |
| `409 the integration was removed from #channel` | Someone kicked the bot or it left. See [Turn an integration off](operations.md#turn-an-integration-off) to let it back. |
| `409 duplicate message` | The same text was accepted from this integration in the last 10 seconds. |
| `202`, but nothing appears | Read `journalctl -u toight-sidecar` for `webhook message failed`. The reason names the step: the ticket sign-in (secret or nonce mismatch, as for scheduled send), the TLS connection to `irc_upstream`, or the channel (for example `+i` or a ban). |
| Sidecar does not start, error mentions `[[integrations]]` | A startup check failed: missing `session_secret_file` or `irc_upstream`, a bad or duplicate `token_sha256`, an account not in the accounts file, a destination not listed, or a key misspelled (unknown keys inside an entry are refused). See [configuration.md](configuration.md#integrations). |
| The bot keeps signing in and out, or a program logs "Session replaced" | Every delivery signs the bot in, and that replaces any other connection of the same account. Give the integration its own account. |

## Link previews

| Symptom | Cause and fix |
|---------|---------------|
| No previews at all | `[link_previews] enabled = false`, the person turned previews off for themselves, or the sidecar host cannot reach the sites (outbound firewall, DNS). |
| No preview for an internal site | By design: only public addresses on ports 80 and 443 are fetched. |
| No preview for a link | At most three links per message are previewed, links inside code are skipped, and a page with neither a title nor a description produces no card. Failures are cached for an hour. |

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
