# Deploying with the gateway

This page is the monolith layout with the included gateway: the pages, dsc-ircd, and the sidecar share one public origin. Serving the static client from a different host is the split layout in [docs/INSTALL.md](../../docs/INSTALL.md#4-split-web).

The recommended shape for a same-host deployment:

```
Internet ──443──▶ nginx (TLS, public certificate)
                    │  proxy_pass http://127.0.0.1:8080   (plain HTTP on loopback)
                    ▼
                  gateway.py ──wss://127.0.0.1:7668──▶ dsc-ircd WSS listener
                    │
                    └──http://127.0.0.1:7680──▶ toight-sidecar (/api/*)
```

- The gateway listens only on loopback with plain HTTP. It refuses a non-loopback plain HTTP bind unless you pass `--insecure-public-http`.
- The gateway talks to dsc-ircd over TLS and verifies the certificate against the system CAs or a pinned CA file. A plain `ws://` upstream needs `--allow-plain-upstream`.
- The browser's `Origin` header and the `irc` subprotocol are forwarded unchanged, so dsc-ircd's own origin policy still applies.

## Contents

- [1. dsc-ircd](#1-dsc-ircd)
- [2. Gateway](#2-gateway)
- [3. nginx](#3-nginx)
- [4. Checks after deploying](#4-checks-after-deploying)
- [Security notes](#security-notes)

## 1. dsc-ircd

Add a WSS listener and lock down authentication. Together with the event log and org mode from [INSTALL.md](../../docs/INSTALL.md#1-dsc-ircd-either-layout), the relevant parts are:

```toml
[[listen]]
bind = "127.0.0.1:7668"
websocket = true
tls = true
cert = "/etc/dsc-ircd/certs/cert.pem"
key = "/etc/dsc-ircd/certs/key.pem"

[security]
require_tls_for_auth = true        # or production = true

[websocket]
allowed_origins = ["https://chat.example.com"]   # the exact public page origin
require_irc_subprotocol = true
```

The certificate can come from `ircd gen-cert --out /etc/dsc-ircd/certs --cn localhost`. The gateway pins it with `--irc-ca`, so it does not have to be publicly trusted. Give the gateway a readable copy of the certificate (never the key).

Every browser connection reaches dsc-ircd from the gateway's address. Raise `[limits] max_clients_per_ip` to the number of concurrent sessions you expect (the default is 32).

## 2. Gateway

```bash
python3 /srv/toight/gateway/gateway.py \
  --listen 127.0.0.1:8080 \
  --public /srv/toight/public \
  --irc-upstream wss://127.0.0.1:7668/ \
  --irc-ca /etc/toight/ircd-cert.pem --irc-tls-name localhost \
  --api-upstream http://127.0.0.1:7680 \
  --workspace "Example" --default-channel '#general'
```

| Flag | Meaning |
|------|---------|
| `--listen HOST:PORT` | Bind address (default `127.0.0.1:8080`). Port `0` picks a free port, printed on stdout. |
| `--public DIR` | Static files (default: `public/` beside the `gateway/` directory). |
| `--tls-cert FILE`, `--tls-key FILE` | Terminate TLS in the gateway itself (no nginx). |
| `--insecure-public-http` | Allow plain HTTP on a non-loopback address. Not recommended. |
| `--irc-upstream URL` | dsc-ircd WebSocket URL. Required. `wss://` unless `--allow-plain-upstream`. |
| `--irc-ca FILE` | PEM used to verify dsc-ircd's certificate (a self-signed lab certificate works). |
| `--irc-tls-name NAME` | Name to verify when connecting by IP (`ircd gen-cert` certificates cover the CN, `localhost`, and `127.0.0.1`). |
| `--allow-plain-upstream` | Permit `ws://` to dsc-ircd. Lab only. |
| `--api-upstream URL` | Sidecar base. `/api/x?y` is proxied to `<base>/x?y`. Without it, `/api` answers `404` and the client turns sidecar features off. |
| `--api-ca FILE` | CA for an `https://` sidecar. |
| `--max-body BYTES` | API request body limit (default 25 MiB, 26214400). Keep it at least the sidecar's `max_upload_bytes`. |
| `--client-config FILE` | JSON object merged into `/config.json`. |
| `--workspace`, `--default-channel` | Shortcuts for `/config.json` fields. `--default-channel` is repeatable. |
| `--allow-insecure-client` | Sets `allowInsecure: true` (the client may send credentials over `ws:`). Lab only. |
| `--allowed-origin ORIGIN` | Optional extra `Origin` allowlist for `/irc` at the gateway (repeatable). |
| `--calls` | Let the page use the microphone for 1:1 audio calls (`Permissions-Policy: microphone=(self)`). Use with the sidecar's `[calls]`. Off by default. |
| `--quiet` | No request logs. Logs never include query strings. |

Every response carries:

```
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:;
  font-src 'self'; connect-src 'self' wss://<host>; object-src 'none'; base-uri 'none';
  form-action 'self'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
X-Frame-Options: DENY
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
```

With `--calls`, the last header is `camera=(), microphone=(self), geolocation=(), payment=()`. A static host in the split layout must send that itself for calls to work.

`<host>` is the request's `Host` header. Without TLS in the gateway and without `X-Forwarded-Proto: https` from the proxy, `connect-src` also allows `ws://<host>` for lab use; the nginx example below sets that header.

The gateway keeps the WebSocket raw: it forwards the upgrade, checks `Sec-WebSocket-Accept`, and then relays bytes. If dsc-ircd accepts the upgrade without echoing `Sec-WebSocket-Protocol`, the gateway answers the browser with the `irc` protocol it offered, because browsers fail the handshake otherwise.

Proxied API requests time out after 30 s, except the sidecar's change feed long poll (`/v1/changes`), which gets 40 s.

A systemd unit for the gateway is in [docs/dev/operations.md](../../docs/dev/operations.md#gateway). Internals: [docs/dev/gateway.md](../../docs/dev/gateway.md).

## 3. nginx

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl http2;
    server_name chat.example.com;

    ssl_certificate     /etc/letsencrypt/live/chat.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/chat.example.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    add_header Strict-Transport-Security "max-age=31536000" always;

    # Must be at least the gateway --max-body (25 MiB default).
    client_max_body_size 25m;

    location /irc {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 1h;       # IRC sessions are long-lived
        proxy_send_timeout 1h;
        proxy_buffering off;
    }

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        # nginx's default proxy_read_timeout (60 s) is enough for the
        # sidecar's 25 s change feed long poll.
    }
}

server {
    listen 80;
    server_name chat.example.com;
    return 301 https://$host$request_uri;
}
```

nginx passes `Origin` and `Sec-WebSocket-Protocol` through unchanged by default. Do not strip or rewrite them. Keep the security headers from the gateway: do not add a looser CSP in nginx.

Leave the sidecar's `cors_origin` unset in this layout; the browser reaches the sidecar only through `/api` on the page origin.

## 4. Checks after deploying

```bash
curl -sI https://chat.example.com/ | grep -i -E 'content-security|nosniff|referrer|x-frame'
curl -s https://chat.example.com/config.json
curl -s --path-as-is -o /dev/null -w '%{http_code}\n' 'https://chat.example.com/../../etc/passwd'   # 400 or 404
```

Then run the browser flow against the deployment (see [TESTING.md](TESTING.md#against-a-deployed-preview)). Use test accounts, and keep the credentials out of files in the repository:

```bash
CHAT_E2E_USER_A=... CHAT_E2E_PASS_A=... CHAT_E2E_USER_B=... CHAT_E2E_PASS_B=... \
  python3 tools/e2e/shell_e2e.py --url https://chat.example.com --shots shots
```

## Security notes

- The client never stores the password. Without session tickets it is kept in memory only, and a reload means signing in again. With session tickets only a revocable bearer token is stored ([docs/dev/auth.md](../../docs/dev/auth.md#what-the-browser-stores) lists everything the client keeps in Web Storage).
- `allowInsecure` must stay `false` anywhere real. Even then, dsc-ircd with `require_tls_for_auth` refuses SASL that did not arrive over TLS or WSS.
- Message text is rendered with `textContent`. Links are limited to `http(s)` and opened with `rel="noopener noreferrer"`.
- More: [docs/dev/security.md](../../docs/dev/security.md).
