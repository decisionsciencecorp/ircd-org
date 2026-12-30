# Calls

Toight can run **1:1 audio calls in DMs**. This page covers how calls work, how to turn them on (sidecar, TURN server, firewall, gateway), how to check them, and what they do not do. The design and the plan for later slices are in [calls-design.md](calls-design.md). Routes are in the sidecar [API reference](../../sidecar/docs/API.md#calls).

Calls are **off** unless the sidecar config has a `[calls]` table. With calls off, every `/v1/calls` route answers `404` and the client shows no Call button.

## Contents

- [What a call is](#what-a-call-is)
- [How it works](#how-it-works)
- [Turning calls on](#turning-calls-on)
  - [1. Ports and firewall](#1-ports-and-firewall)
  - [2. The shared TURN secret](#2-the-shared-turn-secret)
  - [3. coturn](#3-coturn)
  - [4. The TURN certificate](#4-the-turn-certificate)
  - [5. The sidecar](#5-the-sidecar)
  - [6. The microphone permission](#6-the-microphone-permission)
  - [7. Android](#7-android)
- [Without TURN](#without-turn)
- [Checking it works](#checking-it-works)
- [Operating](#operating)
- [What calls do not do](#what-calls-do-not-do)
- [Differences from the design note](#differences-from-the-design-note)

## What a call is

- A call belongs to one DM. Either person presses **Call** in the DM header. The other person's open tabs show a ringing banner. With push set up, their closed app gets an "X is calling" notification.
- A ring nobody answers in `ring_secs` (default 45) becomes a missed call. Declining, hanging up, a lost connection, and a sidecar restart also end the call.
- The DM gets one line, "started a call in Toight". Toight shows it as "Call · 12 min", "Missed call", "Declined", and so on. People on ordinary IRC clients see the plain text and cannot join.
- **Audio only.** Video, group calls, screen sharing, recording, and phone numbers are not in this version.

## How it works

```text
 browser A ──HTTPS /api/v1/calls──► sidecar ◄──HTTPS /api/v1/calls── browser B
     │          (ringing, setup messages, TURN credentials)               │
     └───────── audio (DTLS-SRTP), direct or via coturn ◄─────────────────┘
```

- **Audio goes browser to browser** over WebRTC, encrypted with DTLS-SRTP. When two networks cannot connect directly, coturn relays the encrypted packets. coturn cannot decrypt them. No Toight process handles audio.
- **The sidecar runs the call.** It holds call state in memory: ringing, active, or ended. It writes each change to the `calls` table so the DM line can show the outcome later. It passes the WebRTC setup messages (offer, answer, network candidates) between the two browsers through `POST` and `GET /v1/calls/{id}/signal`. It keeps them in memory only until they are delivered. It never stores them, never logs them, and never reads them beyond their size.
- **Call setup never goes over IRC.** Setup messages contain people's IP addresses, and dsc-ircd's event log keeps everything forever. dsc-ircd is unchanged. The only IRC traffic is the caller's DM line, `@+dsc/call=<id> PRIVMSG bob :started a call in Toight`.
- **Who may call or join:** only the two accounts of the DM. Anyone else gets `404`. Identity comes from the bearer session, never from the request body.
- **Devices.** A call rings on every signed-in tab and device of the callee. The first to answer takes it. Only the session that started the call and the session that answered it may send setup messages. Another session of the same account sees the call and can hang up, and nothing more.
- **TURN credentials** are time-limited ("TURN REST"). The username is `<expiry_unix>:<account>`, and the password is an HMAC of the username keyed with a secret shared with coturn. The sidecar mints one only for the session that started or answered a call, sends it only in that response, and never logs it.

## Turning calls on

You need a public host name with a trusted certificate (the chat host's works), root on the server, and coturn (packaged as `coturn` on Debian and Ubuntu). Every step below is required for a real install, except where it says otherwise.

### 1. Ports and firewall

| Port | Protocol | For | Needed? |
|------|----------|-----|---------|
| 443 | TCP | The web client, as today | Already open |
| 3478 | UDP and TCP | STUN and TURN | Yes, for calls between different networks |
| 5349 | TCP | TURN over TLS, for networks that block UDP | Strongly recommended |
| 49160–49260 | UDP | Relayed audio (about 50 calls at once; widen for more) | Yes |

With `ufw`:

```bash
ufw allow 3478/udp
ufw allow 3478/tcp
ufw allow 5349/tcp
ufw allow 49160:49260/udp
```

dsc-ircd and the sidecar stay on loopback. A network that allows only TCP 443 outbound still cannot make calls in this version.

### 2. The shared TURN secret

The sidecar and coturn share one secret. Generate it on the server, keep it in a `0600` file the sidecar's user can read, and never print it or put it in a repository.

```bash
install -d -m 0755 /etc/toight
runuser -u dsc-ircd -- sh -c 'umask 077; openssl rand -hex 32 > /etc/toight/turn.secret'
```

The sidecar refuses to start if the file is readable by group or others, holds fewer than 32 characters, or contains spaces. It ignores a trailing newline.

### 3. coturn

coturn reads its secret from its own config. **Check which option your coturn has:**

```bash
turnserver --help 2>&1 | grep -i 'auth-secret'
```

Most versions have only `static-auth-secret=<value>`. Some newer builds also have a file option. If yours lists a file option, you may point it at a copy of the secret that coturn's user can read. Otherwise write the value into coturn's config with a script, so it never appears on the terminal.

`/etc/turnserver.conf` (replace `chat.example.com`):

```text
listening-port=3478
tls-listening-port=5349
min-port=49160
max-port=49260
realm=chat.example.com
use-auth-secret
cert=/etc/coturn/fullchain.pem
pkey=/etc/coturn/privkey.pem
fingerprint
no-cli
no-multicast-peers
no-tcp-relay
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.0.0.0-192.0.0.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=198.18.0.0-198.19.255.255
denied-peer-ip=240.0.0.0-255.255.255.255
denied-peer-ip=::1
denied-peer-ip=::ffff:0.0.0.0-::ffff:255.255.255.255
denied-peer-ip=64:ff9b::-64:ff9b::ffff:ffff
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff
```

> **The `denied-peer-ip` lines are not optional.** Without them, anyone who holds a TURN credential (every signed-in person who starts a call) can use coturn to reach services on the server's loopback and private network, including the sidecar on `127.0.0.1:7680` and dsc-ircd on `127.0.0.1:7668`. Treat this as seriously as not reusing sample passwords. If the server also sits on a private network (a cloud VPC, a provider's NAT), deny that range too, and set `external-ip=<public address>/<private address>` so coturn announces the public address.

Then append the secret without printing it, and make the file readable only by root and coturn's group (`turnserver` on Debian and Ubuntu; check with `systemctl show -p Group coturn` or `ps -o group= -C turnserver`):

```bash
python3 - <<'PY'
secret = open("/etc/toight/turn.secret").read().strip()
with open("/etc/turnserver.conf", "a") as f:
    f.write("\nstatic-auth-secret=" + secret + "\n")
PY
chown root:turnserver /etc/turnserver.conf
chmod 0640 /etc/turnserver.conf
systemctl enable --now coturn
systemctl restart coturn
```

Older Debian and Ubuntu packages also need `TURNSERVER_ENABLED=1` in `/etc/default/coturn` before the service starts.

### 4. The TURN certificate

`turns:` on port 5349 needs a certificate browsers trust for the host name in `turn_urls`. Copy the chat host's certificate for coturn, and copy it again on every renewal. With certbot, `/etc/letsencrypt/renewal-hooks/deploy/coturn` (mode `0755`):

```sh
#!/bin/sh
set -e
install -d -m 0750 -o root -g turnserver /etc/coturn
install -m 0640 -o root -g turnserver "$RENEWED_LINEAGE/fullchain.pem" /etc/coturn/fullchain.pem
install -m 0640 -o root -g turnserver "$RENEWED_LINEAGE/privkey.pem" /etc/coturn/privkey.pem
systemctl restart coturn
```

Run it once by hand with `RENEWED_LINEAGE=/etc/letsencrypt/live/chat.example.com`. If Caddy manages the certificate, copy from Caddy's certificate storage the same way (the path depends on how Caddy was installed), or get a separate certificate for coturn with certbot.

### 5. The sidecar

Add the table **after** the plain keys, beside the other tables:

```toml
[calls]
turn_urls = [
  "turn:chat.example.com:3478?transport=udp",
  "turn:chat.example.com:3478?transport=tcp",
  "turns:chat.example.com:5349?transport=tcp",
]
turn_secret_file = "/etc/toight/turn.secret"
# turn_credential_ttl_secs = 28800   # one TURN login; must cover a long call
# ring_secs = 45
```

Every key is in [configuration.md](configuration.md#calls). Unknown keys in this table stop the sidecar, so a misspelt key cannot turn TURN off quietly. Restart: `systemctl restart toight-sidecar`. The startup log line shows `calls=true`.

The sidecar unit's `ProtectSystem=strict` still lets it read `/etc/toight/turn.secret`. No `ReadWritePaths` change is needed.

### 6. The microphone permission

Browsers allow the microphone only when the page's `Permissions-Policy` does.

- **Monolith (the gateway serves the pages):** add `--calls` to the gateway's `ExecStart` and restart it. The header changes from `microphone=()` to `microphone=(self)`. The camera stays off. See [gateway.md](gateway.md#--calls).
- **Split (pages on a static host):** the static host must send `Permissions-Policy: camera=(), microphone=(self), geolocation=(), payment=()`. No CSP change is needed: TURN traffic is not governed by `connect-src`.

The microphone also needs a secure page: HTTPS, or `localhost` for a local trial.

### 7. Android

The Toight Android app needs a build from this version or later: it adds the microphone permission and grants microphone access only to the configured origin. Calls work only while the app is on screen. See [android.md](android.md).

## Without TURN

`[calls]` with no `turn_urls` and no `turn_secret_file` turns calls on without a relay. The sidecar logs a warning at startup, and `GET /v1/calls/config` reports `"turn": false`. Calls then connect only between people who can reach each other directly: one office LAN, or one VPN. Across home networks, mobile carriers, and most corporate networks, such a call rings, is answered, and has no sound. No public STUN server is ever configured, because that would send every caller's address to a third party.

## Checking it works

1. `toight_check.py` from `AGENTS.md` prints `info  calls: on` (it reads `GET /v1/calls/config`).
2. `curl -sI https://chat.example.com/ | grep -i permissions-policy` shows `microphone=(self)`.
3. `grep -c '^denied-peer-ip' /etc/turnserver.conf` shows the ranges above, and `ss -lnup | grep 3478` and `ss -lntp | grep -E '3478|5349'` show coturn listening.
4. Two people on **different networks** (for example one on a phone's mobile data) call each other. In Chrome, `chrome://webrtc-internals` shows a selected candidate pair of type `relay` when TURN carried the call. coturn's log shows an allocation for `<expiry>:<account>`.
5. Test with one side forced through TURN: on a laptop, join a network that blocks UDP (or block outbound UDP except 3478 with a local firewall) and call again. It should connect over `turns:` on 5349.

## Operating

- **Restarts.** A sidecar restart ends every open call with reason `restart`. Each browser ends its call the next time it hears from the sidecar, and shows "the server restarted". Restarting coturn drops relayed calls.
- **Rotating the TURN secret:** write a new `/etc/toight/turn.secret`, replace the `static-auth-secret` line, and restart coturn and the sidecar while no calls are running.
- **Capacity.** A relayed audio call costs the server about 100 kbit/s in each direction. Ten relayed calls at once is about 1 Mbit/s. The relay port range limits concurrent relayed calls: each call uses up to two relay ports.
- **What is stored.** The `calls` table in the sidecar database keeps one row per call: id, DM, the two accounts, state, end reason, timestamps, and the DM line's message id. Nothing about the audio, and no setup messages. It is never pruned, like everything else in the sidecar. coturn's log holds IP addresses and the account in each TURN username.
- **Backups.** The `calls` table is in the sidecar database and is backed up with it. Back up `/etc/toight/turn.secret` and `/etc/turnserver.conf` with the other configs.

## What calls do not do

- **Audio only, 1:1 only, DMs only.** No video, group calls, channel huddles, screen sharing, recording, transcripts, or phone numbers.
- **Not end-to-end encrypted against the operator.** coturn cannot decrypt the audio, but the encryption keys are checked through fingerprints that pass through the sidecar, so a modified sidecar could listen in. The operator also sees who called whom, when, for how long, and how it ended.
- **Phones are foreground-only.** When the phone locks or another app comes to the front, the system may pause the microphone. The Android app has no full-screen incoming-call screen.
- **No TURN on port 443.** A network that allows only HTTPS out cannot make calls.
- **IRC clients cannot call or answer.** They see the DM line as text.
- **A callee without a working microphone cannot answer.** There is no listen-only answer.
- **One call per person at a time.** Calling someone who is already in a call answers "on another call".
- **The DM line stays** in the event log and dsc-ircd's history like any message. There is no retention.

## Differences from the design note

Slice 1 follows [calls-design.md](calls-design.md) with these choices made during implementation:

- **Busy is refused, not recorded.** Calling someone who is in or ringing on another call answers `409` and creates no call record and no DM line.
- **`enabled` defaults to `true`** when a `[calls]` table is present, so the table alone turns calls on. Without the table calls are off.
- **coturn hardening goes further:** extra `denied-peer-ip` ranges (CGNAT, IETF protocol assignments, benchmarking, reserved, and IPv6 loopback, mapped, NAT64, unique-local, and link-local) and `no-tcp-relay`.
- **A caller that stops polling while it rings** ends the call as `lost`, the same as a leg that goes silent during the call. The leg grace period is a fixed 40 seconds.
- **`GET /v1/calls` lists only live calls** (ringing or active) for the account; `?active=1` is accepted and has the same effect. Ended calls are read one at a time with `GET /v1/calls/{id}` or from the DM line.
- **Signals are accepted only after the call is answered.** The caller creates its offer after the answer.
- **The TURN secret file is trimmed** of surrounding whitespace and must be printable ASCII, because coturn reads the same value from one config line.
