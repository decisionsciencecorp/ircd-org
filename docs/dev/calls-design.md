# Design: voice and video calls

Status: **slice 1 (1:1 audio from a DM) implemented**; see [calls.md](calls.md) for how it works, setup, and where it differs from this note. Later slices are design only. Tracks [issue #1](https://github.com/decisionsciencecorp/ircd-org/issues/1).

## In plain English

Toight has no calls today. A team that wants to talk has to leave for another tool. This note proposes:

- **The first slice is a 1:1 audio call from a DM.** Two browsers talk to each other directly over WebRTC. Group calls and video come later, for reasons given in section 2.
- **The sidecar runs the call.** It knows who is in which DM and channel, it already has bearer sessions, push, and a long-poll feed, so it owns call state, ringing, and relaying the WebRTC setup messages between the two browsers.
- **The operator runs one extra small service: a TURN server (coturn)** on the same VPS. It helps two people connect when their networks block direct connections. It relays encrypted audio and cannot decode it.
- **dsc-ircd does not change.** It does not carry call setup and it does not carry media. The only IRC traffic a call causes is one ordinary DM line, sent by the caller's own client, so the call shows up in history the way a shared file does.
- **No second account system.** Who may call whom, and who may join, follows the DM pair today and channel membership later, both read from the event log as the sidecar already does.

## What exists today that a call can reuse

| Piece | Where | Why it matters |
|-------|-------|----------------|
| Bearer sessions, one or more per account, independent of the IRC connection | `sidecar/src/auth.rs`, [auth.md](auth.md) | A call can be tied to the browser session that answered it, not to the single IRC connection per account. |
| DM authorization by account pair, channel authorization by current membership | [sidecar.md, "Authorization"](sidecar.md#authorization) | Call membership uses the same rules. Nothing new to configure. |
| Change feed: account-scoped and conversation-scoped hints, long poll up to 25 s | `sidecar/src/changes.rs` | Wakes an open tab when a call rings or changes state. |
| Web Push and the Android push path | `sidecar/src/push.rs`, [android.md](android.md) | Rings a person whose app is closed. Needs a new push kind. |
| Two-step "create in the sidecar, then send a tagged `PRIVMSG`" | Files (`POST /v1/files`, then `+dsc/file=<id>`) | The same shape puts a call into the conversation history. |
| `/api` behind the proxy already waits more than 40 s | `AGENTS.md`, nginx sample | A signaling long poll needs no proxy change. |

Things that are in the way today:

- The gateway sends `Permissions-Policy: camera=(), microphone=()` (`web/gateway/gateway.py`, `security_headers`). The page cannot use the microphone at all until that changes.
- The Android app has only `INTERNET` and `POST_NOTIFICATIONS`, and its `WebChromeClient` does not implement `onPermissionRequest`. A WebView page cannot get the microphone.
- dsc-ircd allows any client tag (`CLIENTTAGDENY=`) and writes every `TAGMSG` to the event log, which is never pruned. This is why call setup must not travel over IRC (section 4).

## 1. What a person experiences

### Calling someone (slice 1)

1. In a DM with Bob, Alice clicks the **Call** button in the conversation header. The first time, the browser asks for the microphone.
2. A compact **call bar** appears at the top of the app: Bob's avatar, "Calling…", **Mute**, and **Hang up**. The DM itself stays on screen and usable. A line appears in the DM: "Alice started a call".
3. Bob, with Toight open in any tab, sees a **ringing banner** across the top of the app with **Answer** and **Decline** and hears a ring. The banner does not take focus from the composer and does not cover the conversation he is reading.
4. If Bob has no Toight tab open, he gets a notification, "Alice is calling", through the same push path as messages. Tapping it opens the DM with the ringing banner. A ring that nobody answers within 45 seconds becomes a missed call.
5. Bob answers. Both call bars show a timer. Either person can open any other conversation, type, search, or upload. The call bar follows them around the app.
6. Either side hangs up. The DM line becomes "Call · 12 min", or "Missed call", or "Declined". It stays in history and search like any message.

### Joining from a laptop or a phone

- **Laptop browser or installed web app:** works as above.
- **Phone browser or installed web app** (Android Chrome, iOS Safari added to the Home Screen): works while Toight is on screen. When the phone locks or another app comes forward, the system may silence the microphone. The call bar says so when the page comes back.
- **Toight Android app:** works while the app is in front, after slice 1 adds the microphone permission (section 4). Calls in the background need a foreground service and are later work.
- **Several devices on one account:** the call rings on every signed-in tab and device. The first one to answer takes the call. The others stop ringing and show "Answered on another device". This is separate from the IRC rule that one account has one connection, because call signaling does not use the IRC connection.

### Coming back to chat

The call never replaces the chat. There is no separate call window, no in-call chat panel, and no call lobby. Notes, links, and files shared during a call go in the DM as normal messages. Hanging up just removes the call bar.

### What stays ordinary text chat

Everything else: channels, DMs, threads, search, files, reactions, pins, notifications for messages, and every IRC client. A person on an ordinary IRC client sees the call line as plain text ("started a call in Toight") and cannot join. Nothing about channel or DM membership changes because of a call.

### Later: calls in group DMs and channels

When group audio arrives (slice 3), a channel or group DM gets a **Start a huddle** button. Members see "Huddle · 3 people · **Join**" in the conversation header and as a line in the conversation. **Channels never ring.** Group DMs ring everyone in them. This is described so the first slice does not paint the design into a corner. It is not part of slice 1.

## 2. What the operator runs, and the first call type

### The media path

| Option | What the operator runs | Fits a small VPS? | Decision |
|--------|------------------------|-------------------|----------|
| **Browser to browser (peer-to-peer WebRTC) plus TURN** | coturn. One small C program, tens of MB of memory, a few ports. | Yes. | **Slice 1 and slice 2.** |
| **A selective forwarding unit (SFU)** such as LiveKit, mediasoup, or Janus | One more service with its own UDP port range. LiveKit is one Go binary and bundles TURN. | Yes for a small team, but it is a real service with its own upgrades. | **Slice 3, for group calls.** Pick the SFU then. |
| **Embed or link Jitsi Meet** | Prosody, Jicofo, the Jitsi videobridge (Java), and its own web app. | Heavy for a 1 GB VPS. | Rejected. It is the "somewhere else" this issue is about, with its own rooms and links. People can already paste a meeting link today. |
| **dsc-ircd as the media server** | Nothing new, but dsc-ircd would grow ICE, DTLS, SRTP, and a UDP port range. | n/a | Rejected. It is not the smallest path, and features beyond IRC belong beside the daemon, not in it. |
| **The sidecar as a media server** (a Rust WebRTC stack) | Nothing new to install, but a large new dependency and UDP media in the process that also stores history. | n/a | Rejected for now. A crash in media code would take search, files, and push with it. |

### The first call type: 1:1 audio

- **1:1 audio** needs no media server at all. Two browsers send each other about 40 to 60 kbit/s of Opus each way. When they cannot connect directly, coturn relays the encrypted packets. A relayed call costs the VPS roughly twice that in each direction, so ten relayed calls at once is about 1 Mbit/s.
- **Video waits for slice 2.** On a peer-to-peer call it is a small step technically (a camera track and a toggle), but it brings more work than it looks: about 1 to 2.5 Mbit/s each way per relayed call, a camera permission and layout work on phones, and more ways to fail on weak networks. It should follow once audio is solid.
- **Group audio waits for slice 3.** Without a media server each person sends a separate copy of their audio to everyone else (a "mesh"). That works for three people on good networks and falls apart on phones and on cellular data. Doing group calls properly means running an SFU, and that is a bigger operator decision than slice 1 should force.

### What the operator configures (sketch, not final names)

Sidecar config. Plain keys stay above tables, as the sidecar config requires.

```toml
[calls]
enabled = true
# Handed to browsers as ICE servers. List TURN over UDP, TCP, and TLS.
turn_urls = [
  "turn:chat.example.com:3478?transport=udp",
  "turn:chat.example.com:3478?transport=tcp",
  "turns:chat.example.com:5349?transport=tcp",
]
turn_secret_file = "/etc/toight/turn.secret"   # 0600, shared with coturn
turn_credential_ttl_secs = 28800               # how long one call's TURN login lasts
ring_secs = 45
```

Startup rules, each one stopping the sidecar with an error naming the key, never a value:

- `turn_secret_file` must be a regular file with no group or other bits, holding at least 32 bytes, checked the same way as `session_secret_file`.
- Every `turn_urls` entry must use `turn:` or `turns:`. An empty list is allowed for a network where everyone is on one LAN, with a startup warning that calls across NATs will fail.
- **No public STUN server is configured by default.** coturn answers STUN too. Sending every caller's address to a third party is not a default this product should have.

coturn config (`/etc/turnserver.conf`), the parts that matter:

```text
listening-port=3478
tls-listening-port=5349
min-port=49160
max-port=49260                 # about 50 relayed calls; widen for more
realm=chat.example.com
use-auth-secret
static-auth-secret-file=…      # the same secret file the sidecar reads; check the
                               # option name against the installed coturn version
cert=/etc/coturn/fullchain.pem
pkey=/etc/coturn/privkey.pem
fingerprint
no-cli
no-multicast-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=::1
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff
```

**The `denied-peer-ip` lines are not optional.** Without them, anyone holding TURN credentials can use coturn to reach loopback services on the host, including the sidecar on `127.0.0.1:7680` and dsc-ircd on `127.0.0.1:7668`. The install docs must say this as plainly as they say not to reuse sample passwords. The same rules apply to the address the VPS sits on if it has a private address behind its provider's NAT (`external-ip` then names the public address).

Gateway: a new flag, for example `--calls`, that changes `Permissions-Policy` to `microphone=(self)` (and `camera=(self)` in slice 2). Without the flag the header stays as it is today. In the split layout, the static host must send the same policy.

dsc-ircd: no new keys.

## 3. Starting a call, who may join, and membership

### Rules

1. **A call belongs to one conversation.** In slice 1 that is a DM, written `@bob` as in the rest of the API.
2. **Who may start it:** either account of the DM pair. The peer must be an account in `accounts_file`, as for any DM.
3. **Who may join:** only the two accounts of the DM pair. There are no guests, no links that let someone outside the workspace in, and no PINs.
4. **Identity is the bearer session's account.** The sidecar never takes an account name from the request body. Nicks are never used.
5. **One call per conversation at a time.** Starting a call in a DM that already has one returns that call, so if both people press **Call** at once they end up in the same call.
6. **One call per account at a time in slice 1.** Calling someone who is in another call gives the caller "Bob is on another call". The DM line says the same.
7. **A call leg is tied to the session that answered.** Only that bearer session may send signaling for that account in that call. Other sessions of the same account see the call but cannot take it over except by hanging up.

For group DMs and channels (slice 3): who may start or join is **current membership** at the moment of the request, checked again on every signaling request. A `PART` or `KICK` read from the event log ends that person's leg in any call in that channel. Archived channels refuse new calls. Channel operators get one extra power: ending a huddle for everyone. No new roles are introduced.

### How a call starts (slice 1)

1. **Page:** `GET /v1/calls/config` returns `{enabled, ring_secs}`. A `404` hides the **Call** button, following the "degrade, do not break" rule.
2. **Page:** asks for the microphone first, so a refusal is caught before anyone rings.
3. **Page:** `POST /v1/calls {conv: "@bob"}`. The sidecar checks rule 2, creates the call in the `ringing` state, and returns `{id, state, ice_servers}`. `ice_servers` holds TURN credentials minted for this account (section 5).
4. **Sidecar:** publishes a `calls` change hint scoped to Bob's account and queues one push of a new kind, `call`, for each of Bob's push subscriptions. A call push has a short time to live (the ring time) and high urgency. It respects do-not-disturb and quiet hours like other pushes.
5. **Page (Alice):** sends one ordinary DM line over IRC from her own connection: `@+dsc/call=<id> PRIVMSG bob :started a call in Toight`. The text is a fallback for IRC clients. Ingest links the message to the call by id, and skips the normal DM push for a message carrying `+dsc/call`, so Bob is not notified twice.
6. **Page (Bob):** wakes on the hint, fetches `GET /v1/calls?active=1`, and shows the ringing banner.
7. **Answer:** `POST /v1/calls/{id}/answer` binds Bob's leg to his session and returns his `ice_servers`. The sidecar publishes a hint so Bob's other devices stop ringing.
8. **Setup:** the two pages exchange the WebRTC offer, answer, and network candidates through the sidecar: `POST /v1/calls/{id}/signal` to send and `GET /v1/calls/{id}/signal?after=<seq>` (long poll, up to 25 s) to receive. The sidecar checks that the sender holds a leg in the call and passes each message to the other leg. It does not parse the content beyond a size limit.
9. **Hang up:** `POST /v1/calls/{id}/leave`. A 1:1 call ends when either side leaves. `POST /v1/calls/{id}/decline` ends a ringing call.

Rendering the DM line: like a file message, the client fetches `GET /v1/calls/{id}` for any message tagged `+dsc/call` to show its current state and duration. Only the two DM accounts can read it. Anyone else gets `404`.

## 4. Who owns what

| Concern | Owner | Notes |
|---------|-------|-------|
| Accounts, nick equals account, channel membership, DM delivery | dsc-ircd | Unchanged. |
| The `+dsc/call` DM line | dsc-ircd carries it as any tagged `PRIVMSG` | No daemon change. The tag holds only the call id. |
| Call setup messages (offers, answers, ICE candidates) | sidecar, in memory | **Not over IRC.** See below. |
| Call state: ringing, active, ended, end reason, legs, the session bound to each leg | sidecar | New `sidecar/src/calls.rs`. Live state is in memory. A record of each call (id, conversation, who, start, answer, end, reason, message id) goes to SQLite so the DM line can be shown later. |
| Authorization for calls | sidecar | The DM pair now, current membership later, as for every other route. |
| Ringing | sidecar | `calls` change topic and a `call` push kind. |
| TURN credentials | sidecar mints, coturn checks | Shared secret in a `0600` file (section 5). |
| Media | the two browsers, relayed by coturn when needed | No Toight process touches audio in slices 1 and 2. |
| Microphone, `RTCPeerConnection`, the call bar, the ringing banner, the DM line | web client | New `core/calls.js` (state machine, no DOM, testable under `node:test` with a fake peer connection) and a UI module for the bar and banner. No dependencies and no build step. |
| `Permissions-Policy` | gateway, or the static host in the split layout | The `--calls` flag. |
| Microphone permission in the WebView; call notifications | Android app | `RECORD_AUDIO` and `MODIFY_AUDIO_SETTINGS` in the manifest. `onPermissionRequest` grants `RESOURCE_AUDIO_CAPTURE` only to the configured origin, after Android's runtime prompt, and refuses everything else (no video capture until slice 2, never protected media IDs). `PushPayload.kt` gains the `call` kind. |
| A group media server | not in slices 1 and 2 | An SFU beside the sidecar in slice 3. The sidecar would mint its join tokens. |

**No plugin API.** dsc-ircd gains no hook and no knowledge of calls. The coupling between the services stays what it is today: the accounts list, the event log, and the ticket secret.

### Why call setup does not travel over IRC

It would be tempting to send offers and candidates as `TAGMSG` with a client tag, as typing indicators are. It does not fit:

- dsc-ircd writes every `TAGMSG` to the event log, which is kept forever and backed up. Call setup contains each person's IP addresses. They should not be stored at all.
- IRCv3 limits client tags to about 4 KB per message. A WebRTC offer is often larger.
- A channel `TAGMSG` goes to every member, not just the people in the call.
- One account has one IRC connection, and scheduled send briefly replaces it. A call must not drop when that happens, or when a person opens Toight on a second device.

The sidecar's long poll avoids all four, and it already passes through every supported proxy setup without changes. A WebSocket on the sidecar would cut a little latency but would need new proxy rules for `/api`. It can come later if the long poll proves too slow.

## 5. NAT, TURN, and TLS

### What a small team has to open

| Port | Protocol | Why | Required? |
|------|----------|-----|-----------|
| 443 | TCP | The web client, as today | Already open |
| 3478 | UDP and TCP | STUN and TURN | Yes, for calls between different networks |
| 5349 | TCP | TURN over TLS, for networks that block UDP and unusual ports | Strongly recommended |
| 49160–49260 | UDP | Relayed media | Yes, sized to the number of relayed calls at once |

Nothing else changes. dsc-ircd and the sidecar stay on loopback.

### When TURN is needed

- Two people on the same office LAN usually connect directly.
- Two people on ordinary home networks usually connect directly after a STUN check.
- People on mobile carriers, many corporate networks, hotel Wi-Fi, and some VPNs often cannot connect directly. Without TURN their call rings, is answered, and then has no sound. **A real install needs TURN.** Only a single-LAN or single-VPN team can skip it.
- A network that allows only TCP 443 out still fails in slice 1. Serving TURN over TLS on 443 alongside the web client needs a second IP address or a proxy that splits connections by TLS ALPN. That is later work.

### Credentials

The sidecar mints time-limited TURN credentials in the standard "TURN REST" form that coturn's `use-auth-secret` checks: the username is `<expiry_unix>:<account>` and the password is an HMAC of the username keyed with the shared secret. They are issued only to someone who has started or answered a call, are sent only in the JSON response, and are never logged. `turn_credential_ttl_secs` must cover a long call, because the relay checks them again while the call runs. The account in the username lets the operator match coturn's logs to a person. Rotating the secret means writing a new file and restarting coturn and the sidecar.

### TLS and encryption

- The microphone works only on a secure page. Toight already requires HTTPS, and `localhost` counts as secure for a local trial.
- WebRTC always encrypts media (DTLS-SRTP). Keys are negotiated between the two browsers. coturn relays packets it cannot decrypt.
- **This is still not end-to-end encryption against the operator.** The keys are checked by fingerprints that travel through the sidecar, so a modified sidecar could put itself in the middle. Slice 1 does not add fingerprint checks between people.
- `turns:` on 5349 needs a certificate that browsers trust. The Let's Encrypt certificate for the chat host works. Install it with a renewal hook that copies it for coturn and restarts coturn, as `AGENTS.md` already describes for an IRC TLS listener.
- From slice 3 on, the SFU decrypts and re-encrypts media, so the operator could listen to group calls. Section 8 says so.

## 6. Failure cases

| Case | What happens | What the person sees |
|------|-------------|----------------------|
| **Microphone refused** (browser prompt, OS setting, or the gateway's `Permissions-Policy`) | The page checks before ringing anyone. A callee who refuses cannot answer in slice 1. | "Toight can't use your microphone", with steps for the browser, and **Reply in chat** instead. |
| **No microphone, or it is busy** in another app | `getUserMedia` fails with a "not found" or "not readable" error. | "No microphone found" or "Your microphone is in use by another app". |
| **Camera refused** (slice 2) | The call continues as audio. | "Camera unavailable. You're on audio only." |
| **No answer** | The call ends after `ring_secs`. | Caller: "No answer". The DM line: "Missed call". The callee gets a missed-call Activity item. |
| **Declined** | The call ends at once. | "Bob declined". The DM line: "Declined". |
| **Busy** | Refused at `POST /v1/calls`. | "Bob is on another call". |
| **One side's network drops** | The page sees the connection go to `disconnected`, tries an ICE restart, and keeps polling. If the other leg has not polled for about 40 s, the sidecar ends that leg and with it the 1:1 call. | "Reconnecting…" on both sides, then either the call resumes or "Call ended: connection lost". |
| **A page reloads, or a tab or browser closes** | The leg's poll stops and the sidecar ends it after the grace period. Until then the call is open. | The DM line and call bar on the other side show **Rejoin** briefly. |
| **Networks cannot connect at all** (UDP and TURN ports blocked, or TURN down) | ICE fails. | "Couldn't connect the call. Your network may block calls." The DM line shows "Call failed". |
| **Sidecar down or restarting** | No new calls and no answers. A call already connected keeps its audio, because media does not pass through the sidecar, but hang-up only takes effect locally. At startup, call rows not marked ended are closed as "server restarted". | The **Call** button is hidden while `/v1/calls/config` fails. |
| **dsc-ircd restarts, or scheduled send borrows the connection** | IRC reconnects as today. The call is not affected. | A short chat reconnect, as today. |
| **Ring sound blocked by the browser's autoplay rules** | The banner still shows and the tab title changes. | A silent banner. |
| **Do-not-disturb or quiet hours** | No call push. An open tab shows the banner without sound. | The caller sees ordinary ringing, then "No answer". |
| **Android app in front** | Works after slice 1's permission changes. Android asks once for the microphone. | Android's own prompt, then the call. |
| **Android app goes to the background or the screen locks** | Android silences the microphone for apps in the background. The WebView may also be paused or ended. Keeping a call alive needs a foreground service, which is later work. | When the app comes back: "Your microphone was paused while Toight was in the background." |
| **Android app, incoming call while closed** | A normal high-priority notification from `ChatPushService`. No full-screen incoming-call screen in slice 1. | A notification; tapping it opens the DM with the banner. |
| **Toight opened inside another app's in-app browser** (a link tapped in a mail or social app) | Many of these WebViews have no `getUserMedia`. The page detects that `navigator.mediaDevices` is missing. | The **Call** button explains "Open Toight in your browser or the Toight app to make calls". |
| **iOS installed web app** | Works while on screen. iOS suspends the microphone when the app goes to the background. | Same message as Android when the app comes back. |
| **Chat while in a call** | The call bar is small and stays out of the composer's way. On a phone it shrinks to a pill in the top bar. Incoming message notifications work as usual. | Normal chat with a call bar. |
| **Account removed** | Removing an account already needs a restart of dsc-ircd and the sidecar, which drops all ringing and signaling state. | The call ends. |

## 7. Smallest first slice, and what comes later

### Slice 1: 1:1 audio in DMs

1. **Sidecar config:** `[calls]` with the startup checks in section 2, reusing the private-file check `session_secret_file` uses.
2. **Sidecar `calls.rs`:** the in-memory call table with limits (calls per account, signals waiting per leg, 16 KiB per signal, rate limits per session), ring timeout, leg liveness from the poll, TURN credential minting, and a `calls` table in SQLite for records. The migration is one-way, like other database upgrades.
3. **Routes:** `GET /v1/calls/config`, `POST /v1/calls`, `GET /v1/calls?active=1`, `GET /v1/calls/{id}`, `POST /v1/calls/{id}/answer`, `/decline`, `/leave`, `POST /v1/calls/{id}/signal`, `GET /v1/calls/{id}/signal?after=`. Entries in `changes::RULES` for the `calls` topic.
4. **Push:** the `call` kind with a short time to live, in `push.rs`, the service worker, and `PushPayload.kt`. A missed-call Activity item.
5. **Ingest:** recognize `+dsc/call=<id>` on a DM `PRIVMSG`, link the message to the call, and skip the normal DM push for it.
6. **Web client:** `core/calls.js`, the call bar, the ringing banner, the **Call** button in DM headers, the DM line rendering, and feature detection.
7. **Gateway:** the `--calls` flag for `Permissions-Policy`.
8. **Android:** the two permissions and `onPermissionRequest` limited to the configured origin and audio capture.
9. **Tests:** sidecar tests for authorization (a third account gets `404` everywhere), a signal from the wrong session refused, two people calling at once, busy, ring timeout, leg timeout, decline, restart cleanup, TURN credentials matching coturn's check, and no signal content or credentials in logs. Web client unit tests for the state machine with a fake `RTCPeerConnection`. A manual test matrix: desktop Chrome, Firefox, and Safari; Android Chrome and the Android app; iOS Safari as an installed web app; one side behind a network that forces TURN.
10. **Docs:** a `docs/dev/calls.md` page with the coturn setup and the `denied-peer-ip` warning, `configuration.md`, `security.md`, `limitations.md`, `operations.md`, `troubleshooting.md`, the user guide (a new calls page and `known-limits.md`), and `AGENTS.md` in both repositories: a setup question ("Calls? They need a TURN server and ports 3478 and 5349 plus a UDP range"), the coturn steps, and an updated "cannot do" list.

**Not in slice 1:** video, group DMs, channels, an SFU, screen sharing, recording, phone numbers, calls in the background on Android, full-screen ringing on Android, TURN on port 443, listen-only answering, and any dsc-ircd change.

### Later, roughly in order

1. **Video in 1:1 calls** (slice 2): a camera toggle, `camera=(self)`, Android `RESOURCE_VIDEO_CAPTURE`, and a phone layout.
2. **Group audio** in group DMs and channel huddles (slice 3): choose and package an SFU, have the sidecar mint its join tokens from the same membership rules, and add a huddle indicator to channels. Then group video.
3. **Calls that survive the background on Android:** a foreground service of type `microphone`, and a full-screen incoming-call screen.
4. **TURN on port 443** for networks that allow nothing else.
5. **Screen sharing**, desktop browsers only. Android WebView cannot capture the screen.
6. **Recording.** It needs consent prompts, storage, and a retention story, and Toight has no retention yet. It should not come before retention does.
7. **Phone numbers (PSTN).** It needs a SIP trunk, a paid provider, and a SIP gateway. Out of scope for a small self-hosted install unless someone asks for it.
8. **End-to-end encryption for group calls** (insertable streams or SFrame) and fingerprint checks between people for 1:1 calls.

## 8. Honest limits

Calls give a team a way to talk without leaving Toight. They do not change what Toight is:

- **No end-to-end encryption against the operator.** In 1:1 calls the TURN relay cannot decode audio, but the operator controls the signaling and could insert themselves. From slice 3 the SFU can hear group calls.
- **The operator sees call metadata:** who called whom, when, for how long, and the outcome, in the sidecar database and in the DM line. coturn logs show IP addresses and account names. The sidecar holds each person's network addresses in memory while a call is set up. None of this is hidden by any slice in this note.
- **No retention or deletion.** Call records and DM lines are kept like messages. Deleting the DM line clears it in the sidecar, but it stays in the event log, as for any message.
- **No SSO, integrations, or new account features.** Calls use the existing accounts and sessions. Nothing here adds sign-in methods, bots, calendar links, or guests.
- **One more service to run and update** (coturn), plus firewall ports. Teams that cannot open UDP ports get calls only between people who can connect directly.
- **Phones are foreground-only** in slice 1. A call on a phone is a call with the screen on and Toight in front.
- **Ordinary IRC clients cannot call or answer.** They see the call line as text.
- **Not a meeting tool.** No scheduling, lobbies, waiting rooms, dial-in, recordings, or transcripts.

## Open questions

1. Should slice 1 include video from the start, since peer-to-peer video adds little code? The proposal is no: ship audio, learn from it, then add video.
2. Should the group slice use one SFU for every call, including 1:1, so there is one media path instead of two? That puts audio through a component that can decode it, so the proposal is to keep 1:1 calls peer-to-peer.
3. Which SFU for slice 3? LiveKit is the likely candidate because it is one binary with built-in TURN, but its memory use and upgrade story on a 1 GB VPS need checking first.
4. Should a muted DM still ring? The proposal: do-not-disturb and quiet hours silence calls; muting a conversation does not.
5. Should a callee with no microphone be able to answer and listen only?
6. Should the `--calls` gateway flag exist, or should the gateway always allow `microphone=(self)` since the page only asks when a person presses **Call**?

## Code read for this note

- Sidecar: `sidecar/src/auth.rs` (sessions, tickets), `sidecar/src/changes.rs` and [sidecar.md](sidecar.md) (change feed scopes, authorization, workers, limits), `sidecar/src/push.rs` (push kinds and outbox), `sidecar/config.example.toml`.
- Web client: `web/public/js/core/client.js` (`TAGMSG` and typing handling), the `web/public/js/core/` and `web/public/js/ui/` module lists, `web/gateway/gateway.py` (`security_headers`, CSP and `Permissions-Policy`).
- Android: `android/app/src/main/AndroidManifest.xml` (permissions), `MainActivity.kt` (`ChatClient.shouldOverrideUrlLoading`, `ChromeClient`, lifecycle), [android.md](android.md).
- Docs: `AGENTS.md`, [architecture.md](architecture.md), [auth.md](auth.md), [ircd-contract.md](ircd-contract.md), [limitations.md](limitations.md), [../user/known-limits.md](../user/known-limits.md), and the SSO design note for shape.
- dsc-ircd `org-chat`: `crates/ircd/src/cmd_precheck.rs` (`CLIENTTAGDENY=`), `crates/ircd/src/event_log.rs` (one record per `PRIVMSG`, `NOTICE`, and `TAGMSG`), `crates/ircd/src/org.rs` (client tag checks).
