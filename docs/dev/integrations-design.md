# Design: integrations with outside tools

Status: **slice 1 (incoming webhooks) implemented** in the sidecar and web client; later slices are design only. Tracks [issue #3](https://github.com/decisionsciencecorp/ircd-org/issues/3). Where this note and the code differ, the code and [configuration.md](configuration.md#integrations), [operations.md](operations.md#integrations-incoming-webhooks), and [API.md](../../sidecar/docs/API.md#incoming-webhooks) win.

## In plain English

Today a team cannot connect an outside tool (CI, monitoring, a deploy script, an uptime checker) to Toight except by writing an IRC bot and giving it an account. There is no app marketplace, no install button, and dsc-ircd has no plugin API.

This note proposes:

- **One shape first: incoming webhooks.** An outside tool sends `POST https://chat.example.com/api/v1/hooks/<name>` with a bearer token and `{"text": "..."}`. The message appears in a channel or DM, posted by a **bot account** the administrator created for that tool.
- **The bot account is an ordinary Toight account.** It is an `[[accounts]]` entry in dsc-ircd, its nick equals its account name, and its messages go through dsc-ircd and the event log like anyone else's. The sidecar marks it as an integration so the web client can label it.
- **The sidecar does the work, as it already does for scheduled send.** It checks the token, checks where the message may go, queues it, and delivers it over IRC with a short-lived session ticket for the bot account. dsc-ircd gets no new key, hook, or callback.
- **Outgoing webhooks, interactive bots, and a marketplace come later.** Each adds outbound connections, loop risks, or a trust model that a small team does not need on day one.

## What exists today

| Fact | Where | Why it matters here |
|------|-------|---------------------|
| Every identity is an `[[accounts]]` entry; in org mode the nick must equal the account name; names are ASCII letters, digits, `_`, `-` | dsc-ircd `validate_org_accounts`, `org::nick_refusal`; [auth.md](auth.md#accounts) | An integration needs an account, created by an administrator. |
| One IRC connection per account; a new sign-in disconnects the older one (`Session replaced by a new connection`) | dsc-ircd `docs/protocol.md` | Two things using one bot account at once keep replacing each other. Deliveries for one account must be serialized. |
| The sidecar can already post as an account without its password: the scheduled-send worker mints a two-minute ticket, connects to `irc_upstream`, joins, sends, waits for `PONG`, and quits | `sidecar/src/scheduled.rs`; [API.md § Scheduled send](../../sidecar/docs/API.md#scheduled-send) | Webhook delivery can reuse this path almost unchanged. |
| The event log records the sender's SASL `account`, set by the server | dsc-ircd `docs/EVENT-LOG.md` § 3 | The sidecar can tell an integration's messages apart by account name, which a client cannot forge. Client tags cannot be trusted for this. |
| Bearer tokens are 256 random bits, stored only as SHA-256, never in a URL | [auth.md](auth.md#bearer-sessions-on-the-sidecar) | Webhook tokens follow the same rules. |
| The gateway forwards every `/api/*` request to the sidecar and checks `Origin` only on `/irc` | `web/gateway/gateway.py` `proxy_api` | A webhook from a server with no `Origin` reaches the sidecar with no gateway change. |
| A program can already sign in as an account over IRC (SASL PLAIN) and act as a bot | dsc-ircd | A team that writes its own IRC bot needs nothing from this design. See section 3. |

## 1. What a person experiences

### Someone in the team

1. The administrator says "deploy notices now go to #deploys". Nothing to install, click, or approve.
2. In #deploys, messages appear from **Deploys**, with a small **App** label next to the name and the bot account's name (`deploy-bot`) in the profile card. They read, react, reply in threads, search, pin, and save these messages like any other.
3. An integration may also send a direct message to a person, for example "your build failed". It shows up as a DM from `deploy-bot`, with the same label. Push notifications, mentions, mutes, and do-not-disturb work as they do for people.
4. Replying to the bot, in a thread or a DM, goes nowhere outside Toight in the first slice. The bot does not read. The profile card says so: "Posts from an outside tool. Replies are not sent back."
5. People never leave Toight to see the messages. Links in the text open in a new tab, as they do today.

### What stays an ordinary chat account

- **The bot account is an ordinary account.** It has a nick, a profile, and channel memberships. It appears in the people directory, in search results as an author, and in mention autocomplete. Channel operators can kick it like anyone else.
- **Nobody signs in to the web client as the bot.** The sidecar refuses `POST /v1/session` for an account marked as an integration, with the same `401 invalid credentials` answer as a wrong password, so it reveals nothing.
- **People's own accounts are unchanged.** An integration never posts as a person, and a person's token never posts to a webhook.

### Turning an integration off

| Who | How | Effect |
|-----|-----|--------|
| A channel operator | Kick the bot from the channel (`/kick deploy-bot`, or the member list) | The integration stops posting to that channel, and stays stopped (section 6). Other destinations keep working. |
| Any member | Mute the channel, as today | Fewer notifications; messages still arrive. Muting one sender is later work. |
| A DM recipient | Nothing in slice 1 beyond muting the DM | Blocking one integration is later work. Ask the administrator. |
| The administrator | Set `enabled = false` on the integration, or remove it, and restart the sidecar | Every request for that hook is refused at once. dsc-ircd does not need a restart. |
| The administrator, token leaked | Replace `token_sha256` with the hash of a new token and restart the sidecar | The old token stops working at once. |

## 2. What the operator configures

### The first shape: incoming webhook into a bot account

Why incoming webhooks first:

| Shape | What a small team uses it for | Why it is or is not first |
|-------|-------------------------------|---------------------------|
| **Incoming webhook** | CI results, deploy notices, uptime alerts, cron job reports, "new signup" pings | First. The tool only needs to make one HTTPS request. The sidecar makes no outbound connection, reads nothing, and cannot loop by itself. Nearly every CI system, monitor, and script can send a `POST` with a header. |
| **Bot account that speaks IRC** | A team's own bot that reads and answers (`/deploy`, a standup bot) | **Already possible today.** Give the program an `[[accounts]]` entry and let it connect with SASL PLAIN over the TLS or WSS listener. This design documents it (section 3) but adds no code for it. |
| **Outgoing webhook** | "When someone writes `!ticket` in #support, call our ticket system" | Later. It needs outbound requests to internal addresses (the link-preview fetcher deliberately refuses those), a signing secret, retries, loop rules, and a way for the tool to answer. |
| **Marketplace or installable apps** | One-click Jira, GitHub, PagerDuty | Later, possibly never. It needs a public app directory, OAuth between Toight and the vendor, per-app scopes, admin screens to grant them, and a review process for third-party code. A self-hosted install with a config file and no admin screen has none of that, and each vendor app would also need a Toight-specific adapter that nobody maintains yet. |

### dsc-ircd config

No new keys. The administrator adds one account per integration, exactly as for a person:

```toml
[[accounts]]
name = "deploy-bot"
password = "GENERATED"   # random, never used, never handed out (section 5)
```

Then restart dsc-ircd and the sidecar, as for any account change. Account names follow the existing rules. A suffix such as `-bot` is a convention, not a requirement.

### Sidecar config

A sketch, not final key names. Plain keys stay above tables, as the sidecar config requires.

```toml
# Already required for scheduled send; integrations deliver the same way.
session_secret_file = "/etc/dsc-ircd/session.key"
irc_upstream = "wss://127.0.0.1:7668/"
irc_ca_file = "/etc/dsc-ircd/certs/cert.pem"
irc_tls_name = "localhost"

[[integrations]]
name = "deploys"                       # the URL segment: /api/v1/hooks/deploys
account = "deploy-bot"                 # must exist in accounts_file
display_name = "Deploys"               # shown instead of the account name
token_sha256 = "HEX_SHA256_OF_THE_TOKEN"
destinations = ["#deploys", "#ops"]    # channels, and @account for DMs
default_destination = "#deploys"       # used when a request names none
allow_broadcast = false                # refuse @channel, @here, @everyone in text
enabled = true
```

The token itself is not in the config. The operator generates it on the host into a `0600` file, writes only its SHA-256 into `token_sha256`, hands the token to the tool's secret store, and then deletes the file. A sketch of the steps, none of which prints the token:

```bash
umask 077
head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > /root/deploys.token
tr -d '\n' < /root/deploys.token | sha256sum | cut -d' ' -f1   # paste into token_sha256
```

A later `toight-sidecar new-hook-token --out FILE` subcommand can replace this (open question 2).

Startup rules, all of which stop the sidecar with an error naming the key, never a value:

- `[[integrations]]` without `session_secret_file` and `irc_upstream` is an error. Integrations deliver through tickets only.
- `account` must exist in `accounts_file` and must be a ticket-capable name (no `.`).
- Each `name` and each `account` may appear in only one integration. `name` uses the account-name alphabet.
- `token_sha256` must be 64 hex characters, and different from every other integration's.
- Every destination must be `#channel` or `@account`. A DM destination must exist in `accounts_file`. `default_destination`, if set, must be in `destinations`.
- No more than a fixed number of integrations (proposal: 50) and destinations per integration (proposal: 20).

### Gateway, proxy, and web client config

- **Gateway:** no change. `/api/v1/hooks/...` is proxied like any other `/api` path.
- **Reverse proxy:** no change. An operator who wants only certain networks to reach the hooks can add a proxy rule for `/api/v1/hooks/` (for example nginx `allow` and `deny`). The sidecar cannot do this itself, because behind the gateway every request comes from `127.0.0.1`.
- **Split layout:** hooks live on the API host, for example `https://irc.example.com/api/v1/hooks/deploys`. No CORS is involved, because the sender is a server, not a browser.
- **Client config:** none. The page learns which accounts are integrations from the sidecar (section 5).

## 3. From integration to Toight account to dsc-ircd nick

### Rules

1. **An integration is exactly one Toight account.** The account name is what dsc-ircd uses as the nick, what the event log records as the author, and what every sidecar table is keyed by. The integration's `name` is only the URL segment.
2. **The nick equals the account name**, as org mode requires. Nothing from the request (no `username`, no `icon_url`, no per-message display name) changes who the author is. Slack-style per-message name overrides are not supported, because in chat a name that looks like someone else's is a trust problem.
3. **The administrator creates the account.** There is no self-service registration of integrations.
4. **An account is used by one thing at a time.** Because dsc-ircd keeps one connection per account, a webhook integration's account must not also be used by an IRC bot program or a person. Deliveries for one integration account are serialized in the sidecar. The sidecar cannot detect an outside program using the same account. Operators must not share an account, and the config docs will say so.
5. **The "integration" label comes from the sidecar config, not from the message.** The event log's `account` is server-set, so the sidecar can mark a message as coming from an integration without trusting any client tag.

### Joining channels

The scheduled-send worker never joins a channel for an account that is not already a member. An integration account starts with no memberships. The rule:

- If the account has **never** had a membership record for a configured destination channel, the delivery joins it. The bot appears in the member list from then on.
- If the account's latest record for that channel is a **`KICK` or `PART`** that is newer than the moment the sidecar first saw that destination in the config, the delivery does not rejoin. The request is refused (section 6). This is what makes a kick a lasting "off switch" for a channel. The sidecar keeps a small table of `(integration, destination, listed_at)` to make that comparison. To let the bot back in, the administrator removes the channel from `destinations`, restarts the sidecar, adds it back, and restarts again. That gives the destination a new `listed_at`, so the next delivery joins once. Open question 3 asks whether something simpler is worth building.
- An archived channel refuses the request (`403`), as it refuses other writes.
- A renamed channel is followed, as scheduled send already does.

### Self-written IRC bots (no change)

A team that wants an interactive bot today gives it an `[[accounts]]` entry and has it connect over the TLS listener with SASL PLAIN, a nick equal to the account name, and `message-tags` if it wants threads. Its messages are ordinary messages. If that account is also listed in `[[integrations]]`, the sidecar would kick it off on every delivery (rule 4), so the two are kept separate.

## 4. Who owns what

| Concern | Owner | Notes |
|---------|-------|-------|
| Who may be on the server at all (`[[accounts]]`), nick = account, one connection per account | dsc-ircd | Unchanged. The sidecar cannot create a bot that dsc-ircd does not list. |
| SASL and ticket verification | dsc-ircd | Unchanged. The bot signs in with a ticket the sidecar minted, as scheduled send does. |
| Channel membership, kicks, invites, archive refusals, flood limits | dsc-ircd | Unchanged. dsc-ircd enforces `flood_lines_per_window` on the bot's connection like any other. |
| Writing the event log | dsc-ircd | Unchanged. A bot message is an ordinary `PRIVMSG` record. |
| The `/v1/hooks/{name}` route, token check, destination list, broadcast rule, rate limits | sidecar | New module, for example `sidecar/src/hooks.rs`. |
| The delivery queue and the IRC delivery | sidecar | A new table and worker that reuse the scheduled-send client code. |
| Marking accounts as integrations, display name | sidecar | From config. Exposed through `GET /v1/people` and profiles. |
| Refusing web sign-in for integration accounts | sidecar | In `POST /v1/session`. |
| The **App** label and the "replies are not sent back" note | web client | Small UI change. No dependencies, no build step. |
| `/api` proxying | gateway or reverse proxy | Unchanged. |

**No plugin API, no new dsc-ircd hook.** The only coupling between the two services stays what it is today: the accounts list, the ticket format with its shared secret, the IRC connection, and the event log. Putting webhooks in the gateway was considered and rejected: the gateway is optional, holds no state, and cannot mint tickets.

## 5. Auth for an integration

### What authenticates what

| Step | Credential | Rules |
|------|-----------|-------|
| Tool → sidecar | **Webhook token**, sent as `Authorization: Bearer <token>` | 256 random bits, generated on the host. The sidecar keeps only its SHA-256, from config, and compares hashes in constant time. Never in a URL, never logged. A plain SHA-256 is enough because the token is random; slow password hashing is for low-entropy passwords. |
| Sidecar → dsc-ircd | **IRC session ticket** for the bot account | Minted per delivery, valid for at most two minutes, exactly as for scheduled send. The bot's `[[accounts]] password` is never read or used. |
| Bot → web client | none | `POST /v1/session` refuses integration accounts. |

The token is **scoped**: it can post text to the destinations in its own integration's list, as its own bot account, and nothing else. It cannot read messages, list channels, upload files, or call any other route. Other routes see a webhook token as an unknown bearer token and answer `401`, because webhook tokens are not sessions.

### Why not the other options

| Option | Why not |
|--------|---------|
| Tool signs in with the bot's password through `POST /v1/session` and uses the full API | The bot's token would read every channel the bot is in and every DM sent to it, which is far more than a deploy notice needs. The tool would also need the account password, which then lives in a CI system. |
| Token in the URL (`/hooks/<secret>`), as Slack does | It ends up in proxy access logs, browser history, and screenshots of CI settings, and `auth.md` promises that tokens never appear in a URL. Some tools cannot set headers (GitHub repository webhooks, for example), so this is listed as later work behind an explicit per-integration opt-in, or replaced by HMAC signature checks (section 7). |
| A new kind of long-lived "API key" for people | Not needed for this shape, and it would be a second credential type for every account. |

### What does not change

- **Passwords.** Account passwords are still config entries, plaintext today and Argon2id once the hashing slice lands. The bot account's password is a random value that nobody is given. Once the hashing slice lands, it should be a **locked hash** of a random value that is thrown away, as the SSO design note (issue #2) proposes for SSO-only accounts. Integrations neither read nor compare it.
- **Session tickets.** Same format, same secret, same checks in dsc-ircd. Ticket lifetime for deliveries stays at two minutes.
- **Bearer sessions for people.** Unchanged.

### Request and response (sketch)

```http
POST /api/v1/hooks/deploys
Authorization: Bearer <token>
Content-Type: application/json

{"text": "Deployed api 4.2.1 to production", "to": "#deploys"}
```

- `text` is required, follows the scheduled-send text rules (at most 16 KiB, line breaks kept, sent as one multiline batch when dsc-ircd offers it), and renders like any message, with the same formatting.
- `to` is optional and must be in `destinations`. Without it, `default_destination` is used.
- Optional `reply_to`: a msgid in the same conversation, to post into a thread. Useful for "build started" followed by "build finished" in the same thread, when the tool remembers the first answer's `msgid`.
- The body is at most 36 KiB, as for scheduled send.

All checks that need no IRC connection run before the request is answered: token, `enabled`, destination, archive state, kicked state, broadcast rule, text limits, and rate. Then the delivery is stored and the sidecar answers `202 {"id": 913, "status": "queued"}`. The delivery itself happens within seconds. A failure at the IRC step is logged (integration name, destination, and reason; never the text) and counted. The sender does not learn of it in slice 1 (open question 1).

## 6. Failure cases

| Case | What happens | What the sender or person sees |
|------|-------------|--------------------------------|
| **Missing or wrong token**, unknown integration name, or `enabled = false` | `401` with `WWW-Authenticate: Bearer`, the same for all four, so the route does not reveal which names exist. Counted per integration name and globally, like failed logins (proposal: 5 and 100 per minute). Over the limit, `429` even for a correct token, until the window passes. | Sender: `401` or `429`. Nothing appears in chat. |
| **Destination not allowed** (`to` not in `destinations`) | `403 {"error": "destination not allowed"}`. | Sender only. |
| **Destination gone**: channel archived | `403 channel is archived`. | Sender only. Archived channels stay readable. |
| **Destination gone**: bot was kicked or parted | `409 {"error": "the integration was removed from #deploys"}`. It is not rejoined (section 3). | Sender only. The channel stays quiet, which is what the operator who kicked it wanted. |
| **Destination gone**: DM account removed from `accounts_file` | Caught at startup: the sidecar refuses to start and names the integration. | The administrator fixes the config. |
| **Destination gone**: channel renamed | Followed to the new name, as scheduled send does. | Nothing visible. |
| **Thread root gone** (`reply_to` unknown, deleted, or in another conversation) | `404 {"error": "unknown thread root"}`. | Sender only. |
| **Text over the limits**, or `@channel` / `@here` / `@everyone` while `allow_broadcast = false` | `413` or `400` with a readable error. | Sender only. |
| **Rate** | Per integration: a token bucket (proposal: 1 message per second, bursts of 10). Each integration's account has at most 100 queued deliveries. Over either, `429` with `Retry-After`. The worker sends one delivery at a time per account, and the multiline batch keeps a long message to one IRC message, so dsc-ircd's own flood window (30 lines per 10 s by default) is not hit in normal use. | Sender: `429`. In chat: at most a steady trickle, never a flood. |
| **IRC refuses or the connection fails** | The delivery is marked failed with a reason and logged. Not retried automatically in slice 1, so a message is never posted twice. A delivery in progress when the sidecar stopped is marked failed at the next start, as scheduled send does. | Sender already had `202`. The operator sees the failure in `journalctl -u toight-sidecar`. |
| **dsc-ircd down** | Deliveries fail as above. New requests are still accepted while the queue has room. | Sender: `202`, then nothing in chat. |
| **Sidecar down** | The gateway answers `502`. Most webhook senders retry later on their own. | Sender: `502`. |
| **Loop: a bot that answers itself** | Not possible with incoming webhooks alone: the sidecar never sends anything outward because of a message. An outside loop is still possible if a tool watches Toight through its own IRC bot and posts back through a webhook. Three guards: rate limits bound the damage, outgoing webhooks (later) will never fire on messages from integration accounts, and the sidecar refuses a webhook whose text is identical to the same integration's previous message within 10 seconds (`409 duplicate message`). | In the worst case, a bounded burst in one channel, then `429` or `409`. The administrator disables the integration. |
| **Token leaked** | The administrator replaces `token_sha256` and restarts the sidecar. Messages already posted remain, like any message. | Senders with the old token get `401`. |
| **Two things use the bot account** | Each delivery replaces the other connection (`Session replaced by a new connection`). | IRC-client users may see the bot quit and join. Fix the config (section 3, rule 4). |
| **Bot connection noise** | Each delivery is a short connection: IRC clients in the channel see the bot join and quit around each message. The web client adds no timeline line for a join or quit (`web/public/js/core/state.js`), but the bot flickers online and then offline in the member list. | Noise in IRC clients, a presence flicker in Toight. A long-lived bot connection is later work. |

## 7. Smallest first slice, and what comes later

### Gate

Scheduled send must be configured (`session_secret_file` and `irc_upstream`), because delivery reuses it. The hashed-password slice is **not** a gate: integrations never use the bot's password. Once that slice lands, operators should store a locked hash for bot accounts, and the docs should say so.

### Slice 1: incoming webhooks into a bot account (sidecar and web client only)

1. **Config:** `[[integrations]]` in `sidecar/src/config.rs`, with the startup checks from section 2, plus `config.example.toml` and [configuration.md](configuration.md).
2. **Route:** `POST /v1/hooks/{name}` in a new `sidecar/src/hooks.rs`, outside bearer-session auth, with its own token check, failure counter, token bucket, body limit, and all synchronous checks from section 5. Listed in `changes::UNTRACKED`, because the message itself reaches clients through ingest, and documented in [API.md](../../sidecar/docs/API.md).
3. **Queue and worker:** a `hook_deliveries` table (integration, destination, reply-to, text, status, error, timestamps) and a worker that reuses the scheduled-send IRC client: one delivery at a time per account, first-join rule from section 3, mark sent or failed, never resend. Rows are deleted 30 days after their last change, like scheduled rows, and `text` is cleared as soon as a row is sent.
4. **Accounts:** `POST /v1/session` refuses integration accounts with `401 invalid credentials`. `GET /v1/people` and profiles gain `"integration": true` and the configured display name. The sidecar does not write the bot's profile row; it overlays the config at read time.
5. **Web client:** the **App** label next to integration authors in the timeline, the member list, and the profile card, plus the "replies are not sent back" note. Older sidecars without the field show no label (feature detection, as usual).
6. **Tests:** sidecar unit tests for wrong token, unknown name, disabled integration, the same `401` for each, the failure limiter, rate limit, queue cap, destination not allowed, archived channel, kicked bot not rejoined, never-joined channel joined once, rename followed, DM to an offline account, thread reply, broadcast refusal, duplicate refusal, oversize text, refused web sign-in for an integration account, and the "integration" flag in people. An end-to-end case in `tests/features_e2e.rs` against a real dsc-ircd. Web client tests for the label with and without the field.
7. **Docs:** [configuration.md](configuration.md), [operations.md](operations.md) (adding an integration, rotating a token, turning one off), [security.md](security.md), [limitations.md](limitations.md), [troubleshooting.md](troubleshooting.md), the user guide (what the **App** label means, how a channel operator removes a bot), and `AGENTS.md` in both repositories (a setup question about integrations, and the token procedure).

**Not in slice 1:** any dsc-ircd change, outgoing webhooks, interactive bots run by the sidecar, slash commands, buttons or interactive messages, file uploads from webhooks, Slack-compatible or other fixed payload formats, GitHub or other HMAC signature checks, tokens in URLs, delivery status for the sender, automatic retries, per-person muting of one integration, admin screens, and a marketplace.

### Later, roughly in order

1. **Delivery status for the sender:** `GET /v1/hooks/{name}/deliveries/{id}` with the same token, or an optional `"wait": true` that answers after delivery, bounded to a few seconds.
2. **Fixed-format adapters**, one at a time, for tools that cannot send `{"text"}`: Alertmanager, Grafana, GitHub (with `X-Hub-Signature-256` HMAC verification instead of a bearer header), and a Slack-compatible subset (`text` only). Each adapter turns the tool's JSON into text in the sidecar.
3. **Mute one sender:** a per-person preference to mute an integration account everywhere.
4. **File attachments from webhooks:** upload as the bot account and link with `+dsc/file`. Ingest already requires the uploader to be the sender, which the bot is.
5. **A long-lived connection per integration account** to remove join and quit noise, with reconnect handling.
6. **Outgoing webhooks:** on an ingested message in a listed channel that matches a trigger, `POST` to a configured URL with an HMAC signature, outside the ingest transaction, through a fetcher with its own allow-list of destination hosts (private addresses allowed only when listed by the operator). Messages from integration accounts never trigger one. An answer posts back through the same integration's bot account.
7. **Integrations managed without a restart**, once accounts can live outside the config file (the same gate as just-in-time SSO accounts).
8. **A directory of known recipes** in the docs (how to point GitHub Actions, Uptime Kuma, or cron at a hook). A real marketplace only if someone needs one and the project can review what it lists.

## 8. Honest limits

Integrations put outside messages into Toight. They do not change what Toight is:

- **No SSO.** A bot account is a config entry like any other, and integrations do not add an identity provider. SSO is designed separately under issue #2.
- **No calls, voice, video, or screen sharing.** An integration can post a link to a call in another tool; the call happens there.
- **No retention or deletion.** Integration messages stay in the event log, dsc-ircd's history, the sidecar, and backups like every other message. A noisy integration grows the event log faster, and nothing prunes it.
- **No end-to-end encryption.** The server operator can read what integrations post, and so can whoever holds the token, in the sense that they choose the text.
- **Not a security boundary for the tool's data.** Whatever a tool posts is visible to every current member of the destination channel, including members added later, who can search it.
- **Removing an integration is an operator task.** A channel operator can stop it in one channel by kicking the bot. Everything else needs a config edit and a sidecar restart, and a new bot account needs a dsc-ircd restart too.
- **Replies do not reach the tool** in slice 1, and the tool cannot read anything in Toight.
- **Tools that cannot set an `Authorization` header** cannot use slice 1 without a small relay of their own.
- **One connection per account still holds.** A bot account used by two things at once keeps disconnecting itself.

## Open questions

1. Should the first slice answer `202` and only log IRC-level failures, as proposed, or wait for delivery and answer `200` or an error? Waiting gives senders a truthful status but makes them retry on a slow delivery, which can post twice.
2. Should the config hold only `token_sha256`, as proposed, or a `token_file` the sidecar hashes at startup, like `session_secret_file`? A file is easier, but the token then stays on the server.
3. How should a kicked bot be let back into a channel? The proposal needs a config round-trip and two sidecar restarts. Alternatives: rejoin when a channel operator invites the bot (`INVITE` is not in the event log today, so that would need a dsc-ircd change and is out of scope), or a small route for `group_admins`.
4. Is the duplicate-text refusal useful, or will it refuse legitimate repeats such as two identical "build passed" messages within ten seconds?
5. Should DM destinations be in slice 1 at all, or should slice 1 post to channels only?

## Code and docs read for this note

- Sidecar: `sidecar/docs/API.md` (Authentication, IRC session tickets, Message object, Files, Scheduled send), `docs/dev/sidecar.md` (Background workers, Authorization, HTTP layer conventions), `docs/dev/auth.md`, `docs/dev/limitations.md`, `docs/dev/adding-a-feature.md`, the module list under `sidecar/src/` (`scheduled.rs`, `auth.rs`, `api.rs`, `files.rs`, `previews.rs`).
- Gateway: `web/gateway/gateway.py` (`proxy_api`, `/irc` origin check).
- Web client: `web/public/js/core/client.js` (NOTICE, JOIN, and QUIT handling), `web/public/js/core/state.js` (`join`, `quit`, and `kick` reducers).
- dsc-ircd `org-chat`: `docs/SIDECARS.md`, `docs/EVENT-LOG.md` (record fields, membership records, org mode), `docs/protocol.md` (one connection per account, session tickets), `docs/configuration.md` (`flood_lines_per_window`, `flood_window_secs`).
- Shape: the uncommitted SSO design note in the main checkout.
