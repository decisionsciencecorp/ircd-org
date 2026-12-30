# Operations

Running Toight in production: service units, TLS and reverse proxies, accounts, backup and restore, upgrades, the event log, and monitoring. Install steps are in [INSTALL.md](../INSTALL.md); every setting is in [configuration.md](configuration.md).

## Contents

- [Processes and users](#processes-and-users)
- [Filesystem layout](#filesystem-layout)
- [systemd units](#systemd-units)
- [TLS and reverse proxies](#tls-and-reverse-proxies)
  - [Monolith](#monolith)
  - [Split layout: publishing the sidecar](#split-layout-publishing-the-sidecar)
  - [Content-Security-Policy on a static host](#content-security-policy-on-a-static-host)
- [Accounts](#accounts)
- [Integrations (incoming webhooks)](#integrations-incoming-webhooks)
- [Backup](#backup)
- [Restore](#restore)
- [Upgrades](#upgrades)
- [Event log growth](#event-log-growth)
- [Monitoring](#monitoring)
- [Routine tasks](#routine-tasks)

## Processes and users

| Process | Runs as | Needs |
|---------|---------|-------|
| dsc-ircd | Its own user, for example `dsc-ircd` | Its config, certificates, data directory |
| `toight-sidecar` | **The same user as dsc-ircd** | Read the event log (`0600`) and the session secret; write its own data directory |
| Gateway (optional) | Any unprivileged user, for example `toight` | Read `web/public/` and the CA file for dsc-ircd |
| TLS terminator (nginx or similar) | Its usual user | Public certificates |

The sidecar must share dsc-ircd's user because dsc-ircd creates the event log `0600` and refuses to start if it is group- or world-accessible.

## Filesystem layout

The paths below are the ones used throughout these docs. Any layout works as long as permissions hold.

| Path | Owner | Mode | Contents |
|------|-------|------|----------|
| `/etc/dsc-ircd/config.toml` | `dsc-ircd` | `0600` | Daemon config, including `[[accounts]]` with plaintext passwords |
| `/etc/dsc-ircd/certs/` | `dsc-ircd` | `0700` | Daemon TLS certificate and key |
| `/etc/dsc-ircd/session.key` (and `.nonce`) | `dsc-ircd` | `0600` | Session ticket secret, optional |
| `/var/lib/dsc-ircd/data/` | `dsc-ircd` | `0700` | `events.ndjson`, `org.sqlite3`, `history.sqlite3` |
| `/etc/toight/sidecar.toml` | `dsc-ircd` | `0600` | Sidecar config |
| `/var/lib/toight-sidecar/` | `dsc-ircd` | `0700` | `history.sqlite3` (+ `-wal`, `-shm`), `files/`, `emoji/`, `avatars/`, `vapid.pem` |
| `/srv/toight/public/` | root | readable | Copy of `web/public/` |
| `/srv/toight/gateway/gateway.py` | root | readable | Copy of the gateway, if used |

## systemd units

Examples. Adjust paths, users, and binary locations to your system.

### dsc-ircd

dsc-ircd runs in the foreground and does not daemonize. Its repository does not ship a unit; this is an example. The sidecar unit below expects it to be called `dsc-ircd.service`.

```ini
# /etc/systemd/system/dsc-ircd.service
[Unit]
Description=dsc-ircd
After=network.target

[Service]
User=dsc-ircd
Group=dsc-ircd
ExecStart=/usr/local/bin/ircd --config /etc/dsc-ircd/config.toml
Restart=on-failure
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/var/lib/dsc-ircd

[Install]
WantedBy=multi-user.target
```

To bind a port below 1024 without root, add `AmbientCapabilities=CAP_NET_BIND_SERVICE`.

### Sidecar

```ini
# /etc/systemd/system/toight-sidecar.service
[Unit]
Description=Toight sidecar
After=network.target dsc-ircd.service
Wants=dsc-ircd.service

[Service]
User=dsc-ircd
Group=dsc-ircd
ExecStart=/usr/local/bin/toight-sidecar --config /etc/toight/sidecar.toml
Restart=on-failure
RestartSec=2
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/var/lib/toight-sidecar

[Install]
WantedBy=multi-user.target
```

`ProtectSystem=strict` makes the rest of the filesystem read-only, which is all the sidecar needs for the event log, its config, the accounts file, and the session secret. If you move `files_dir`, `emoji_dir`, `avatars_dir`, or the VAPID key outside `/var/lib/toight-sidecar`, add those paths to `ReadWritePaths`.

The sidecar can start before dsc-ircd has created the event log; it picks the file up when it appears.

### Gateway

```ini
# /etc/systemd/system/toight-gateway.service
[Unit]
Description=Toight gateway
After=network.target

[Service]
User=toight
ExecStart=/usr/bin/python3 /srv/toight/gateway/gateway.py \
  --listen 127.0.0.1:8080 \
  --public /srv/toight/public \
  --irc-upstream wss://127.0.0.1:7668/ \
  --irc-ca /etc/toight/ircd-cert.pem --irc-tls-name localhost \
  --api-upstream http://127.0.0.1:7680 \
  --workspace "Example" --default-channel '#general' \
  --quiet
Restart=on-failure
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict

[Install]
WantedBy=multi-user.target
```

`/etc/toight/ircd-cert.pem` is a readable copy of dsc-ircd's **certificate** (never its key), used to verify the upstream. With a publicly trusted certificate on dsc-ircd, drop `--irc-ca` and `--irc-tls-name`.

Enable and start:

```bash
systemctl daemon-reload
systemctl enable --now toight-sidecar toight-gateway
```

## TLS and reverse proxies

Neither the sidecar nor (by default) the gateway terminates public TLS. Put a TLS terminator with a publicly trusted certificate in front of whatever browsers reach. Browsers and the Android app do not accept self-signed certificates for the page.

### Monolith

nginx in front of the gateway, which serves the pages and proxies `/irc` and `/api`. The full nginx server block is in [web/docs/DEPLOY.md](../../web/docs/DEPLOY.md#3-nginx). Points that matter:

- Forward WebSocket upgrades on `/irc` and keep `Origin` and `Sec-WebSocket-Protocol` unchanged.
- Long read timeouts on `/irc` (IRC sessions last hours).
- `client_max_body_size` at least the gateway's `--max-body` (25 MiB by default) and the sidecar's `max_upload_bytes`.
- A read timeout above 25 s on `/api` for the change feed long poll. nginx's default of 60 s is enough.
- Set dsc-ircd `allowed_origins` to the public page origin. Leave the sidecar's `cors_origin` unset.
- Raise dsc-ircd `[limits] max_clients_per_ip` (default 32): every browser connects from the gateway's address.

### Split layout: publishing the sidecar

In a split install the browser reaches the sidecar directly at `apiUrl`. Publish it behind a TLS terminator; the sidecar itself stays on loopback. Example: `apiUrl` is `https://irc.example.com/history`.

```nginx
location /history/ {
    proxy_pass http://127.0.0.1:7680/;   # the trailing slash strips /history
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_read_timeout 60s;              # above the 25 s change feed wait
    client_max_body_size 25m;            # at least max_upload_bytes
}
```

Set `cors_origin` in the sidecar config to the page origin (for example `https://chat.example.com`). Do not add CORS headers in nginx; the sidecar answers preflights itself.

dsc-ircd's WSS listener must also be reachable by browsers with a trusted certificate: either give the listener such a certificate and bind it publicly, or put a WebSocket-capable TLS proxy in front of it that keeps `Origin` and `Sec-WebSocket-Protocol` unchanged. Set `allowed_origins` to the page origin.

### Content-Security-Policy on a static host

The gateway sends a strict CSP that allows connections only to its own host. A static host for a split install should send its own headers. A policy that fits the web client, with the example hosts above:

```text
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self';
  img-src 'self' data: blob:; font-src 'self';
  connect-src 'self' wss://irc.example.com:7668 https://irc.example.com;
  object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
```

`blob:` in `img-src` is needed for files, avatars, custom emoji, and preview images, which the client fetches with its token and shows from `blob:` URLs. Serve `sw.js` from the site root and serve `/config.json` without long-lived caching.

## Accounts

Accounts are the `[[accounts]]` entries in the dsc-ircd config. There is no admin UI and no API to manage them.

To add, remove, rename, or change the password of an account:

1. Edit `[[accounts]]` in the dsc-ircd config. In org mode every name must be a valid nick (ASCII letters, digits, `_`, `-`) and unique ignoring case.
2. Restart dsc-ircd. It reads accounts only at startup. A restart disconnects everyone; clients reconnect on their own.
3. Restart the sidecar, which also reads accounts only at startup.

Notes:

- Removing an account does not delete its messages, files, or other rows.
- Bearer sessions are not checked against the account list after login. Without `persist_sessions`, the restart in step 3 ends them. With `persist_sessions = true` they are reloaded at startup and stay valid until they expire, so delete the account's rows from the `sessions` table while the sidecar is stopped: `DELETE FROM sessions WHERE account = 'alice' COLLATE NOCASE`.
- Changing a password does not end existing bearer sessions. See [auth.md](auth.md#sign-out-and-revocation).
- An account's channel memberships live in dsc-ircd's org store and in the sidecar's `members` table. Kick the account from channels (offline kick works in org mode) before removing it if you want the member lists clean.
- User groups (`[[groups]]`) and `group_admins` name accounts too. Update them when accounts change.
- `[[integrations]]` names bot accounts and `@account` destinations. The sidecar refuses to start if one of them is no longer in the accounts file.

## Integrations (incoming webhooks)

An outside tool posts with `POST /api/v1/hooks/<name>` and a bearer token, and the message appears from a bot account. Keys and startup checks: [configuration.md](configuration.md#integrations). The route: [API.md § Incoming webhooks](../../sidecar/docs/API.md#incoming-webhooks). Integrations need scheduled send configured (`session_secret_file` and `irc_upstream`).

### Add an integration

1. Add a bot account to the dsc-ircd config with a random password that nobody is given (the sidecar never uses it):

   ```bash
   python3 - /etc/dsc-ircd/config.toml deploy-bot <<'PY2'
   import os, secrets, sys
   fd = os.open(sys.argv[1], os.O_WRONLY | os.O_APPEND)
   with os.fdopen(fd, "a") as f:
       f.write(f'\n[[accounts]]\nname = "{sys.argv[2]}"\npassword = "{secrets.token_urlsafe(24)}"\n')
   PY2
   ```

   Use a new account for each integration. Never a person's account, and never one an IRC bot program also signs in with.
2. Restart dsc-ircd.
3. Generate the token on the host into a `0600` file and print only its hash. Neither command prints the token:

   ```bash
   umask 077
   head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > /root/deploys.token
   tr -d '\n' < /root/deploys.token | sha256sum | cut -d' ' -f1
   ```

4. Add an `[[integrations]]` entry to the sidecar config with that hash in `token_sha256`, after the plain keys.
5. Restart the sidecar. Check `journalctl -u toight-sidecar` for `integrations=N` in the `toight-sidecar listening` line.
6. Put the token in the tool's secret store (CI secret, monitoring credential), then delete the file: `shred -u /root/deploys.token` (or `rm`).

Test from the host without putting the token on the command line, using a header file:

```bash
umask 077
printf 'Authorization: Bearer %s\n' "$(cat /root/deploys.token)" > /root/deploys.hdr
curl -sS -H @/root/deploys.hdr -H 'Content-Type: application/json' \
  -d '{"text": "Hello from the deploy hook"}' https://chat.example.com/api/v1/hooks/deploys
rm /root/deploys.hdr
```

`202 {"id": ..., "status": "queued"}` means queued, not delivered. The first message to a channel joins the bot to it.

### Rotate a token

Generate a new token as in step 3, replace `token_sha256`, restart the sidecar, and update the tool. The old token stops working at once. dsc-ircd needs no restart.

### Turn an integration off

| Scope | How |
|-------|-----|
| One channel | A channel operator kicks the bot (`/kick deploy-bot`). Requests for that channel then get `409` and the bot is never rejoined automatically. |
| Everything | Set `enabled = false` (requests get `401`), or remove the entry. Restart the sidecar. Queued rows for a removed or disabled integration fail instead of posting. |

To let a kicked bot back into a channel: remove the channel from `destinations`, restart the sidecar, add it back, and restart again. The next delivery joins once. An invitation alone does not bring it back, because the bot only joins during a delivery.

To limit which networks can reach the hooks, add a proxy rule for `/api/v1/hooks/` (for example nginx `allow` / `deny`). The sidecar cannot do this itself: behind the gateway every request comes from `127.0.0.1`.

### Failures

The sender gets `202` before delivery and learns nothing more. A failed delivery is logged, never retried, and never resent:

```text
WARN webhook message failed id=913 integration=deploys destination=#deploys reason="..." failed_total=3
```

The line names the integration, the destination, and the reason (the step and the IRC server's answer), never the message text. Refused requests log `webhook request refused` (with the integration only when the name exists), and accepted ones `webhook message queued`. The text is cleared from the database once a row is finished, and finished rows are deleted after 30 days.

## Backup

Back up both dsc-ircd and the sidecar. The sidecar database holds DMs and everything stored only in the sidecar; dsc-ircd holds channels, memberships, and channel history.

| Item | Why | How |
|------|-----|-----|
| Sidecar database | All sidecar data | SQLite online backup (below). Do not copy the file alone while the sidecar runs: it uses WAL mode. |
| `files_dir`, `emoji_dir`, `avatars_dir` | Uploads, custom emoji, avatars | File copy. Keep modes `0700` / `0600`. |
| `vapid_key_file` | Losing it invalidates every push subscription | File copy |
| Sidecar config | | File copy |
| dsc-ircd config, certificates, `session.key` (and `.nonce`) | | File copy |
| dsc-ircd `org.sqlite3`, `history.sqlite3` | Channels, members, operators, channel history | As the dsc-ircd docs describe (stop the daemon before copying `org.sqlite3`) |
| Event log | Lets the sidecar rebuild messages | File copy. Holds DMs: protect it like the database. |

Sidecar database, while running:

```bash
sqlite3 /var/lib/toight-sidecar/history.sqlite3 \
  ".backup '/var/backups/toight/history.sqlite3'"
chmod 600 /var/backups/toight/history.sqlite3
```

Take the database backup and the upload directories close together. A file row without its bytes, or bytes without a row, is the result of a gap.

Every backup contains direct messages and secrets. Encrypt it and restrict access.

## Restore

1. Stop the sidecar (and dsc-ircd, if you restore its files too).
2. Put back the database (remove any stale `-wal` and `-shm` files beside the target first), the upload directories, the VAPID key, and the configs. Owner: the dsc-ircd user. Modes: `0600` files, `0700` directories.
3. Start dsc-ircd, then the sidecar.

What the sidecar does next: it resumes reading the event log from the offset stored in the restored database and skips records it already has by `msgid`. If the event log was replaced or truncated after the backup (new inode or shorter file), it reads the current log from the start; records that were only in the old log are not recovered.

**If the sidecar database is lost** but the event log is intact, start the sidecar with an empty database. It replays the whole log and rebuilds messages, DMs, threads, reactions, edits, deletes, memberships, operator and archive state, renames, unread markers, Activity, and the search index. It does not rebuild what never went through the log: uploads, pins, saves, bookmarks, drafts, scheduled messages, reminders, profiles, custom emoji, API-made user groups, preferences, mutes, sidebar sections, group-DM names, channel descriptions, push subscriptions, and link previews. Replayed messages older than 10 minutes do not trigger pushes or preview fetches.

## Upgrades

1. Read the release notes or commit log for config changes.
2. Back up (above).
3. **dsc-ircd** (if upgrading): build from the `org-chat` branch and restart it. The sidecar ignores unknown fields; a record with an unknown version is skipped with a warning, which means the sidecar is older than the daemon's log format.
4. **Sidecar:** build (`cargo build --release` in `sidecar/`), stop the service, replace the binary, start it. Schema changes are applied automatically at startup and are idempotent. Downgrading is not supported: keep the pre-upgrade database backup if you may need to roll back.
5. **Web client:** replace the contents of the document root with the new `web/public/`. Keep your `config.json`. The service worker fetches network first, so open pages pick up the new files on the next load. If `config.json` gains keys you want, add them.
6. **Gateway:** replace `gateway.py` and restart it.
7. **Android:** install the new APK. The device config file stays.

Without `persist_sessions`, a sidecar restart signs everyone out of the sidecar; pages in ticket mode then show the login screen on their next reconnect or reload.

## Event log growth

dsc-ircd appends to the event log forever. It has no rotation, size cap, or reload. To start a new log:

1. Stop dsc-ircd.
2. Check that the sidecar has read the whole file. Compare the stored offset with the file size; they must be equal:

   ```bash
   sqlite3 /var/lib/toight-sidecar/history.sqlite3 'SELECT byte_offset, inode FROM ingest_state'
   stat -c '%s %i' /var/lib/dsc-ircd/data/events.ndjson
   ```

3. Move the file away (keep it protected; it holds DMs, and it is what a rebuild would need).
4. Start dsc-ircd. It creates a new file `0600`.

The sidecar notices the new inode and reads the new file from the start. Do not truncate or replace the log while dsc-ircd runs, and do not replace it before the sidecar has caught up: unread records in the old file are never ingested.

## Monitoring

| Signal | How |
|--------|-----|
| Sidecar up | `GET /health` answers `200 {"ok": true}` without auth. It does not check the database or ingest. |
| Ingest caught up | `byte_offset` in `ingest_state` equals the event log size (query above). It may lag by up to `poll_ms` plus processing time. |
| Gateway up | `GET /config.json` answers `200`. |
| Process state | `systemctl status`, `journalctl -u toight-sidecar -u toight-gateway` |

There is no metrics endpoint. Log lines worth alerting on:

| Message | Meaning |
|---------|---------|
| `event log ingest failed; retrying` | Ingest error (for example the log became unreadable). Retries every poll. |
| `skipping event log record with unknown version` | dsc-ircd writes a newer format than this sidecar understands. Upgrade the sidecar. |
| `event log replaced or truncated; reading from the start` | Expected after a log rotation; otherwise investigate. |
| `skipping oversized event log line` | A line over 4 MiB, which is not a real record. |
| `push delivery pass failed`, `VAPID signing failed`, `push subscription keys unusable` | Web Push problems. |
| `scheduled send pass failed`, `scheduled message failed` | Scheduled send problems. Failed rows also show their reason to the author. |
| `scheduled messages interrupted by a restart` | Deliveries in progress at shutdown were marked failed. |
| `webhook message failed`, `webhook delivery pass failed`, `webhook delivery: prepare failed` | Incoming webhook delivery problems. See [Integrations](#failures). |
| `webhook request refused` | A webhook request with a wrong token, an unknown name, or a disabled integration. Many in a row may be someone guessing. |
| `webhook deliveries interrupted by a restart` | Webhook deliveries in progress at shutdown were marked failed. |
| `reminder pass failed`, `link preview job failed` | Worker errors. |
| `session store write failed` | Persistent sessions could not be written; the in-memory table stays authoritative until restart. |
| `query failed` | An API query failed; the client got `500`. |
| `login rate limited` | Repeated failed logins. |
| `accounts file is group/world accessible; chmod 600 it` | Fix the file mode. |

## Routine tasks

| Task | Steps |
|------|-------|
| Revoke all IRC tickets | Write a new nonce to `<session_secret_file>.nonce` (`0600`), restart dsc-ircd and the sidecar. |
| Sign everyone out of the sidecar | Restart the sidecar with `persist_sessions = false`, or stop it and run `DELETE FROM sessions` on its database. |
| Rotate the VAPID key | Stop the sidecar, move the key file away, start it (a new key is generated). Existing subscriptions stop working. A web client that already has notification permission replaces its subscription with one for the new key the next time it syncs push, for example at the next sign-in. |
| Rotate a webhook token | See [Rotate a token](#rotate-a-token). |
| Turn link previews off | `[link_previews] enabled = false`, restart. Stored previews stay. |
| Check disk use | The database grows with history (nothing is pruned), uploads grow until deleted, and the event log grows until rotated. |
