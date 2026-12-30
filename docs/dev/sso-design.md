# Design: single sign-on with a team identity provider

Status: **design only, not implemented.** Tracks [issue #2](https://github.com/decisionsciencecorp/ircd-org/issues/2). Nothing here changes behavior until a later card implements it.

Prerequisite: the hashed-password slice (Argon2id `[[accounts]] password` values in dsc-ircd and the sidecar). That slice is written but not yet merged. This design builds on it and does not weaken it. Section 7 explains why the first SSO slice needs hashed passwords but does not yet need accounts stored outside the config file.

## In plain English

Today every Toight account is an `[[accounts]]` entry in the dsc-ircd config, written by an administrator, with a password the administrator hands out. The sidecar checks that password at `POST /v1/session`. In ticket mode it then mints a short-lived `dsc-t1` ticket that the browser uses as its IRC SASL password.

This note proposes:

- **One protocol first: OpenID Connect (OIDC), authorization code flow with PKCE, one provider per install.** Google Workspace, Microsoft Entra ID, Okta, Keycloak, Authentik, Authelia, Zitadel, Kanidm, and GitLab all speak it. That covers what a small team is likely to run already.
- **The sidecar is the OIDC client.** It already owns browser sign-in, bearer sessions, and ticket minting. A successful OIDC login ends in an ordinary Toight bearer session plus an IRC ticket, exactly like a password login in ticket mode. From there, chat works as it does today.
- **dsc-ircd does not change in the first slice.** It still decides who may be on the server (`[[accounts]]`), still requires the nick to equal the account name, and still checks tickets. It never talks to the identity provider.
- **Accounts are still created by an administrator in the first slice.** SSO replaces the password a person types, not the step where an administrator adds them. Creating accounts automatically on first login waits for an account store that both services can read without a restart.

## How sign-in works today

| Step | Where | Code |
|------|-------|------|
| Administrator adds `[[accounts]] name`, `password` and restarts dsc-ircd and the sidecar | dsc-ircd config, also read by the sidecar through `accounts_file` | `sidecar/src/auth.rs` `Accounts::from_toml`; dsc-ircd `config.rs` `validate_org_accounts` |
| In org mode the account name must be a valid nick (ASCII letters, digits, `_`, `-`, at most `max_nick_length`, default 30) and unique ignoring ASCII case | dsc-ircd | `validate_org_accounts` |
| Browser posts `{account, password, remember}` | `POST /v1/session` | `web/public/js/core/api.js`; `sidecar/src/api.rs` `login` |
| Sidecar verifies the password (constant time; Argon2id after the hashing slice), issues a 256-bit bearer token, and stores only its SHA-256 | sidecar | `Sessions::login`, `token_hash` |
| In ticket mode, the response also carries `irc_ticket` (`dsc-t1.<account>.<exp>.<hmac>`) | sidecar | `TicketKey::mint`, `api.rs` `mint_ticket` |
| Browser drops the password, stores `{v, token, account}` under `toight.session`, and does SASL PLAIN with the ticket | web client | `api.js` |
| dsc-ircd checks the HMAC and expiry, then requires the ticket's account to be a configured `[[accounts]]` name | dsc-ircd | `org.rs` `ticket_login` |
| On reload or reconnect, the page trades the stored token for a fresh ticket | `POST /v1/session/irc-ticket` | `api.js` resume path; `api.rs` `irc_ticket` |
| The nick must equal the account name | dsc-ircd | `org::nick_refusal` |

Two facts shape this design:

1. **The page can already resume from a bearer token alone.** If SSO hands the page a bearer token, everything after that already exists: storage, reload, ticket refresh, and sign-out.
2. **dsc-ircd accepts a ticket only for an account in `[[accounts]]`.** An SSO user therefore needs an `[[accounts]]` entry until dsc-ircd can read accounts from somewhere else.

## 1. What a person experiences

### Signing in with SSO

1. The person opens `https://chat.example.com/`. The sign-in screen shows a **Sign in with *Example Corp*** button above the existing account and password form. The label is set by the operator.
2. They click it. The browser goes to the identity provider. If they are already signed in there, they usually come straight back without seeing a prompt. Otherwise they sign in at the provider, including whatever MFA the provider enforces.
3. The browser returns to Toight and lands in the workspace, in the same state a password login produces. Default channels are joined, history and search load, and push can be turned on.
4. **Stay signed in** works as it does today. The checkbox sits next to the SSO button and is carried through the round trip.
5. Reloading the page keeps them signed in, as in ticket mode today.
6. **Sign out** ends the Toight session as it does today. It does **not** sign them out of the identity provider (see section 6).

Their nick, mentions, DMs, and history are tied to the Toight account name the administrator chose, not to their email address or the provider's display name.

### What stays an administrator-created local account

- **Every account, in the first slice.** An administrator still adds each person to `[[accounts]]` and links them to their provider identity. SSO only changes how that person proves who they are.
- **At least one break-glass account** with a hashed password that does not depend on the provider. Keep it for outages and for fixing a broken SSO configuration. Usually this is the person who owns the shared channels.
- **Bots and service accounts**, and anyone outside the provider, such as contractors.
- **People who use an ordinary IRC client.** IRC clients can only do SASL PLAIN with a password. An SSO-only account has no usable password (section 4), so it cannot sign in from an IRC client. Per-person app passwords are listed under later work.

An account is either **local**, signing in with its password, or **SSO-linked**, signing in only through the provider. In the first slice the two are not mixed on one account.

## 2. What the operator configures

### The first provider: generic OIDC, verified against Google Workspace first

The first slice is one generic OIDC client with discovery (`<issuer>/.well-known/openid-configuration`). The first provider tested end to end should be **Google Workspace**, because it is the identity provider a small team is most likely to have already. A self-hosted Keycloak or Authentik instance should come second in the test matrix, because those are what teams who self-host Toight tend to run. Nothing in the code should be specific to Google beyond an optional hosted-domain check.

Why the other protocols wait:

| Protocol | Why it waits |
|----------|-------------|
| **SAML 2.0** | XML signature verification is complex and has a long history of signature-wrapping bugs, and it would add a large dependency to the sidecar. Nearly every SAML provider a small team uses also offers OIDC. Teams that need SAML can put Keycloak or Authentik in front of it and give Toight OIDC. |
| **LDAP or Active Directory bind** | Toight would collect the directory password itself, so there is no browser SSO, no provider MFA, and directory bind credentials have to be stored on the chat host. Keycloak and Authentik can front LDAP as OIDC. |
| **Trusted header from a forward-auth proxy** (oauth2-proxy, Authelia, Pomerium) | Simple, but only safe if nothing can reach the sidecar without the proxy stripping and resetting the header. The gateway forwards request headers to `/api` today, and the split layout adds a second path in. One mistake would let anyone sign in as anyone. It may be revisited later with an explicit shared secret between proxy and sidecar. |
| **Plain OAuth 2.0 providers without OIDC** (GitHub OAuth apps) | No ID token and no standard claims, so each provider needs its own code. GitHub users can usually be reached through a provider that federates GitHub. |
| **Several providers at once** | Not needed by a small team, and it complicates linking and the sign-in screen. The link table is keyed by issuer, so adding this later does not break anything. |

### Provider side

Register one **web application** client (confidential, authorization code, PKCE S256):

- Redirect URI: `https://chat.example.com/api/v1/sso/callback` (monolith). In the split layout, use the API host, for example `https://irc.example.com/api/v1/sso/callback`.
- Scopes: `openid email profile`.
- No implicit flow and no hybrid flow.

### Sidecar config

A sketch, not final key names. Plain keys stay above tables, as the sidecar config requires.

```toml
# Required already for SSO: the page has no password to give IRC,
# so SSO only works in ticket mode.
session_secret_file = "/etc/dsc-ircd/session.key"
persist_sessions = true

[sso]
enabled = true
label = "Example Corp"                       # button text
issuer = "https://accounts.google.com"       # exact `iss`; discovery is fetched from here
client_id = "CLIENT_ID_FROM_PROVIDER"
client_secret_file = "/etc/toight/oidc-client-secret"   # 0600, owned by the service user
redirect_uri = "https://chat.example.com/api/v1/sso/callback"
page_url = "https://chat.example.com/"       # where the browser returns after the callback
max_session_secs = 604800                    # absolute cap for SSO sessions (section 6)
# hosted_domain = "example.com"              # optional, Google only: require this `hd` claim

[[sso.links]]
account = "alice"
email = "alice@example.com"                  # matched once, then the identity is pinned (section 3)

[[sso.links]]
account = "bob"
subject = "PROVIDER_SUBJECT_ID"              # or link by the provider's stable `sub` directly
```

Startup rules, all of which stop the sidecar with an error naming the key, never a value:

- `[sso] enabled = true` without `session_secret_file` is an error.
- `client_secret_file` must be a regular `0600` file, checked the same way `session_secret_file` is. The secret never appears in a TOML file, a command line, or a log.
- `issuer`, `redirect_uri`, and `page_url` must be `https://` URLs. There is no insecure override.
- Every `[[sso.links]] account` must exist in `accounts_file`. Each account may be linked once, each email once, and each subject once. Emails compare ASCII case-insensitively.
- A link must give `email` or `subject`, not both.
- **The provider is not contacted at startup.** Discovery and JWKS are fetched on the first SSO sign-in and cached, so a provider outage cannot stop the sidecar, and with it chat, from starting.

### dsc-ircd config

No new keys. Each SSO-linked person still needs an `[[accounts]]` entry, because `ticket_login` requires one. Its password must be a **locked hash**: an Argon2id hash of a random value that is thrown away. The hashing slice already provides the tool. The random value goes in on standard input and never reaches the terminal:

```bash
head -c 32 /dev/urandom | base64 | ircd hash-password
```

Nobody knows the input, so the entry cannot be used for SASL PLAIN or `POST /v1/session`. The account can only sign in through a ticket, and the only way for a linked account to get a ticket is SSO. A later daemon change can replace this workaround with an explicit "no password" form (section 7).

### Gateway, proxy, and web client config

- **Gateway:** no change. It proxies `/api/*` to the sidecar and already passes response headers through, including `Location` on a redirect. Its CSP restricts what the page loads, not where the page navigates, so a top-level navigation to the provider is allowed.
- **Reverse proxy:** no change beyond what `/api` already needs.
- **Split layout:** the callback lands on the API host. The sidecar then redirects to `page_url` on the page host. `cors_origin` must equal the origin of `page_url`, and startup should check that.
- **Client config:** none. The page learns whether SSO is on, and the button label, from an unauthenticated `GET /v1/sso`, so the operator sets it in one place.

## 3. From provider identity to Toight account to dsc-ircd nick

### Rules

1. **The Toight account name is the identity inside Toight.** It is what dsc-ircd uses as the nick, what the event log records as the author, and what every sidecar table is keyed by. SSO never changes it.
2. **The nick equals the account name**, as org mode already requires. Nothing from the provider becomes a nick. The provider's email, `preferred_username`, and display name are never used as an account name in the first slice, so there is nothing to sanitize and nothing that can collide.
3. **A provider identity is the pair (`iss`, `sub`).** `sub` is the only claim OIDC guarantees to be stable and unique per issuer. Email addresses get renamed and reused, and in some providers (Microsoft Entra in particular) the `email` claim is not verified and can be edited by the user.
4. **One identity maps to at most one account, and one account to at most one identity.**

### Linking

The sidecar keeps a small table in its database:

```text
sso_identities(issuer, subject, account, linked_at, last_login_at)
  PRIMARY KEY (issuer, subject), UNIQUE (account COLLATE NOCASE)
```

On a successful callback:

1. If (`iss`, `sub`) is in `sso_identities`, sign in as that account. This is the normal path.
2. Otherwise, if a `[[sso.links]]` entry has `subject` equal to `sub`, pin it and sign in.
3. Otherwise, if a `[[sso.links]]` entry has `email` equal to the ID token's `email`, **and** `email_verified` is `true`, **and** that account is not already pinned to a different identity, pin it and sign in. Linking by email happens only once, at first login. After that, the email no longer matters.
4. Otherwise refuse (section 6, "not set up").

Pinning prevents a takeover through a recycled address. If `alice@example.com` later belongs to someone else at the provider, that person gets a different `sub`, the account is already pinned to the old `sub`, and step 3 refuses.

The account must still exist in `accounts_file`. A pinned row whose account has been removed signs no one in. To relink an account, for example after the person's provider account is recreated, the operator deletes its row while the sidecar is stopped, the same way sessions are revoked today.

Optional, not in the first slice: on first login, set the Toight profile display name from the `name` claim if the profile has none.

## 4. Passwords, session tickets, and hashed accounts

| Thing | With SSO |
|-------|---------|
| Local account passwords | Unchanged. Argon2id hashes from the hashing slice, or legacy plaintext where an operator has not migrated yet. SSO adds no new plaintext anywhere. |
| SSO-linked account passwords | A locked Argon2id hash (section 2). As defense in depth, `POST /v1/session` also refuses password login for a linked account. It answers the same `401 invalid credentials` and counts against the same rate limits, so it does not reveal which accounts use SSO. |
| `hash-password`, constant-time comparison, and the "an invalid `$argon2id$` value stops startup" rule | Unchanged. SSO code never reads or compares `[[accounts]] password`. |
| OIDC client secret | A `0600` file, like `session.key`. Never in TOML, a command line, a log, or the browser. |
| Provider tokens (ID token, access token, refresh token) | Used only during the callback and never stored. The sidecar asks for no refresh token in the first slice. Only `iss`, `sub`, and the account name are kept. |
| Bearer token | Unchanged: 256 random bits, stored as SHA-256, sent only as `Authorization: Bearer`. SSO sessions get an absolute lifetime cap (section 6). |
| IRC session tickets | Unchanged format and checks. dsc-ircd owns `dsc-t1` ([protocol.md, "Session tickets"](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/protocol.md#session-tickets)). The sidecar mints them for an SSO session exactly as for a password session. SSO requires ticket mode. |
| Scheduled send | Unchanged. The worker mints its own short tickets for the author's account name, whichever way that account signs in. |

### Handing the session to the page without a token in a URL

`auth.md` promises that bearer tokens never appear in a URL. The callback is a browser redirect, so it cannot return JSON to the page. The flow therefore uses a one-time handoff code bound to the tab that started the sign-in:

1. **Page:** generates a random 32-byte `binding`, keeps it in `sessionStorage`, and calls `POST /v1/sso/start {remember, binding_hash: SHA-256(binding)}`.
2. **Sidecar:** creates a pending login with random `state`, random `nonce`, a PKCE verifier, `binding_hash`, and `remember`. Pending logins are kept in memory, limited in number, expire after 10 minutes, and are used once. The sidecar returns the provider's authorize URL.
3. **Page:** navigates to that URL.
4. **Provider:** redirects to `/api/v1/sso/callback?code=…&state=…`.
5. **Sidecar:** looks up `state`, then exchanges `code` with the PKCE verifier and the client secret at the token endpoint. It validates the ID token: signature by the provider's JWKS (RS256 or ES256 through `ring`, which the sidecar already uses; `none` and HMAC algorithms are refused), `iss`, `aud`, `azp` if present, `exp`, `iat` within a small clock skew, `nonce`, and `hd` if configured. It maps the identity to an account (section 3), then creates a **handoff** record: a 32-byte random code, single use, valid for 60 seconds, holding the account, `remember`, and `binding_hash`. Finally it answers `303` to `page_url#sso=<handoff>`.
6. **Page:** reads the fragment, removes it at once with `history.replaceState`, and calls `POST /v1/sso/redeem {handoff, binding}`.
7. **Sidecar:** checks that SHA-256(`binding`) equals the stored `binding_hash`, deletes the handoff, and answers exactly as `POST /v1/session` does: `token`, `account`, `expires_in`, `irc_ticket`, `irc_ticket_expires_in`.
8. **Page:** continues on the existing ticket-mode path.

Why the handoff works this way:

- The fragment is never sent to a server, and `Referrer-Policy: no-referrer` is already set. The handoff is single use, expires in a minute, and is useless without `binding`, which never left the tab.
- The binding stops login CSRF: an attacker cannot finish their own sign-in in someone else's browser, because the victim's tab does not hold the attacker's `binding`.
- No cookies are introduced. The sidecar remains cookie-free, as `auth.md` describes.

## 5. Who owns what

| Concern | Owner | Notes |
|---------|-------|-------|
| Who may be on the server at all (`[[accounts]]`) | dsc-ircd | Unchanged. The sidecar can never authorize an account that dsc-ircd does not list. |
| Nick = account, several connections per account, SASL, ticket verification | dsc-ircd | Unchanged. |
| The OIDC client: discovery, JWKS cache, PKCE, state, nonce, code exchange, ID token validation | sidecar | New. It needs outbound HTTPS to the provider, through the `reqwest` and rustls stack push delivery already uses. |
| The identity-to-account link table | sidecar | New table `sso_identities`. |
| Bearer sessions and the SSO lifetime cap | sidecar | New columns on `sessions` for the sign-in method and the absolute expiry. |
| Minting IRC tickets | sidecar | Unchanged. |
| Sign-in button, binding, redeem, fragment cleanup | web client | Small change in `core/api.js` and the login screen. No dependencies and no build step. |
| `/api` proxying | gateway or reverse proxy | Unchanged. |

**No plugin API.** dsc-ircd gains no hook, no callback, and no knowledge of OIDC. The only coupling between the two services stays what it is today: the accounts list, and the ticket format with its shared secret. Putting OIDC in the gateway was considered and rejected. The gateway is optional (the split layout and other proxies skip it), it holds no state, and the sidecar already owns sessions.

## 6. Failure cases

| Case | What happens | What the person sees |
|------|-------------|----------------------|
| **Provider down or unreachable** | New SSO sign-ins fail at discovery, at the token exchange, or at the provider's own page. Existing sessions keep working: after the callback, the sidecar never contacts the provider again, so tokens keep sliding, tickets keep minting, and IRC stays up until the absolute cap. Local accounts are unaffected. The sidecar starts even if the provider is down. | "Example Corp sign-in is unavailable right now. Try again later." The password form stays usable for local accounts. |
| **Bad callback** (state unknown or expired, provider error, invalid ID token, nonce mismatch, wrong `hd`) | Refused. The sidecar logs the reason category, never the code or the token. Callbacks and redeems are rate limited like failed logins. | Back at the sign-in screen: "Sign-in did not complete. Try again." |
| **User disabled at the provider** | They cannot start a new SSO sign-in. **An existing Toight session continues** until its absolute cap (`max_session_secs`, proposed default 7 days, open question 1), because the first slice keeps no refresh token and receives no provider logout. Their IRC connection stays up until it drops, and scheduled messages they queued still post. For an immediate cut-off, the operator does what `auth.md` already documents: remove the `[[accounts]]` entry and its link, delete the account's `sessions` rows while the sidecar is stopped, and restart dsc-ircd and the sidecar. | Nothing until the cap, then the sign-in screen, then the provider refuses them. |
| **Session cap reached** | The bearer token stops working. The page returns to the sign-in screen, which offers SSO. If their provider session is still alive, signing in again is one click. | A brief return to the sign-in screen. |
| **Identity not set up** (no pin, no matching link) | Refused. No account is created. The sidecar logs the issuer and `sub` at `info` level, not the email, so the operator can add a `subject` link. | "Your Example Corp account is not set up for this workspace. Ask an administrator." |
| **Account name collision** | It cannot happen at sign-in in the first slice, because account names come from the administrator, not the provider. Conflicts in the config (two links to one account, one email or subject linked twice, a link to an account that does not exist) stop the sidecar at startup. An email that matches a link whose account is already pinned to another `sub` is refused (section 3). | Same "not set up" message. |
| **Email unverified, missing, or changed** | Unverified or missing email never links. Once pinned, a changed email is ignored, because linking is by `sub`. | "Not set up" on the first login only. |
| **First login** | The link is pinned, a session is issued, and the page proceeds as a normal sign-in: default channels, an empty unread state, and the push prompt. Whoever creates a channel still becomes its operator, so the channel owner should sign in first, as today. | The workspace. |
| **Two devices** | The second connection replaces the first, as today. SSO does not change this. | Same as today. |
| **Logout** | Toight sign-out revokes the bearer token, clears `toight.session`, removes the push subscription, and closes IRC, as today. **The provider session is left alone,** so clicking SSO again may sign straight back in. Signing out of the provider is up to the person or their administrator. RP-initiated logout (`end_session_endpoint`) is later work. | Sign-in screen. |
| **Sidecar restart** | With `persist_sessions = true`, SSO sessions survive, absolute cap included. Pending logins and handoffs are in memory, so a sign-in in progress fails and is retried. | At most one retry. |
| **dsc-ircd restart** | Everyone is disconnected, as today, and the page reconnects with a fresh ticket. | Same as today. |
| **Android app** | The app opens any off-origin navigation in the external browser (`MainActivity.shouldOverrideUrlLoading`), so the sign-in would finish in the browser, not the app. Google also refuses OAuth inside embedded WebViews. The first slice does **not** show the SSO button inside the app. Android users of an SSO-linked account use the installed web app. | No SSO button in the Android app yet. |

## 7. Smallest first slice, and what comes later

### Gate

The hashed-password slice must be merged first, in both dsc-ircd and the sidecar. SSO-only accounts depend on the locked Argon2id hash, and SSO must not land while account passwords can only be plaintext.

The board card also lists "accounts can live outside the plaintext config" as a gate. The first slice below does **not** need that, because accounts are still created by an administrator. Just-in-time account creation does need it, and stays behind that gate. The board should confirm whether pre-provisioned SSO may go ahead before the account store exists.

### Slice 1: pre-provisioned OIDC sign-in in the browser (sidecar and web client only)

1. **Config:** `[sso]` and `[[sso.links]]` in `sidecar/src/config.rs`, with the startup checks from section 2. A shared private-file check for `client_secret_file`, reusing the one `session_secret_file` uses.
2. **OIDC client** (new `sidecar/src/sso.rs`): lazy discovery and JWKS fetch with caching and one refetch on an unknown `kid`; PKCE S256; pending-login and handoff tables in memory with limits and TTLs; ID token validation as in section 4. The only possible new dependency is a small JOSE or JWT parser, and the signature check itself can stay on `ring`.
3. **Store:** the `sso_identities` table. `sessions` gains `method` (`password` or `sso`) and `absolute_expires_at`. `Sessions::lookup` never renews past `absolute_expires_at`. The migration is one-way, like other database upgrades.
4. **Routes:** `GET /v1/sso` (`{enabled, label}`), `POST /v1/sso/start`, `GET /v1/sso/callback`, and `POST /v1/sso/redeem`. `POST /v1/session` refuses linked accounts. The callback and redeem are rate limited.
5. **Web client:** the button and the **Stay signed in** checkbox on the login screen, the binding in `sessionStorage`, fragment handling on load, and redeem into the existing ticket-mode path. The button is hidden in the Android app.
6. **Tests:** sidecar tests against a local mock issuer (discovery, JWKS, token endpoint) covering: success; bad signature; `alg` `none` and HS256; wrong `iss` or `aud`; expired token; nonce mismatch; replayed state; replayed handoff; wrong binding; unverified email; recycled email against a pinned account; unlinked identity; a link to a missing account; password login refused for a linked account; the absolute cap not slid past; and a provider that is down at startup. Web client unit tests for the fragment and binding handling. A manual check against Google Workspace.
7. **Docs:** `docs/dev/auth.md` (a new "SSO mode" section), `configuration.md`, `security.md`, `limitations.md`, `operations.md` (adding an SSO person, cutting someone off, relinking), `troubleshooting.md`, the user guide's sign-in page, and `AGENTS.md` in both repositories (the setup questions and the "cannot do" list).

**Not in slice 1:** any dsc-ircd change, just-in-time accounts, groups from provider claims, refresh tokens, provider logout, SAML, LDAP, trusted headers, several providers, Android SSO, app passwords for IRC clients, and admin screens.

### Later, roughly in order

1. **An explicit "SSO only" account in dsc-ircd:** an `[[accounts]]` entry with no `password`, which accepts tickets and refuses SASL PLAIN. This replaces the locked-hash workaround. It is a small daemon change, not a plugin.
2. **A faster cut-off:** store the refresh token encrypted at rest and check it with the provider periodically (for example hourly), or accept OIDC back-channel logout. Either one ends Toight sessions shortly after the person is disabled at the provider.
3. **RP-initiated logout:** an optional "also sign out of Example Corp" on sign-out.
4. **Just-in-time accounts** once accounts can live outside the config and both services pick up changes without a restart. The name comes from `preferred_username` or the email's local part, reduced to the nick alphabet and `max_nick_length`. On a collision, **refuse and ask an administrator** rather than inventing `alice-2`, because a nick that looks like someone else's is a trust problem in chat. Allowed people are limited by hosted domain or a group claim.
5. **Groups from a provider claim** to fill `[[groups]]`.
6. **Android SSO** through Custom Tabs and an app link back to the app.
7. **Per-person app passwords** (hashed) for IRC clients on SSO-linked accounts.
8. **SAML or more providers**, if someone actually needs them.

## 8. Honest limits

SSO changes how a person proves who they are. It does not change what Toight is:

- **Not multi-device.** One connection per account still holds. Signing in on a phone replaces the laptop's connection.
- **No retention or deletion.** Messages, the event log, and backups are kept exactly as before. See [retention-design.md](retention-design.md) and [delete-history-design.md](delete-history-design.md) where present.
- **No end-to-end encryption.** The server operator can still read everything. SSO makes it harder to steal an account's password. It does not hide messages from the server.
- **Removing someone is still an operator task in slice 1.** Disabling a person at the provider blocks new sign-ins only. Ending access now still needs a config edit, a session purge, and a restart.
- **Signing out of Toight does not sign out of the provider,** and the reverse is also true in slice 1.
- **The provider becomes a dependency for sign-in.** Existing sessions and local accounts keep working during an outage. New SSO sign-ins do not.
- **Strict-privacy and offline installs:** SSO needs outbound HTTPS from the sidecar to the provider, and the provider learns when each person signs in to Toight. An install with no internet access can only use a provider on its own network.
- **IRC clients are unaffected:** they still need a local password.

## Open questions

1. What should the default absolute cap for SSO sessions be? The proposal is 7 days. Should **Stay signed in** be able to extend it, or should it only choose between `sessionStorage` and `localStorage`?
2. Should linking by email be allowed at all for providers whose `email` claim cannot be trusted, such as Microsoft Entra? Or should those installs require `subject` links? The proposal is to allow email only when `email_verified` is `true`, and to document `subject` as the safer choice for Entra.
3. Should the board allow slice 1, which keeps administrator-created accounts, to go ahead before the account store exists? Or should SSO wait for both gates on the card?
4. Should the sign-in screen hide the password form when SSO is on, leaving only a small "Sign in with a local account" link for break-glass use?

## Code read for this note

- Sidecar: `sidecar/src/auth.rs` (`Accounts`, `verify`, `TicketKey`, `Sessions::login`, `lookup`, `revoke`), `sidecar/src/api.rs` (`login`, `irc_ticket`, `logout`, `mint_ticket`), `sidecar/src/config.rs` (session and ticket keys, `cors_origin`), `sidecar/Cargo.toml` (`ring`, `reqwest`, rustls).
- Web client: `web/public/js/core/api.js` (password and ticket modes, `toight.session`, resume), `web/public/js/ui/app.js` (login form), `web/gateway/gateway.py` (CSP, `/api` proxying and response headers).
- Android: `android/app/src/main/java/com/decisionsciencecorp/toight/MainActivity.kt` (`shouldOverrideUrlLoading`).
- Docs: `docs/dev/auth.md`, `docs/dev/limitations.md`.
- dsc-ircd `org-chat`: `crates/ircd/src/config.rs` (`validate_org_accounts`, `max_nick_length`), `crates/ircd/src/org.rs` (`ticket_login`), `crates/ircd/src/session/cap.rs` (SASL PLAIN), `crates/ircd/src/session/mod.rs` (`nick_refusal`).
- Hashed-password slice (uncommitted): dsc-ircd `crates/ircd/src/password.rs` and its `configuration.md` § Stored password forms; the sidecar `auth.rs` Argon2id changes and the `auth.md` diff in the companion worktree.
