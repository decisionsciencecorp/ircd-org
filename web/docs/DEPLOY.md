# Deploying

This page is the monolith gateway. The pages, the daemon, and the sidecar share one public origin. Serving the static client from a different host is the split layout in the parent [INSTALL](../../docs/INSTALL.md) guide.

The recommended shape for a same-host private deployment:

```
Internet ──443──▶ nginx (TLS, real certificate)
                    │  proxy_pass http://127.0.0.1:8080   (plain HTTP on loopback)
                    ▼
                  gateway.py ──wss://127.0.0.1:7668──▶ dsc-ircd WSS listener
                    │
                    └──http://127.0.0.1:8090──▶ optional sidecar (/api/*)
```

- The gateway listens only on loopback with plain HTTP. It refuses a
  non-loopback plain HTTP bind unless you pass `--insecure-public-http`.
- The gateway talks to ircd over TLS and verifies the certificate against a CA
  file. A plain `ws://` upstream needs `--allow-plain-upstream`.
- The browser's `Origin` header and the `irc` subprotocol are forwarded
  unchanged, so ircd's own origin policy still applies.

## 1. dsc-ircd

Add a WSS listener and lock down auth. Put the file at `/srv/ircd/config.toml`
with mode `0600`.

```toml
[[listen]]
bind = "127.0.0.1:7668"
websocket = true
tls = true
cert = "/srv/ircd/certs/cert.pem"
key = "/srv/ircd/certs/key.pem"

[security]
require_tls_for_auth = true        # or production = true

[websocket]
allowed_origins = ["https://chat.example.com"]   # the exact public page origin
require_irc_subprotocol = true
```

The cert can come from `ircd gen-cert --out /srv/ircd/certs --cn localhost`.
The gateway pins it with `--irc-ca`. It does not have to be publicly trusted.

Every browser connection reaches ircd from the gateway's address. Raise
`[limits] max_clients_per_ip` to the number of concurrent sessions you expect
(the default is 32).

## 2. Gateway

```bash
python3 /srv/ircd-chat/gateway/gateway.py \
  --listen 127.0.0.1:8080 \
  --public /srv/ircd-chat/public \
  --irc-upstream wss://127.0.0.1:7668/ \
  --irc-ca /srv/ircd/certs/cert.pem --irc-tls-name localhost \
  --api-upstream http://127.0.0.1:8090 \
  --workspace "Org chat" --default-channel '#general'
```

| Flag | Meaning |
|------|---------|
| `--listen HOST:PORT` | Bind address. Port `0` picks an ephemeral port, printed on stdout. |
| `--tls-cert/--tls-key` | Terminate TLS in the gateway itself (no nginx). |
| `--irc-upstream URL` | ircd WebSocket URL. `wss://` by default. |
| `--irc-ca FILE` | PEM used to verify ircd's certificate (a self-signed lab cert works). |
| `--irc-tls-name NAME` | Name to verify when connecting by IP (gen-cert SANs: CN, `localhost`, `127.0.0.1`). |
| `--allow-plain-upstream` | Permit `ws://` to ircd. Lab only. |
| `--api-upstream URL` | Sidecar base. `/api/x?y` is proxied to `<base>/x?y`. |
| `--api-ca FILE` | CA for an `https://` sidecar. |
| `--max-body BYTES` | API request body limit (default 25 MiB, 26214400). |
| `--client-config FILE` | JSON merged into `/config.json`. |
| `--workspace`, `--default-channel` | Shortcuts for `/config.json` fields. |
| `--allow-insecure-client` | Sets `allowInsecure: true` (client may send credentials over `ws:`). Lab only. |
| `--allowed-origin ORIGIN` | Optional extra Origin allowlist at the gateway (repeatable). |
| `--quiet` | No request logs. Logs never include query strings. |

Every response carries:

```
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:;
  font-src 'self'; connect-src 'self' wss://<host>; object-src 'none'; base-uri 'none';
  form-action 'self'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
X-Frame-Options: DENY
Cross-Origin-Opener-Policy: same-origin
```

The gateway keeps the WebSocket raw: it forwards the upgrade, checks
`Sec-WebSocket-Accept`, and then relays bytes. If ircd accepts the upgrade
without echoing `Sec-WebSocket-Protocol` (dsc-ircd 0.1.0 does this), the gateway
answers the browser with the `irc` protocol it offered, because browsers fail
the handshake otherwise.

A systemd unit, for example:

```ini
[Unit]
Description=ircd-chat gateway
After=network.target

[Service]
User=ircd-chat
ExecStart=/usr/bin/python3 /srv/ircd-chat/gateway/gateway.py --listen 127.0.0.1:8080 \
  --public /srv/ircd-chat/public --irc-upstream wss://127.0.0.1:7668/ \
  --irc-ca /srv/ircd/certs/cert.pem --irc-tls-name localhost --quiet
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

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
    }
}

server {
    listen 80;
    server_name chat.example.com;
    return 301 https://$host$request_uri;
}
```

nginx passes `Origin` and `Sec-WebSocket-Protocol` through unchanged by
default. Do not strip or rewrite them. Keep the security headers from the
gateway: do not add a looser CSP in nginx.

## 4. Checks after deploying

```bash
curl -sI https://chat.example.com/ | grep -i -E 'content-security|nosniff|referrer|x-frame'
curl -s https://chat.example.com/config.json
curl -s -o /dev/null -w '%{http_code}\n' 'https://chat.example.com/../../etc/passwd'   # 400/404
```

Then run the browser flow against the deployment (see [TESTING.md](TESTING.md)):

```bash
CHAT_E2E_USER_A=... CHAT_E2E_PASS_A=... CHAT_E2E_USER_B=... CHAT_E2E_PASS_B=... \
  python3 tools/e2e/shell_e2e.py --url https://chat.example.com --shots shots
```

## Security notes

- The client keeps the password only in memory. A reload means signing in
  again. `localStorage` holds only the list of channels you joined, per account.
- `allowInsecure` must stay `false` anywhere real. Even then, ircd with
  `require_tls_for_auth` refuses SASL that did not arrive over TLS or WSS.
- Message text is rendered with `textContent`. Links are limited to `http(s)`
  and opened with `rel="noopener noreferrer"`.
