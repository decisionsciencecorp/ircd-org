# Gateway internals

`web/gateway/gateway.py` is an optional single-file server, Python 3 standard library only. It exists so that one host can serve the web client and reach dsc-ircd and the sidecar on one origin. Deployment steps are in [web/docs/DEPLOY.md](../../web/docs/DEPLOY.md); flags are in [configuration.md](configuration.md#gateway-flags).

## What it does

| Path | Handling |
|------|----------|
| `/irc` (`GET` with WebSocket upgrade) | Opens a TCP (or TLS) connection to `--irc-upstream`, forwards the upgrade with the browser's `Origin`, `Sec-WebSocket-Key`, `Sec-WebSocket-Version`, and `Sec-WebSocket-Protocol` unchanged, checks the upstream's `Sec-WebSocket-Accept`, then relays raw bytes both ways. |
| `/api` and `/api/...` | Proxies to `--api-upstream` with the `/api` prefix removed: `/api/v1/dms?x` goes to `<base>/v1/dms?x`. |
| `/config.json` | Answers the merged client config as JSON with `Cache-Control: no-store`. |
| Anything else (`GET`, `HEAD`) | A static file from `--public`, with `Cache-Control: no-cache`. A directory serves its `index.html`. |

Other methods outside `/irc` and `/api` answer `405`.

## Request handling

- `ThreadingHTTPServer`: one thread per connection. With `--tls-cert`, the TLS handshake runs in the worker thread with a 15 s timeout, so a slow client cannot stall `accept()`.
- **Static files.** The path is URL-decoded. NUL, backslash, `..` segments, and dotfiles are refused; the resolved real path must stay under `--public` (no symlink escape). Unknown extensions are served as `application/octet-stream`.
- **API proxy.** Hop-by-hop headers, `Host`, `Content-Length`, and `Expect` are not forwarded; `Host` is set to the upstream's. `X-Forwarded-For` gets the client address appended, and `X-Forwarded-Proto` is set. Chunked request bodies answer `411`. Bodies over `--max-body` answer `413`. An unreachable upstream answers `502 {"error": "api upstream unavailable"}`. Without `--api-upstream`, `/api` answers `404 {"error": "api not configured"}`.
- **Timeouts.** Connecting upstream: 10 s. Proxied API reads: 30 s, and 40 s for `/v1/changes` (the sidecar long poll waits up to 25 s). WebSocket relay sockets: 120 s per operation, with idle periods allowed (IRC `PING` keeps real sessions alive).
- **WebSocket subprotocol.** If dsc-ircd accepts the upgrade without echoing `Sec-WebSocket-Protocol`, the gateway answers the browser with the `irc` protocol it offered, because browsers fail the handshake otherwise. An upstream that picks a protocol the browser did not offer is refused (`502`).
- **Origin allowlist.** With `--allowed-origin` set, `/irc` refuses other `Origin` values with `403`. dsc-ircd's own `allowed_origins` check applies either way.
- **Logging.** One line per request to stderr, without query strings. `--quiet` turns this off.

## Security headers

Every response, including errors, carries:

| Header | Value |
|--------|-------|
| `Content-Security-Policy` | `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' wss://<host>; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `no-referrer` |
| `X-Frame-Options` | `DENY` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Cross-Origin-Resource-Policy` | `same-origin` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), payment=()`; with `--calls`, `camera=(), microphone=(self), geolocation=(), payment=()` |

`<host>` is the request's `Host` header (when it contains only host characters). When the gateway is not terminating TLS and the request did not arrive with `X-Forwarded-Proto: https`, `connect-src` also allows `ws://<host>` for lab use.

### `--calls`

Calls (1:1 audio, [calls.md](calls.md)) need the microphone. Without `--calls` the page cannot use it at all, whatever the browser's own prompt would say. `--calls` changes only the `microphone` entry to `(self)`, so the page's own origin may ask; frames and other origins still cannot. The camera stays off (`camera=()`): there is no video yet. Turn it on together with `[calls]` in the sidecar. Without `[calls]` the flag does nothing visible: the Call button stays hidden because `GET /v1/calls/config` answers `404`.

In the split layout the static host serves the page, so it must send `Permissions-Policy: microphone=(self)` itself; the gateway's flag only affects pages the gateway serves.

The call signaling long poll (`GET /api/v1/calls/{id}/signal`, up to 25 s) gets the same read timeout as the change feed (`LONG_POLL_TIMEOUT`, 40 s).

Because `connect-src` allows only the page's own host, the gateway's CSP fits the monolith layout, where `/irc` and `/api` are same-origin. For a split layout, serve the pages from a static host with its own CSP that allows the IRC and sidecar origins (see [operations.md](operations.md#content-security-policy-on-a-static-host)).

## Safety checks at startup

| Check | Override |
|-------|----------|
| Plain HTTP on a non-loopback address is refused | `--insecure-public-http` |
| A `ws://` IRC upstream is refused | `--allow-plain-upstream` |
| `wss://` and `https://` upstreams are verified against system CAs, or `--irc-ca` / `--api-ca` | none |
| `--public` must be a directory | none |

Startup errors print `gateway: <reason>` to stderr and exit with status 2. On success it prints `gateway listening on <url>` to stdout and stops cleanly on `SIGINT` or `SIGTERM`.

## Tests

`web/tests/test_gateway.py` (`unittest`) starts the gateway on ephemeral ports with fake upstreams. See [web/docs/TESTING.md](../../web/docs/TESTING.md#3-gateway-tests-unittest).
