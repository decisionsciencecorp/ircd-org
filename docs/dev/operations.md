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
- [Backup](#backup)
- [Restore](#restore)
- [Upgrades](#upgrades)
- [Event log growth](#event-log-growth)
- [Retention](#retention)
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

With [retention](#retention) on, a backup keeps every message it holds for as long as the backup exists. If you promise users "N days", keep backups (and archived event logs) for N days or less.

## Restore

1. Stop the sidecar (and dsc-ircd, if you restore its files too).
2. Put back the database (remove any stale `-wal` and `-shm` files beside the target first), the upload directories, the VAPID key, and the configs. Owner: the dsc-ircd user. Modes: `0600` files, `0700` directories.
3. Start dsc-ircd, then the sidecar.

What the sidecar does next: it resumes reading the event log from the offset stored in the restored database and skips records it already has by `msgid`. If the event log was replaced or truncated after the backup (new inode or shorter file), it reads the current log from the start; records that were only in the old log are not recovered.

With `[retention] messages_days` set, the sidecar sweeps a restored database at startup, before it serves anything, so expired messages are back on disk but not back in front of users. A rebuild from the event log stores no message older than the window.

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

A sidecar rebuilt from the new file alone does not know the memberships, operators, archive state, and renames recorded only in moved-away files. Keep them for a rebuild ([Retention](#rebuilding-from-archived-logs)).

## Retention

`[retention] messages_days` in the sidecar and `[history] max_age_days` in dsc-ircd set how long messages are served. Set the same number in both. `0` (the default) keeps everything. Details: [configuration.md](configuration.md#retention).

What an operator should know:

- **Expired means no longer served, not erased.** Each process deletes old rows from its own database at startup and hourly. Until you also archive the event log and older backups age out, the server's disks still hold the messages. Use this wording with users:

  > Messages older than the retention period are removed from everything the server hands out: scrollback, search, links, and IRC history. Until the operator also archives or compacts the event log, and until older backups age out, the server's disks still hold them. Anyone who already received a message may have kept a copy. Retention is not secure erasure.

- **The event log is never rewritten.** Every expired message is still in `events.ndjson`. To get old lines off the live disk, archive the log on a schedule (below).
- **Freed database pages keep old bytes.** Neither process sets `secure_delete`. The sidecar's search index keeps removed words in its segments until they merge. The database files do not shrink until you run `VACUUM` with the service stopped.
- **Uploads do not expire.** An expired message loses its file link; the file stays in the Files list until its uploader deletes it.
- **Pinned, saved, and reminded messages expire like any other.** A reminder keeps its own note and shows its message as no longer available.
- **Channel scrollback can be shorter than N days.** dsc-ircd's `max_per_channel` (default 1000) still applies; whichever limit removes a row first wins. The sidecar has no row cap.
- **A mismatch warning** (`[retention] messages_days differs from dsc-ircd [history] max_age_days`) at sidecar startup means the two numbers differ in the dsc-ircd config used as `accounts_file`.

### Archiving the event log

Run this on a schedule you choose, for example monthly, in a maintenance window. It is the [Event log growth](#event-log-growth) procedure:

1. Stop dsc-ircd.
2. Confirm the sidecar has read the whole file (`byte_offset` in `ingest_state` equals the file size, same inode).
3. Move the file into an archive directory (`0700`, owned by the dsc-ircd user, encrypted at rest if it leaves the host).
4. Start dsc-ircd.
5. Delete an archived file once its newest record is more than N days old.

Neither dsc-ircd nor the sidecar does this for you.

### Rebuilding from archived logs

A sidecar rebuilt from the live log alone loses the state recorded only in archived files. To rebuild with it:

1. Stop the sidecar. Move its database (and `-wal`, `-shm`) aside.
2. Concatenate the archives that still exist and the live log, oldest first, into a temporary file with mode `0600`, owned by the dsc-ircd user.
3. Point `event_log` at the temporary file and start the sidecar on the empty database. Wait until `byte_offset` equals the temporary file's size.
4. Stop the sidecar, point `event_log` back at the live log, and start it. It sees a new inode, reads the live log from the start, and skips every record it already has.
5. Delete the temporary file.

With retention on, the rebuild stores no message older than the window, and a reply whose thread root expired stays a reply.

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
| `reminder pass failed`, `link preview job failed` | Worker errors. |
| `retention sweep failed`, `retention sweep panicked` | The hourly retention sweep failed; it retries at the next hour. A failure at startup stops the sidecar (`retention startup sweep`). |
| `[retention] messages_days differs from dsc-ircd [history] max_age_days` | The sidecar and dsc-ircd windows differ. See [Retention](#retention). |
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
| Turn link previews off | `[link_previews] enabled = false`, restart. Stored previews stay. |
| Check disk use | Without `[retention]`, the database grows with history. With it, old messages are deleted, but the file only shrinks after `VACUUM` (service stopped). Uploads grow until deleted, and the event log grows until rotated. |
