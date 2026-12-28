# ircd-org

The companion to [dsc-ircd](https://github.com/decisionsciencecorp/ircd): one history sidecar, plus the Slack-like web client that talks to it.

dsc-ircd stays the IRC server. This repository holds everything that sits beside it for a private org chat:

| Path | What it is |
|------|------------|
| `sidecar/` | `ircd-history`. A separate process. It reads the daemon's event log and serves DM history, threads, reactions, unread, Activity, search, files, edits, pins, and saves over a JSON API. |
| `web/` | The browser client. Static HTML, CSS, and plain ES modules under `web/public/`. An optional Python gateway can serve those files and, on one host, proxy `/irc` and `/api`. |

The web pages are static files. Any HTTP server can serve `web/public/`. Chat itself needs two backends the page can reach: a WebSocket to dsc-ircd, and HTTP to the sidecar. Those backends can live on the same machine as the pages, or on another machine.

## Documentation

| Guide | Read it for |
|-------|-------------|
| [Requirements](docs/REQUIREMENTS.md) | What must already be true before you install anything from this repo |
| [Install](docs/INSTALL.md) | Monolith on one host, or web client on a separate host such as multihost |
| [Sidecar README](sidecar/README.md) | What the history sidecar stores and how to run it |
| [Sidecar API](sidecar/docs/API.md) | JSON routes |
| [Web client README](web/README.md) | What the browser client does |
| [Client gateway deploy](web/docs/DEPLOY.md) | The optional same-host gateway |

The daemon side — turning the event log on, listing browser origins, and the list of sidecars — is documented in the ircd repository: [Sidecars](https://github.com/decisionsciencecorp/ircd/blob/org-chat/docs/SIDECARS.md).

## Two install shapes

**Monolith.** One host runs dsc-ircd, `ircd-history`, and either the gateway or another HTTP server. The browser talks to one origin. `/irc` and `/api` are same-origin paths.

**Split web.** The pages are served from a different host, for example a multihost site whose document root is `web/public/`. `/config.json` on that site names the IRC WebSocket URL and the sidecar API URL. The daemon lists that page origin in `allowed_origins`. The sidecar sets `cors_origin` to that same origin, and a TLS terminator sits in front of the sidecar because the sidecar itself speaks plain HTTP on loopback.

Details and the exact config keys are in [docs/INSTALL.md](docs/INSTALL.md).

## License

See [LICENSE](LICENSE), [LICENSE-AGPL-3.0](LICENSE-AGPL-3.0), and [LICENSE-CC-BY-SA-4.0](LICENSE-CC-BY-SA-4.0).
