# Requirements

This repository does not include the IRC daemon. Install [dsc-ircd](https://github.com/decisionsciencecorp/ircd) from the `org-chat` branch first. The sidecar features in this repo need that branch: the event log, `echo-message`, and opt-in org mode.

## Daemon

On the machine that will run dsc-ircd:

| Need | Why |
|------|-----|
| dsc-ircd built from `org-chat` | Earlier `main` does not write the sidecar event log |
| `[event_log] enabled = true` | The sidecar's only input is that file |
| `[org] enabled = true` | SASL accounts, persistent channels, offline DMs, and edits that stay out of channel history |
| `[[accounts]]` entries | Every org-chat user signs in with a SASL account. The nick must equal the account name |
| A WSS listen | Browsers speak IRC over a secure WebSocket |
| `[websocket] allowed_origins` | Exact page origin. An empty list denies every browser |
| `[security] require_tls_for_auth = true` | SASL passwords must not travel on a plaintext socket |

The event log file is created `0600`. The sidecar must run as the same Unix user as the daemon, or as root. See ircd [EVENT-LOG.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/EVENT-LOG.md) and [SIDECARS.md](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/SIDECARS.md).

## Sidecar

| Need | Why |
|------|-----|
| A recent stable Rust toolchain | Builds `ircd-history` |
| Read access to the daemon's event log | Same user as dsc-ircd |
| A private directory for the SQLite database and uploads | The database holds direct messages |
| The same account list the daemon uses | `accounts_file` may point at the ircd config |

The sidecar binds loopback and speaks plain HTTP. Anything that leaves the host needs a TLS terminator in front of it.

## Web client

The browser loads static files from `web/public/`. There is no build step and no npm install.

| Need | Why |
|------|-----|
| An HTTP server that can serve those files | nginx, the included gateway, or any static host |
| HTTPS on the page | The client refuses to send the password over plain `ws:` unless `allowInsecure` is set, and the daemon can refuse SASL that did not arrive over TLS |
| A reachable `wss://` URL for the daemon | Named in `/config.json` as `ircUrl` |
| A reachable `https://` URL for the sidecar, when the Slack-like extras are on | Named in `/config.json` as `apiUrl`, with `apiEnabled` true |

`/config.json` is a small JSON file the page fetches at startup. On a static host you place that file in the document root yourself. The included gateway can generate it.

## What this repo does not require

- A PHP runtime. The client is static files.
- A custom nginx module. A split install needs the daemon and the sidecar to accept the page origin. It does not need the page host to proxy IRC.
- Node, except to run the client's own tests.
