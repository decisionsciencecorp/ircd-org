# Design: end-to-end encrypted direct messages

Status: **design only, not implemented.** Tracks [issue #7](https://github.com/decisionsciencecorp/ircd-org/issues/7). Nothing here changes behavior until a later card implements it.

Related: [sso-design.md](sso-design.md) (issue #2), [delete-history-design.md](delete-history-design.md) (issue #8), and [retention-design.md](retention-design.md) (issue #4), where present. The multi-device slice in dsc-ircd (several connections per account, branch `gap-multi-device`, not yet merged) is assumed in section 4 but is not a hard gate.

## In plain English

Today there is no end-to-end encryption in Toight. Every message reaches the server as plain text. dsc-ircd stores channel messages in its history database and writes every message to the event log. The sidecar stores every message, DMs included, in its own database and search index. Whoever runs the server, or anyone who gets a copy of its disks or backups, can read all of it.

This note proposes:

- **Encrypted 1:1 direct messages first, and nothing else.** Two people in a DM can turn encryption on for that conversation. From then on their Toight clients encrypt each message before it leaves the device, and only their own devices can decrypt it. Channels and group DMs keep working exactly as today, in plain text.
- **Keys belong to devices, and devices belong to existing Toight accounts.** No second account system, no separate key server. The sidecar keeps a public directory of each account's device keys. It never holds a private key.
- **dsc-ircd does not change.** An encrypted message is an ordinary `PRIVMSG` whose text is ciphertext and which carries a client tag. dsc-ircd relays it, logs it, and stores nothing new. There is no plugin API.
- **Server features that need the words stop working for encrypted messages.** Server search, link previews, push previews, and mention detection cannot see ciphertext. The note says what each one does instead.
- **Honest scope.** This protects message text from the database, the event log, backups, and an operator who reads them. It does not hide who talks to whom or when. Because the operator also serves the web client's code, it does not protect against an operator who is willing to change that code (section 2).

## How a DM travels today

| Step | Where | Code |
|------|-------|------|
| The composer sends `PRIVMSG <peer> :<text>`, split per line or as one `draft/multiline` batch | web client | `web/public/js/core/client.js` (`sendMessage`, `multilinePlan`) |
| In org mode the nick is the account, so `<peer>` names an account. An offline account still gets the message: it is logged with `target_account` set | dsc-ircd | `docs/EVENT-LOG.md` § 12 |
| dsc-ircd relays the line, with its client `+` tags, to every connection of the recipient (and, with multi-device, of the sender), and writes one event-log record with `text` and `tags` | dsc-ircd | `crates/ircd/src/session/message.rs`, `event_log.rs` |
| DMs never enter dsc-ircd's `CHATHISTORY` | dsc-ircd | `history.rs` (channel `PRIVMSG` only) |
| The sidecar ingests the record into `messages` (`conv` is the DM pair, `dm_a`/`dm_b` the accounts), indexes `text` in `messages_fts`, parses mentions for Activity, queues a push, and queues link previews | sidecar | `sidecar/src/ingest.rs` (`apply_message`), `search.rs`, `activity.rs`, `push.rs`, `previews.rs` |
| The page loads DM history from `GET /v1/dms/{peer}/messages`, and the DM list from `GET /v1/dms` | sidecar, web client | `sidecar/src/api.rs` |
| Drafts are kept in Web Storage and synced to `PUT /v1/drafts`. `GET /v1/sent` lists your own messages | web client, sidecar | `web/public/js/core/drafts.js`, `sidecar/src/drafts.rs` |
| A push carries message text only with `push_preview = true`. The Android app shows the push natively | sidecar, Android | `push.rs`, `android/.../Notifier.kt`, `web/public/sw.js` |

Three facts shape this design:

1. **The server only needs the text for its own features.** Delivery, storage, unread markers, threads, edits, and deletes all work by msgid and account. Search, previews, push previews, and mention parsing are the only consumers of the words.
2. **The daemon carries client tags and long text unchanged.** A client `+` tag is relayed and recorded as sent. A line may be up to `max_line_bytes` (default 8192) of text plus a 4096-byte tag block. That is enough room for a ciphertext envelope without any daemon change.
3. **In org mode a DM target is an account name.** That is what lets a client look up the recipient's keys by the name it is already sending to.

## 1. What a person experiences

### Turning it on

1. Encryption is available only if the operator turned it on (section 7) and the person uses the Toight web client or Android app.
2. The first time, the client creates this device's keys in the background and registers the public half. There is nothing to type.
3. In a DM, the header has a **lock** control: **Encrypt this conversation**. Either person can turn it on. It needs the other person to have at least one Toight device with encryption set up. If they have none, the control says "Bob has not set up encryption yet" and stays off.
4. When it is turned on, both sides see a system line in the conversation: "Alice turned on encryption. New messages are readable only on your and Bob's devices." Earlier messages are not changed and stay readable by the server.
5. From then on, every message either person sends from Toight is encrypted. Each encrypted message shows a small lock. The composer shows "Encrypted" as its placeholder.

### What changes in an encrypted DM

| Feature | In an encrypted DM |
|---------|-------------------|
| Sending, receiving, replies in threads, edits, deletes, reactions, unread, pins, saves | Work. Reactions and thread structure are **not** encrypted (section 2). |
| Message text in the DM list | Decrypted on the device. |
| Search | Encrypted messages are not found. The search panel says "Encrypted messages are not searched." Client-side search is later work. |
| Link previews | None, for sender and receiver. |
| Notifications | "New message from Bob", without text, even with `push_preview = true`. When the page is open in another tab, its own desktop notification may show decrypted text, because the device holds the key. |
| File uploads | Turned off in slice 1, with "Files cannot be sent encrypted yet." Uploads go to the sidecar in plain form. Encrypted files are later work. |
| Forward (quote) | Turned off for encrypted messages: forwarding would put the text where the server can read it. Copying text by hand is still possible. |
| Scheduled send | Turned off in slice 1 for encrypted DMs (section 7). |
| Drafts | Kept on the device only. Not synced to the sidecar. |
| Reminders | Work. The reminder's own note is not encrypted, and the UI says so. |

### Turning it off

Either person can turn encryption off for the DM. Both see "Alice turned off encryption. New messages can be read by the server." Messages already sent stay encrypted.

### Ordinary, unencrypted chat

Channels, group DMs, and DMs where encryption is off work exactly as today. Nobody is forced into encryption, and an install that does not enable it sees no change.

## 2. What "end-to-end" honestly means here

### What it protects

When a DM message is encrypted, its **text** (and, for an edit, the new text) is readable only by devices that hold a key for it: the recipient's devices and the sender's own devices at the time it was sent. In particular, the text cannot be read from:

- the event log, dsc-ircd's data directory, or the sidecar database and search index;
- the operator's backups and archived event-log copies;
- the browser vendors' push services;
- someone who gets read access to the server (a stolen disk, a leaked backup, a database dump, a curious administrator).

Because the server keeps only ciphertext, destroying the devices' keys also makes the server's copies unreadable, which no delete or retention setting can do today.

### What it does not protect

- **Metadata.** The server still sees, stores, and logs who sent a DM to whom, when, how long it was, whether it is a reply and to which msgid, edits and deletes and which messages they target, reaction emoji, read and unread state, typing indicators, push timing, profile and status text, IP addresses, and the list of each account's devices. This note does not try to hide any of it.
- **Membership.** For a 1:1 DM the two accounts are the metadata. Channels are not encrypted at all in slice 1.
- **The code the server serves.** The web client is JavaScript loaded from the operator's server, and the Android app loads that same client in a WebView. An operator who is willing to change the served code can make it send keys or text anywhere. End-to-end encryption in a web app protects against an operator who **reads** data. It does not protect against one who **changes the client**. This is the most important limit in this note, and the docs must say it in these words. A client whose code does not come from the server (an Android build with the web files bundled in, for example) is listed as later work.
- **A compromised device.** Malware, a malicious browser extension, or someone at an unlocked laptop can read what that device can read.
- **Key loss and key backup.** Slice 1 has no key backup. If every device of an account is lost or reset, that account's encrypted history is unreadable forever, by design. Nobody, including the operator, can recover it.
- **The other person.** A recipient can copy, forward by hand, screenshot, or photograph a message. Encryption does nothing about that.
- **Plain text that was already sent.** History from before encryption was turned on, and any plaintext message sent while it was on (section 6), stays readable by the server.
- **Forward secrecy.** Slice 1 does not have it (section 3). Someone who later steals a device's private key **and** has a copy of the server's data can decrypt every message that was encrypted for that device.
- **The server can always cause a warning.** It cannot silently read messages, but it can remove keys or substitute new ones. With the design below, clients then show "Bob's security key changed" and stop sending until the person accepts it. An operator who resets a person's keys is visible, not invisible.

Suggested user-facing wording:

> Encrypted messages can be read only on your devices and the other person's devices. The server stores them but cannot read them. The server can still see who you message and when. If you lose all your devices, you lose your encrypted messages. Encryption protects against someone reading the server's data. It cannot protect you if the server's operator changes the app itself.

## 3. Smallest first surface: 1:1 DMs only

### Why DMs

- **The recipient set is two accounts and never changes.** In org mode the nick equals the account, so the DM target names the account whose devices the client looks up. No mapping and no second identity system.
- **dsc-ircd keeps no DM history** (`CHATHISTORY` is channel-only). The sidecar is the only store, so one storage path needs to change.
- **Fan-out is small.** Two accounts with a handful of devices each fit easily inside one IRC line (section 7).
- **DMs are where people most expect privacy** from the rest of their organization, including whoever runs the chat server.

E2EE therefore requires org mode. Without it, nicks are not bound to accounts and a DM target is not a stable identity.

### Why channels and group DMs wait

| Reason | Detail |
|--------|--------|
| **The server controls membership** | Who is in a channel is decided by dsc-ircd (`JOIN`, `INVITE`, `KICK`, multi-device auto-joins). A client encrypting "to the channel" would have to trust the server's member list, so an operator could add a ghost member and receive every key. Safe group encryption needs a member list the members themselves sign and check, which is what MLS (RFC 9420) provides. That is a large protocol. |
| **Membership changes need new keys** | When someone leaves or is kicked, later messages must use keys they never had. Every leave becomes a rekey across every remaining device. |
| **New members and history conflict** | The main value of a Slack-style channel is that a newcomer can scroll up and search. With E2EE, a newcomer has no keys for older messages unless someone re-shares them, which weakens the guarantee. That is a product decision, not just engineering. |
| **Size** | With `max_members_per_channel = 512`, wrapping a message key per device does not fit in one line. Channels need a shared group key, not per-message fan-out. |
| **dsc-ircd history and IRC clients** | Channel text is also stored in dsc-ircd's `CHATHISTORY` and read by ordinary IRC clients. Encrypted channels would fill both with ciphertext. |
| **Group DMs are channels** | A group DM is a private `#gdm-<id>` channel, so it inherits the membership problem. It is the natural second surface (3 to 9 people, invite-only, rare membership changes) and is listed first under later work. |

## 4. Keys, devices, and the multi-device slice

### Kinds of keys

All of them use only WebCrypto primitives that every supported browser and the Android WebView already have: ECDH and ECDSA on P-256, HKDF-SHA-256, and AES-256-GCM. The web client stays free of dependencies and build steps. P-256 is chosen over X25519 because WebCrypto support for X25519 is recent and uneven. The envelope is versioned, so the curve can change later.

| Key | Held by | Public half published? | Purpose |
|-----|---------|------------------------|---------|
| **Account key** (ECDSA P-256) | Every linked device of the account | Yes, in the sidecar directory | Signs the account's device list. It is the account's encryption identity: what a peer pins and verifies. |
| **Device keys**: one ECDH and one ECDSA P-256 pair per device | That device only | Yes, signed by the account key | ECDH receives message keys. ECDSA signs each message the device sends. |
| **Message key** (AES-256-GCM, random per message) | Inside each envelope, wrapped once per recipient device | No | Encrypts one message. |

### Where private keys live

- **Browser and installed web app:** IndexedDB on the page's origin, as WebCrypto `CryptoKey` objects. Device private keys are created **non-extractable**, so page script can use them but cannot read their bytes. The account private key must be extractable, because it is copied to each new device (below). It is still never sent anywhere except encrypted to a new device of the same account.
- **Android app:** the same IndexedDB, inside the app's WebView storage. Clearing the app's data is a lost device. The native push code never sees a key.
- **Not on the server.** Not in `localStorage`, not in `toight.session`, not in config files, not in backups the operator makes. Signing out of Toight does **not** delete keys unless the person chooses "Sign out and remove encryption keys from this device", which is the right choice on a shared computer.
- **One set per account per browser profile.** Keys are stored under the account name, like drafts are today.

### First device

When encryption is enabled on the install and a person first signs in, the client creates an account key and device keys, signs the device with the account key, and publishes both public halves. The sidecar accepts a new account key only if the account has none yet (or after a reset, below).

### A second device

A second device signs in normally (password, session ticket, or later SSO). It then finds that its account already has an account key that it does not hold. It creates its own device keys and shows: "To read encrypted messages here, approve this device from one of your other devices."

1. **New device:** posts a **link request** to the sidecar with its public device keys. The sidecar holds it for 10 minutes.
2. **Existing device:** sees "A new device wants to read your encrypted messages", with the device's label and when it asked.
3. **Both devices** show the same short **link code**, derived from a hash of the new device's public keys and the account public key that each side sees. The person checks that the codes match. If the server swapped either key, the codes differ.
4. **Existing device:** on approval, signs the new device into the account's device list and sends the account private key to the new device, encrypted to the new device's ECDH key, through the sidecar.
5. **New device:** checks that the received account key matches the published account public key and that the code matched, then stores it.

The link runs over the sidecar's HTTP API, not IRC, so it works whether or not the multi-device slice has landed. Before that slice, both devices can still have the page open; the older device's IRC connection is just replaced, and its HTTP session is not.

**History on the new device.** Messages sent before the device was linked were not encrypted for it. In slice 1 they show as "Encrypted before this device was added." Re-sharing old message keys from an existing device, or an encrypted key backup, is later work.

### Several connections per account

The multi-device slice in dsc-ircd lets one account keep several connections, and relays a message one connection sends to the account's other connections. That fits this design directly:

- A sender encrypts each message for **every** current device of the recipient **and every other current device of its own account**. The laptop's message is then readable on the phone, whether it arrives live (multi-device relay) or later from `GET /v1/dms/{peer}/messages`.
- Without the multi-device slice, encryption still works: the other device reads the stored ciphertext from the sidecar. People just cannot stay connected on both at once, as today.
- **Scheduled-send** connections hold no keys. See section 7.

### Verification and key changes

- Each client **pins** the peer's account public key the first time it encrypts to them or receives an encrypted message (trust on first use) and stores the pin in IndexedDB.
- The DM's details panel shows a **security code**: a short number derived from both account public keys. Two people who compare it in person or by another channel can mark the conversation **Verified**.
- Devices are trusted only through the account key. A device whose signature does not check against the pinned account key is ignored. The server therefore cannot add a device to someone's account on its own.
- If the peer's account key changes, the DM shows "Bob's security key changed. This happens when Bob resets encryption or loses all their devices. It could also mean someone is interfering." Sending stays paused until the person clicks **Continue**. A verified conversation loses its verified mark.

### No second account system

Device keys hang off existing Toight accounts. Every directory call is authenticated with the existing bearer session, and the account name is the one dsc-ircd's `[[accounts]]` already defines. No usernames, passwords, or recovery emails are added.

## 5. Who owns what

| Concern | Owner | Notes |
|---------|-------|-------|
| Accounts, nick = account, relaying `PRIVMSG` and `+` tags, offline DMs, writing the event log | dsc-ircd | **No change in slice 1.** It relays and logs an encrypted DM like any other. |
| Public key directory: account keys, signed device lists, revocations, link requests | sidecar | New. Stores public keys and opaque blobs only. Authorizes writes by the bearer's account. It may check signatures for hygiene, but clients never rely on that. |
| Recognizing encrypted messages and skipping text features | sidecar | New. A message carrying `+dsc/e2e` is stored and served as is, and skipped by search, previews, Activity mention parsing, quote resolution, and push previews (table below). |
| Key generation and storage, encrypting, decrypting, signing, pinning, verification, linking UI, lock indicators | web client | New. WebCrypto and IndexedDB only, no dependencies. The Android app gets it through the WebView. |
| Notifications | sidecar sends a push without text; web client and Android show it | The Android native `Notifier` already shows a push without a preview. |
| `/api` proxying, CSP | gateway or reverse proxy | **No change.** WebCrypto and IndexedDB need no CSP changes, and the page is already a secure context. |

**No plugin API.** dsc-ircd learns nothing about encryption. The only shared conventions are the `+dsc/e2e` client tag and the envelope format in the message text, both of which the daemon carries without reading.

### How server features treat an encrypted message

| Feature | Behavior |
|---------|----------|
| **Ingest and storage** | Stored in `messages` like any DM, with the envelope as `text` and `+dsc/e2e` in `tags`. `seen`, unread, threads (`+draft/reply` stays plain), and `/v1/changes` work unchanged. |
| **Search** | Not indexed in `messages_fts`. Search never returns it. Indexing ciphertext would only add noise. |
| **Link previews** | Not queued. The sidecar sees no URLs. The client does not fetch previews itself, because that would tell the linked site the reader's address, and the CSP's `connect-src` blocks it anyway. |
| **Activity and mentions** | Mention parsing is skipped. A 1:1 DM already notifies the recipient through the DM rule in `push::alert_kind`, so nothing is lost. Keyword alerts cannot match. |
| **Push** | Queued as today for a DM. The payload never carries text, whatever `push_preview` says. It names the sender and the conversation, which the server knows anyway. Later, the service worker could fetch the message and decrypt it with the keys in IndexedDB. |
| **Edits** | An edit of an encrypted message must itself be encrypted. The client refuses to send a plaintext edit of an encrypted message and ignores one it receives. The sidecar stores the new envelope through the existing `apply_edit`. |
| **Deletes** | Unchanged. A delete is a `TAGMSG` with no text, and the sidecar blanks the envelope as it blanks text today. The event log keeps the ciphertext, which no one can read without a device key. |
| **Retention** | Unchanged. Retention works by timestamp, so expiry removes ciphertext like plain text. The retention note's caveats about the event log and backups matter less here, because those copies are ciphertext. |
| **Quotes (forward)** | The client does not offer forward for encrypted messages. If one arrives anyway, the sidecar treats an encrypted source as unavailable, so the quote card never shows ciphertext or text. |
| **Files** | Slice 1 refuses to attach files in an encrypted DM. The sidecar does not have to enforce it: a file attached anyway is plain, and the client labels it "Not encrypted". |
| **Drafts and `/v1/sent`** | Drafts for an encrypted DM are not synced. `/v1/sent` returns envelopes, and the client decrypts them on the device. |
| **Pins, saves, reminders, bookmarks** | Work by msgid. The client decrypts the pinned or saved message when it shows it. A reminder's own note is plain text. |
| **dsc-ircd** | Nothing changes. DMs never enter `CHATHISTORY`. |

## 6. Failure cases

| Case | What happens | What the person sees |
|------|-------------|----------------------|
| **Lost or stolen device, other devices still available** | From another device the person chooses **Remove device**. That device signs a revocation with the account key and the sidecar publishes it, and peers stop encrypting to the removed device. If the lost device may be in someone else's hands, also choose **Reset encryption** (below), because that device held the account key, and end its Toight session as `auth.md` describes. Without forward secrecy, whoever has the lost device can still read everything it could read before. | Remove: nothing for peers. Reset: peers see a key-change warning. |
| **All devices lost** | The person signs in on a new device and chooses **Reset encryption**. A new account key replaces the old one, and all old devices are dropped. Older encrypted messages stay unreadable. | Them: "Messages encrypted before the reset cannot be read on this device." Peers: the key-change warning. |
| **New device** | Linked from an existing device as in section 4. If there is no existing device, the only option is a reset. | "Approve this device from one of your other devices", or "Reset encryption" with a warning about losing old messages. |
| **Peer's key changed** | Sending in that DM pauses until the person accepts the new key. Received messages from the new key are shown with the warning above them. | The key-change banner and **Continue**. |
| **A message cannot be decrypted** | Not encrypted for this device (sent before linking or after removal), a damaged or truncated envelope, a bad signature, or an unknown version. Bad signatures and damaged envelopes are never shown as text. | "🔒 This message cannot be read on this device", with the reason in the message's details. |
| **Mixed encrypted and plain history** | Every message carries its own state. Encrypted messages show the lock. A plain message in a conversation that is encrypted shows "Not encrypted" next to it. History from before encryption was turned on is not marked, because it was never promised. Turning encryption on or off adds a system line, so the change is visible in the timeline. | A lock or a "Not encrypted" label per message. |
| **A client that does not support encryption** | An ordinary IRC client, an older Toight page held by the service worker cache, or a Toight client on an install that disabled the feature. It receives the line as text: a short readable prefix (`[encrypted message, open Toight to read]`) and then the envelope. If that client replies, its reply is plain and the Toight side marks it "Not encrypted". | IRC user: the prefix and an unreadable blob. Toight user: their reply labeled. |
| **Peer has no encryption keys** | The toggle cannot be turned on. If the peer later resets and has no device, sending pauses with "Bob has no devices that can read encrypted messages." Sending plain text instead requires an explicit choice, never a silent fallback. | The reason, and a **Send unencrypted** option that turns encryption off for the DM. |
| **Message too long for one envelope** | The composer refuses before sending (section 7). | "This message is too long to send encrypted. Split it up." |
| **Sidecar down** | Encrypted messages are still delivered live through dsc-ircd. Clients use cached device lists, and pinned keys are in IndexedDB. A device list older than a day forces a refresh before sending, so a removed device does not keep receiving keys indefinitely. Linking and resets wait. | Sending works with a fresh enough cache. Linking says "Try again later." |
| **Operator restores an old sidecar backup** | Device lists and revocations can go back in time, so a removed device may reappear. Clients never accept a device list older than the newest one they have seen (it carries a counter signed by the account key) and show the key-change warning instead. | A warning, not a silent rollback. |
| **Signed out on a shared computer** | Keys stay unless the person picked "remove encryption keys". The next person to sign in with a different account cannot use them, because keys are stored per account. The same account signing in again can. | The sign-out dialog explains the choice. |

## 7. Smallest first slice, and what comes later

### What the envelope looks like

The text of an encrypted `PRIVMSG` is:

```text
[encrypted message, open Toight to read] dsce1.<base64url envelope>
```

and the line carries `+dsc/e2e=1`. The envelope holds, in order: version; sender device id; one ephemeral P-256 public key; for each recipient device, its id and the message key wrapped with a key derived by HKDF from ECDH(ephemeral, device); a nonce; the AES-GCM ciphertext; and the sender device's ECDSA signature over all of it. The associated data binds the sender account, the recipient account, and the purpose (`dm`), so an envelope cannot be replayed into another conversation. The plaintext is a small JSON object with the text, a random message id, and for an edit, the random id of the message it replaces. The client checks that id, so the server cannot point an edit at a different message.

The ciphertext goes in the text, not in a tag, because the tag block is capped at 4096 bytes and the text allows `max_line_bytes` (default 8192). One line keeps the envelope out of multiline batches. Slice 1 caps plaintext at about 4 KB and an account at 10 devices, which keeps the line well inside the limit. Encrypted multiline (up to 16384 bytes) is later work.

### Gate

None hard. Org mode and the event log must be on, as for any Toight install. The multi-device slice in dsc-ircd should land first, or alongside, because encryption is much more useful when a phone and a laptop can both stay connected. The design does not depend on it.

### Slice 1: encrypted 1:1 DMs between Toight clients (sidecar and web client only)

1. **Config:** a sidecar table, placed after the plain keys:

   ```toml
   [e2ee]
   enabled = true      # off by default
   max_devices = 10
   ```

   With it off, the directory routes return `404`, and the client hides every encryption control, using the existing feature detection by `404`.
2. **Sidecar directory** (new `sidecar/src/e2ee.rs`): tables `e2ee_accounts` (account, account public key, a reset counter), `e2ee_devices` (account, device id, public keys, account signature, label, created and revoked times, signed list counter), and `e2ee_links` (pending link requests and their encrypted responses, in memory or in a table with a 10-minute expiry). Routes: `GET /v1/e2ee/keys/{account}`, `PUT /v1/e2ee/identity` (first key or reset), `POST /v1/e2ee/devices`, `POST /v1/e2ee/devices/{id}/revoke`, `POST /v1/e2ee/links`, `GET /v1/e2ee/links`, `POST /v1/e2ee/links/{id}/approve`, `GET /v1/e2ee/links/{id}`. Every route is scoped to the bearer's account, except reading another account's public keys. Link requests and resets are rate limited. Key changes appear in `/v1/changes` so open pages refresh.
3. **Sidecar ingest:** recognize `+dsc/e2e` in `apply_message` and the edit path. Skip FTS, previews, mention parsing, and keyword alerts. Force a push without text. Treat an encrypted message as unavailable as a quote source.
4. **Web client:** a new `core/e2ee.js` for keys, IndexedDB storage, the envelope, pinning, and the security code. Hook into the DM send path in `client.js` before pacing and splitting, and into both receive paths (live IRC and `/v1/dms/{peer}/messages`). UI for the DM toggle, the lock and "Not encrypted" labels, the key-change banner, device management and linking in Settings, the reset flow, and the sign-out choice. Drafts for encrypted DMs are not synced. Files, forward, and scheduled send are disabled for encrypted DMs.
5. **Android:** no native change. The WebView runs the same client. Check that IndexedDB persists across app restarts and that a push without text shows "New message from …".
6. **Tests:** sidecar tests for the directory (first key, a second key refused without reset, an unsigned device refused, revocation, link expiry, limits, auth scoping) and for ingest (encrypted messages not searchable, no previews, no push text with `push_preview = true`, unavailable as a quote source, edits stored). Web client unit tests for the envelope (round trip, every recipient device can open it, a wrong device cannot, a tampered byte fails, a bad signature fails, a replay into another DM fails, an edit pointing at the wrong message is rejected), pinning and key-change handling, device-list rollback refusal, and the length cap. A manual check with two accounts on three devices, including a device removal and a reset.
7. **Docs:** `docs/dev/security.md` (the threat model from section 2, word for word), `limitations.md` (replace "No end-to-end encryption" with what exists and what does not), `configuration.md` (`[e2ee]`), `operations.md` (backups contain only public keys and ciphertext for encrypted DMs, and what an operator reset of an account's keys looks like to users), `troubleshooting.md`, the user guide (turning it on, linking a device, what the lock means, what is lost with your devices), and `AGENTS.md` in both repositories (the "cannot do" list and the needs table).

**Not in slice 1:** channels, group DMs, encrypted files, client-side search, key backup, sharing old history with a new device, forward secrecy, decrypting push previews in the service worker, encrypted scheduled send, encrypted multiline, hiding reactions or reply structure, IRC client support, any dsc-ircd change, and an Android build with bundled web files.

### Later, roughly in order

1. **Encrypted files in DMs:** the client encrypts the file with a random key before upload, and the key travels inside the encrypted message.
2. **Scheduled send of encrypted DMs:** the client encrypts at scheduling time, and the sidecar stores and sends the envelope unchanged. Devices linked between scheduling and delivery cannot read it.
3. **Notification previews on the device:** the service worker fetches the message on push and decrypts it with the keys in IndexedDB. The Android native path would need a key shared with native code, which needs its own design.
4. **History for a new device:** an existing device re-encrypts old message keys for it, at the person's choice.
5. **Encrypted key backup** protected by a recovery passphrase that the server never sees. The server would hold a ciphertext that could be attacked offline, so the passphrase must be long and the docs must say so.
6. **Client-side search** over messages already decrypted on the device.
7. **Group DMs**, using the same per-message fan-out with a member list signed by the members, then **channels** with MLS, if the product question about newcomers and history is settled first.
8. **Forward secrecy** through a ratchet (Double Ratchet for DMs, or MLS for everything).
9. **A client whose code the operator does not serve:** the Android app with the web files bundled and signed, so an operator who changes the served page cannot change it.

## 8. Honest limits

- **Not single sign-on.** Encryption keys sit on top of whatever sign-in an account uses. SSO is [sso-design.md](sso-design.md). An account takeover still gives the attacker the account's chat, minus encrypted history, and peers see a key-change warning if they reset keys.
- **Not calls.** There is no voice, video, or screen sharing, encrypted or otherwise.
- **Not a marketplace or a plugin API.** Nothing here adds extension points to dsc-ircd or the sidecar.
- **Not a defense against the person you are talking to.** They can screenshot, photograph, copy, or forward by hand.
- **Not a defense against an operator who changes the client code** (section 2).
- **Not metadata privacy.** Who, when, how often, reactions, and reply structure are visible to the server.
- **Not recoverable.** Lose every device and the encrypted history is gone. That is the point, and people must be told before they turn it on.
- **Not for channels or group DMs** in the first slice.
- **Not compatible with ordinary IRC clients.** They see a placeholder and a blob.
- **Not retention or deletion.** Those features still work by timestamp and msgid. Encryption makes the copies they leave behind unreadable, but it does not remove them.

## Open questions

1. Should encryption be per-DM opt-in (proposed), or on by default for every DM once both people have keys? Default-on is safer but makes search and previews silently disappear for everyone.
2. Should **Reset encryption** require a fresh sign-in (for example a session less than 10 minutes old), so a stolen long-lived session cannot reset someone's keys quietly? Peers still see the warning either way.
3. Is the plain prefix on the wire (`[encrypted message, open Toight to read]`) right for IRC clients, or should the envelope go in a tag and the text carry only the prefix? That limits envelopes to under 4 KB.
4. Should the operator be able to disable encryption for some accounts (bots, compliance-reviewed roles)? Today there is no admin screen to express that.
5. Is P-256 acceptable for slice 1, or should it wait until X25519 is available in every supported WebView?
6. Should "Send unencrypted" be allowed at all once a DM is encrypted, or should the person have to turn encryption off first? The proposal is the latter, through the visible toggle.

## Code read for this note

- Sidecar: `sidecar/src/ingest.rs` (`conversation`, `apply_message`, edit handling), `sidecar/src/store.rs` (`messages` schema with `dm_a`/`dm_b`, `seen`), `sidecar/src/api.rs` (`/v1/dms`, `/v1/dms/{peer}/messages`), `sidecar/src/push.rs` (`alert_kind`, `push_preview`, `FRESH_MS`), `sidecar/src/search.rs` (`messages_fts`), `sidecar/src/files.rs`, `sidecar/src/drafts.rs` (draft sync, `/v1/sent`), `sidecar/src/scheduled.rs` (delivery as the author), `sidecar/src/group_dms.rs` (group DMs are `#gdm-` channels), `sidecar/src/activity.rs`.
- Web client: `web/public/js/core/client.js` (DM send path, `multilinePlan`, live receive), `web/public/js/core/drafts.js`, `web/public/js/core/api.js`, `web/public/js/ui/app.js` (Web Storage), `web/public/sw.js` (push display), `web/gateway/gateway.py` (CSP).
- Android: `android/app/src/main/java/com/decisionsciencecorp/toight/Notifier.kt`, `PushPayload.kt` (native push display from the payload).
- Docs: `AGENTS.md`, `docs/dev/limitations.md`, and the uncommitted `delete-history-design.md`, `retention-design.md`, and `sso-design.md` in the main checkout.
- dsc-ircd `org-chat` (read only): `docs/EVENT-LOG.md` (§ 3.2 tags, § 12 offline DMs, edits and deletes, § 13 multiline), `docs/protocol.md` (message tags, org mode), `crates/ircd/src/config.rs` (`max_line_bytes` default 8192), `crates/ircd-core/src/tags.rs` (`MAX_TAG_BLOCK_BYTES` 4096), `crates/ircd/src/session/multiline.rs` (`max-bytes` 16384).
- dsc-ircd multi-device worktree (read only, uncommitted): `docs/protocol.md` § Several connections per account.
