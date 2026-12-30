#!/usr/bin/env python3
"""toight gateway (Python 3 standard library only).

Serves the static client from ``public/``, a runtime ``/config.json``, proxies
the WebSocket path ``/irc`` to an upstream dsc-ircd WSS listener, and proxies
``/api/`` to an optional upstream HTTP sidecar (with the ``/api`` prefix
stripped).

Run ``gateway.py --help`` for options. See docs/DEPLOY.md.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.client
import ipaddress
import json
import os
import select
import signal
import socket
import ssl
import sys
import threading
import urllib.parse
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Optional

DEFAULT_MAX_BODY = 25 * 1024 * 1024
WS_PATH = "/irc"
API_PREFIX = "/api"
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_UPSTREAM_HEAD = 16 * 1024
PIPE_CHUNK = 64 * 1024
# Sidecar long polls (GET /v1/changes waits up to 25 s): their read timeout
# must outlast the wait even with a short upstream_timeout.
LONG_POLL_PATHS = ("/v1/changes",)
LONG_POLL_TIMEOUT = 40.0
# Call signaling long polls: GET /v1/calls/{id}/signal (also up to 25 s).
LONG_POLL_PREFIX = "/v1/calls/"
LONG_POLL_SUFFIX = "/signal"
# Permissions-Policy without and with --calls (microphone for 1:1 audio calls).
PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=(), payment=()"
PERMISSIONS_POLICY_CALLS = "camera=(), microphone=(self), geolocation=(), payment=()"

HOP_BY_HOP = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "trailers",
    "transfer-encoding",
    "upgrade",
}
# Headers the gateway owns on every response; upstream copies are dropped.
SECURITY_HEADER_NAMES = {
    "content-security-policy",
    "x-content-type-options",
    "referrer-policy",
    "x-frame-options",
    "cross-origin-opener-policy",
    "cross-origin-resource-policy",
    "permissions-policy",
}
CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".txt": "text/plain; charset=utf-8",
    ".map": "application/json",
    ".webmanifest": "application/manifest+json",
}
HOST_RE_CHARS = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-:[]")


class ConfigError(Exception):
    """Invalid gateway configuration."""


@dataclass
class Upstream:
    scheme: str
    host: str
    port: int
    path: str

    @property
    def secure(self) -> bool:
        return self.scheme in ("wss", "https")

    @property
    def host_header(self) -> str:
        default = 443 if self.secure else 80
        h = f"[{self.host}]" if ":" in self.host else self.host
        return h if self.port == default else f"{h}:{self.port}"


@dataclass
class Settings:
    public_dir: str
    irc_upstream: Upstream
    irc_ssl: Optional[ssl.SSLContext]
    irc_tls_name: Optional[str]
    api_upstream: Optional[Upstream]
    api_ssl: Optional[ssl.SSLContext]
    max_body: int = DEFAULT_MAX_BODY
    client_config: dict = field(default_factory=dict)
    allowed_origins: list = field(default_factory=list)
    tls: bool = False
    upstream_timeout: float = 10.0
    quiet: bool = False
    calls: bool = False


def parse_upstream(url: str, schemes: tuple) -> Upstream:
    u = urllib.parse.urlsplit(url)
    if u.scheme not in schemes:
        raise ConfigError(f"upstream {url!r}: scheme must be one of {', '.join(schemes)}")
    if not u.hostname:
        raise ConfigError(f"upstream {url!r}: missing host")
    secure = u.scheme in ("wss", "https")
    port = u.port or (443 if secure else 80)
    path = u.path or "/"
    if u.query:
        path += "?" + u.query
    return Upstream(u.scheme, u.hostname, port, path)


def client_tls_context(cafile: Optional[str]) -> ssl.SSLContext:
    """Verifying client context. A CA file may hold a self-signed lab certificate."""
    ctx = ssl.create_default_context(cafile=cafile) if cafile else ssl.create_default_context()
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    if cafile:
        # Lab certificates from `ircd gen-cert` are self-signed leaves without CA
        # extensions. Trust exactly what the operator pinned in the CA file.
        strict = getattr(ssl, "VERIFY_X509_STRICT", 0)
        partial = getattr(ssl, "VERIFY_X509_PARTIAL_CHAIN", 0)
        ctx.verify_flags = (ctx.verify_flags & ~strict) | partial
    return ctx


def build_settings(
    *,
    public_dir: str,
    irc_upstream: str,
    irc_ca: Optional[str] = None,
    irc_tls_name: Optional[str] = None,
    allow_plain_upstream: bool = False,
    api_upstream: Optional[str] = None,
    api_ca: Optional[str] = None,
    max_body: int = DEFAULT_MAX_BODY,
    client_config: Optional[dict] = None,
    allowed_origins: Optional[list] = None,
    tls: bool = False,
    upstream_timeout: float = 10.0,
    quiet: bool = False,
    calls: bool = False,
) -> Settings:
    root = os.path.realpath(public_dir)
    if not os.path.isdir(root):
        raise ConfigError(f"public dir not found: {public_dir}")
    irc = parse_upstream(irc_upstream, ("ws", "wss"))
    if not irc.secure and not allow_plain_upstream:
        raise ConfigError(
            "refusing plain ws:// upstream for IRC; use wss:// or pass --allow-plain-upstream"
        )
    irc_ssl = client_tls_context(irc_ca) if irc.secure else None
    api = parse_upstream(api_upstream, ("http", "https")) if api_upstream else None
    api_ssl = client_tls_context(api_ca) if api and api.secure else None
    if max_body < 0:
        raise ConfigError("max body must be >= 0")
    cfg = {
        "workspace": "Toight",
        "ircUrl": WS_PATH,
        "apiUrl": API_PREFIX,
        "defaultChannels": ["#general"],
        "allowInsecure": False,
    }
    cfg.update(client_config or {})
    # The client turns on sidecar features (history, threads, search, files)
    # only when an API upstream exists, unless the operator says otherwise
    # (for example when a reverse proxy routes /api to the sidecar itself).
    if not isinstance(cfg.get("apiEnabled"), bool):
        cfg["apiEnabled"] = api is not None
    return Settings(
        public_dir=root,
        irc_upstream=irc,
        irc_ssl=irc_ssl,
        irc_tls_name=irc_tls_name,
        api_upstream=api,
        api_ssl=api_ssl,
        max_body=max_body,
        client_config=cfg,
        allowed_origins=list(allowed_origins or []),
        tls=tls,
        upstream_timeout=upstream_timeout,
        quiet=quiet,
        calls=calls,
    )


def api_read_timeout(settings: "Settings", path: str) -> float:
    """Socket timeout for one proxied API request (`path` without /api)."""
    base = settings.upstream_timeout * 3
    if path in LONG_POLL_PATHS or (
        path.startswith(LONG_POLL_PREFIX) and path.endswith(LONG_POLL_SUFFIX)
    ):
        return max(base, LONG_POLL_TIMEOUT)
    return base


def ws_accept(key: str) -> str:
    return base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")


def offered_protocols(value: Optional[str]) -> list:
    if not value:
        return []
    return [p.strip() for p in value.split(",") if p.strip()]


def is_loopback(host: str) -> bool:
    if host in ("localhost", "localhost."):
        return True
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return False


def check_listen(host: str, tls: bool, insecure_public: bool) -> None:
    if not tls and not is_loopback(host) and not insecure_public:
        raise ConfigError(
            "plain HTTP is only allowed on loopback (behind a TLS reverse proxy); "
            "give --tls-cert/--tls-key or pass --insecure-public-http"
        )


def parse_head(data: bytes):
    """Parse an HTTP response head. Returns (status, reason, headers{lower: value})."""
    text = data.decode("iso-8859-1")
    lines = text.split("\r\n")
    parts = lines[0].split(" ", 2)
    if len(parts) < 2 or not parts[0].startswith("HTTP/"):
        raise ValueError("bad status line")
    status = int(parts[1])
    reason = parts[2] if len(parts) > 2 else ""
    headers = {}
    for line in lines[1:]:
        if not line:
            continue
        name, sep, value = line.partition(":")
        if not sep:
            raise ValueError("bad header line")
        key = name.strip().lower()
        value = value.strip()
        headers[key] = f"{headers[key]}, {value}" if key in headers else value
    return status, reason, headers


class GatewayHandler(BaseHTTPRequestHandler):
    server_version = "toight-gateway"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    timeout = 60

    # ------------------------------------------------------------- plumbing

    @property
    def settings(self) -> Settings:
        return self.server.settings  # type: ignore[attr-defined]

    def log_message(self, fmt, *args):  # noqa: D401 - stdlib signature
        if self.settings.quiet:
            return
        sys.stderr.write(f"{self.address_string()} {fmt % args}\n")

    def log_request(self, code="-", size="-"):
        if self.settings.quiet:
            return
        path = urllib.parse.urlsplit(self.path).path  # never log query strings
        sys.stderr.write(f"{self.address_string()} {self.command} {path} {code}\n")

    def _header(self, name: str, default: str = "") -> str:
        # send_error() can run before the request headers were parsed.
        headers = getattr(self, "headers", None)
        return headers.get(name, default) if headers is not None else default

    def _host_for_csp(self) -> Optional[str]:
        host = self._header("Host")
        if host and len(host) <= 255 and all(c in HOST_RE_CHARS for c in host):
            return host
        return None

    def security_headers(self) -> list:
        connect = ["'self'"]
        host = self._host_for_csp()
        if host:
            connect.append(f"wss://{host}")
            forwarded_https = self._header("X-Forwarded-Proto").lower() == "https"
            if not self.settings.tls and not forwarded_https:
                connect.append(f"ws://{host}")
        csp = (
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; "
            f"font-src 'self'; connect-src {' '.join(connect)}; object-src 'none'; "
            "base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
        )
        return [
            ("Content-Security-Policy", csp),
            ("X-Content-Type-Options", "nosniff"),
            ("Referrer-Policy", "no-referrer"),
            ("X-Frame-Options", "DENY"),
            ("Cross-Origin-Opener-Policy", "same-origin"),
            ("Cross-Origin-Resource-Policy", "same-origin"),
            (
                "Permissions-Policy",
                PERMISSIONS_POLICY_CALLS if self.settings.calls else PERMISSIONS_POLICY,
            ),
        ]

    def end_headers(self):
        for name, value in self.security_headers():
            self.send_header(name, value)
        super().end_headers()

    def send_bytes(self, status: int, body: bytes, content_type: str, extra=(), head_only=False):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for k, v in extra:
            self.send_header(k, v)
        self.end_headers()
        if not head_only and self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, status: int, obj, extra=()):
        body = json.dumps(obj).encode("utf-8")
        self.send_bytes(status, body, "application/json", (("Cache-Control", "no-store"), *extra))

    def send_text_error(self, status: int, message: str, close=False):
        if close:
            self.close_connection = True
        extra = (("Connection", "close"),) if close else ()
        self.send_bytes(status, (message + "\n").encode("utf-8"), "text/plain; charset=utf-8", extra)

    # ------------------------------------------------------------- routing

    def route(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == WS_PATH:
            if self.command != "GET":
                return self.send_text_error(405, "method not allowed", close=True)
            return self.handle_websocket()
        if path == API_PREFIX or path.startswith(API_PREFIX + "/"):
            return self.proxy_api()
        if self.command not in ("GET", "HEAD"):
            return self.send_text_error(405, "method not allowed", close=True)
        if path == "/config.json":
            return self.send_json(200, self.settings.client_config)
        return self.serve_static(path)

    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = route

    # ------------------------------------------------------------- static files

    def resolve_static(self, path: str) -> Optional[str]:
        """Map a URL path to a file under public/, or None. Raises ValueError on traversal."""
        decoded = urllib.parse.unquote(path)
        if "\x00" in decoded or "\\" in decoded:
            raise ValueError("bad path")
        parts = [p for p in decoded.split("/") if p not in ("", ".")]
        if any(p == ".." for p in parts):
            raise ValueError("traversal")
        if any(p.startswith(".") for p in parts):
            return None  # dotfiles are never served
        root = self.settings.public_dir
        full = os.path.realpath(os.path.join(root, *parts))
        if full != root and not full.startswith(root + os.sep):
            return None  # symlink escape
        if os.path.isdir(full):
            full = os.path.join(full, "index.html")
        return full if os.path.isfile(full) else None

    def serve_static(self, path: str):
        try:
            full = self.resolve_static(path)
        except ValueError:
            return self.send_text_error(400, "bad request path")
        if not full:
            return self.send_text_error(404, "not found")
        ext = os.path.splitext(full)[1].lower()
        ctype = CONTENT_TYPES.get(ext, "application/octet-stream")
        try:
            with open(full, "rb") as f:
                body = f.read()
        except OSError:
            return self.send_text_error(404, "not found")
        self.send_bytes(200, body, ctype, (("Cache-Control", "no-cache"),))

    # ------------------------------------------------------------- API proxy

    def proxy_api(self):
        s = self.settings
        if s.api_upstream is None:
            self.close_connection = True
            return self.send_json(404, {"error": "api not configured"}, (("Connection", "close"),))
        if "Transfer-Encoding" in self.headers:
            return self.send_text_error(411, "chunked request bodies are not supported", close=True)
        raw_len = self.headers.get("Content-Length")
        length = 0
        if raw_len is not None:
            try:
                length = int(raw_len)
                if length < 0:
                    raise ValueError
            except ValueError:
                return self.send_text_error(400, "bad Content-Length", close=True)
        if length > s.max_body:
            self.discard_body(length)
            return self.send_text_error(413, "request body too large", close=True)
        body = self.read_exact(length) if length else None
        if length and body is None:
            self.close_connection = True
            return

        split = urllib.parse.urlsplit(self.path)
        rest = split.path[len(API_PREFIX):] or "/"
        base = s.api_upstream.path.split("?", 1)[0].rstrip("/")
        target = base + rest + (("?" + split.query) if split.query else "")

        headers = {}
        conn_tokens = {t.strip().lower() for t in self.headers.get("Connection", "").split(",")}
        for name, value in self.headers.items():
            low = name.lower()
            if low in HOP_BY_HOP or low in conn_tokens or low in ("host", "content-length", "expect"):
                continue
            headers[name] = value
        headers["Host"] = s.api_upstream.host_header
        if body is not None:
            headers["Content-Length"] = str(len(body))
        prior = self.headers.get("X-Forwarded-For")
        peer = self.client_address[0]
        headers["X-Forwarded-For"] = f"{prior}, {peer}" if prior else peer
        headers["X-Forwarded-Proto"] = "https" if s.tls else self.headers.get("X-Forwarded-Proto", "http")

        up = s.api_upstream
        timeout = api_read_timeout(s, rest)
        try:
            if up.secure:
                conn = http.client.HTTPSConnection(up.host, up.port, timeout=timeout, context=s.api_ssl)
            else:
                conn = http.client.HTTPConnection(up.host, up.port, timeout=timeout)
            conn.request(self.command, target, body=body, headers=headers)
            resp = conn.getresponse()
        except (OSError, http.client.HTTPException) as e:
            self.log_message("api upstream error: %s", e)
            return self.send_json(502, {"error": "api upstream unavailable"})

        try:
            self.relay_response(resp)
        finally:
            conn.close()

    def discard_body(self, length: int, cap: int = 1 << 20):
        """Read and drop up to `cap` bytes so closing does not reset the 413 reply."""
        remaining = min(length, cap)
        try:
            self.connection.settimeout(2)
            while remaining:
                chunk = self.rfile.read1(min(remaining, PIPE_CHUNK))
                if not chunk:
                    break
                remaining -= len(chunk)
        except OSError:
            pass

    def read_exact(self, n: int) -> Optional[bytes]:
        chunks = []
        remaining = n
        while remaining:
            chunk = self.rfile.read(min(remaining, PIPE_CHUNK))
            if not chunk:
                return None
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    def relay_response(self, resp: http.client.HTTPResponse):
        no_body = self.command == "HEAD" or resp.status in (204, 304) or 100 <= resp.status < 200
        length = resp.getheader("Content-Length")
        known = length is not None and length.isdigit()
        self.send_response(resp.status, resp.reason)
        conn_tokens = {t.strip().lower() for t in (resp.getheader("Connection") or "").split(",")}
        for name, value in resp.getheaders():
            low = name.lower()
            if low in HOP_BY_HOP or low in conn_tokens or low in SECURITY_HEADER_NAMES:
                continue
            if low == "content-length" or low == "server" or low == "date":
                continue
            self.send_header(name, value)
        if no_body:
            if known:
                self.send_header("Content-Length", length)
            self.end_headers()
            return
        if known:
            self.send_header("Content-Length", length)
            self.end_headers()
            remaining = int(length)
            while remaining:
                chunk = resp.read(min(remaining, PIPE_CHUNK))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)
        else:
            # Unknown length: stream until upstream EOF and close.
            self.close_connection = True
            self.send_header("Connection", "close")
            self.end_headers()
            while True:
                chunk = resp.read(PIPE_CHUNK)
                if not chunk:
                    break
                self.wfile.write(chunk)

    # ------------------------------------------------------------- WebSocket proxy

    def handle_websocket(self):
        s = self.settings
        self.close_connection = True
        upgrade = self.headers.get("Upgrade", "").lower()
        connection = self.headers.get("Connection", "").lower()
        key = self.headers.get("Sec-WebSocket-Key")
        version = self.headers.get("Sec-WebSocket-Version")
        if upgrade != "websocket" or "upgrade" not in connection or not key or not version:
            return self.send_text_error(426, "WebSocket upgrade required", close=True)
        origin = self.headers.get("Origin")
        if s.allowed_origins and origin not in s.allowed_origins:
            return self.send_text_error(403, "origin not allowed", close=True)
        protocols = self.headers.get("Sec-WebSocket-Protocol")

        up = s.irc_upstream
        try:
            raw = socket.create_connection((up.host, up.port), timeout=s.upstream_timeout)
        except OSError as e:
            self.log_message("irc upstream connect failed: %s", e)
            return self.send_text_error(502, "chat server unavailable", close=True)
        upstream = raw
        try:
            if up.secure:
                upstream = s.irc_ssl.wrap_socket(raw, server_hostname=s.irc_tls_name or up.host)
            lines = [
                f"GET {up.path} HTTP/1.1",
                f"Host: {up.host_header}",
                "Upgrade: websocket",
                "Connection: Upgrade",
                f"Sec-WebSocket-Key: {key}",
                f"Sec-WebSocket-Version: {version}",
            ]
            if origin is not None:
                lines.append(f"Origin: {origin}")  # forwarded unchanged
            if protocols is not None:
                lines.append(f"Sec-WebSocket-Protocol: {protocols}")  # forwarded unchanged
            upstream.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("latin-1"))
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = upstream.recv(4096)
                if not chunk:
                    raise ConnectionError("upstream closed during handshake")
                buf += chunk
                if len(buf) > MAX_UPSTREAM_HEAD:
                    raise ConnectionError("upstream handshake too large")
            head, _, leftover = buf.partition(b"\r\n\r\n")
            status, _reason, up_headers = parse_head(head)
        except (OSError, ssl.SSLError, ValueError, ConnectionError, UnicodeError) as e:
            self.log_message("irc upstream handshake failed: %s", e)
            upstream.close()
            return self.send_text_error(502, "chat server unavailable", close=True)

        if status != 101:
            upstream.close()
            code = status if 400 <= status < 500 else 502
            return self.send_text_error(code, "chat server refused the connection", close=True)
        if up_headers.get("sec-websocket-accept") != ws_accept(key):
            upstream.close()
            return self.send_text_error(502, "bad upstream handshake", close=True)

        chosen = up_headers.get("sec-websocket-protocol")
        offered = offered_protocols(protocols)
        if chosen and chosen not in offered:
            upstream.close()
            return self.send_text_error(502, "upstream chose an unoffered subprotocol", close=True)
        if not chosen and any(p.lower() == "irc" for p in offered):
            # Upstream speaks IRC but did not echo the subprotocol; browsers
            # fail the handshake without it.
            chosen = next(p for p in offered if p.lower() == "irc")

        out = [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Accept: {ws_accept(key)}",
        ]
        if chosen:
            out.append(f"Sec-WebSocket-Protocol: {chosen}")
        try:
            self.connection.sendall(("\r\n".join(out) + "\r\n\r\n").encode("latin-1"))
            if leftover:
                self.connection.sendall(leftover)
            self.log_request(101)
            self.pipe(upstream)
        finally:
            try:
                upstream.close()
            except OSError:
                pass

    def pipe(self, upstream):
        """Relay bytes both ways on one thread (SSL objects are not shared across threads)."""
        client = self.connection
        client.settimeout(120)
        upstream.settimeout(120)
        while True:
            ready = []
            if isinstance(client, ssl.SSLSocket) and client.pending():
                ready.append(client)
            if isinstance(upstream, ssl.SSLSocket) and upstream.pending():
                ready.append(upstream)
            if not ready:
                try:
                    ready, _, _ = select.select([client, upstream], [], [], 300)
                except (OSError, ValueError):
                    return
                if not ready:
                    continue  # idle; IRC PINGs keep real sessions alive
            for sock in ready:
                try:
                    if sock is client:
                        data = self.rfile.read1(PIPE_CHUNK)
                        if not data:
                            return
                        upstream.sendall(data)
                    else:
                        data = upstream.recv(PIPE_CHUNK)
                        if not data:
                            return
                        client.sendall(data)
                except (OSError, ssl.SSLError, ValueError):
                    return


class GatewayServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64

    def __init__(self, address, settings: Settings, ssl_context: Optional[ssl.SSLContext] = None):
        self.settings = settings
        self.ssl_context = ssl_context
        host = address[0]
        if ":" in host:
            self.address_family = socket.AF_INET6
        super().__init__(address, GatewayHandler)

    def finish_request(self, request, client_address):
        sock = request
        if self.ssl_context is not None:
            # Handshake in the worker thread so a slow client cannot stall accept().
            try:
                request.settimeout(15)
                sock = self.ssl_context.wrap_socket(request, server_side=True)
            except (ssl.SSLError, OSError):
                try:
                    request.close()
                except OSError:
                    pass
                return
        try:
            self.RequestHandlerClass(sock, client_address, self)
        finally:
            if sock is not request:
                try:
                    sock.close()
                except OSError:
                    pass

    def handle_error(self, request, client_address):
        if not self.settings.quiet:
            super().handle_error(request, client_address)

    @property
    def url(self) -> str:
        host, port = self.server_address[:2]
        scheme = "https" if self.ssl_context else "http"
        shown = f"[{host}]" if ":" in host else host
        return f"{scheme}://{shown}:{port}"


def server_tls_context(cert: str, key: str) -> ssl.SSLContext:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(cert, key)
    return ctx


def make_server(settings: Settings, host: str = "127.0.0.1", port: int = 0,
                tls_cert: Optional[str] = None, tls_key: Optional[str] = None,
                insecure_public_http: bool = False) -> GatewayServer:
    """Create a bound (not yet serving) gateway. Port 0 picks an ephemeral port."""
    if bool(tls_cert) != bool(tls_key):
        raise ConfigError("--tls-cert and --tls-key go together")
    tls = bool(tls_cert)
    check_listen(host, tls, insecure_public_http)
    settings.tls = tls
    ctx = server_tls_context(tls_cert, tls_key) if tls else None
    return GatewayServer((host, port), settings, ctx)


def parse_listen(value: str):
    host, sep, port = value.rpartition(":")
    if not sep:
        raise ConfigError(f"--listen must be HOST:PORT, got {value!r}")
    host = host.strip("[]") or "127.0.0.1"
    try:
        return host, int(port)
    except ValueError as e:
        raise ConfigError(f"bad port in --listen {value!r}") from e


def main(argv=None) -> int:
    here = os.path.dirname(os.path.abspath(__file__))
    p = argparse.ArgumentParser(description="toight static + WebSocket gateway")
    p.add_argument("--listen", default="127.0.0.1:8080", help="HOST:PORT (port 0 = ephemeral)")
    p.add_argument("--public", default=os.path.join(here, "..", "public"), help="static files directory")
    p.add_argument("--tls-cert", help="serve HTTPS with this certificate chain (PEM)")
    p.add_argument("--tls-key", help="private key for --tls-cert (PEM)")
    p.add_argument("--insecure-public-http", action="store_true",
                   help="allow plain HTTP on a non-loopback address (not recommended)")
    p.add_argument("--irc-upstream", required=True, help="ircd WebSocket URL, e.g. wss://127.0.0.1:7668/")
    p.add_argument("--irc-ca", help="CA (or self-signed cert) PEM used to verify the ircd TLS certificate")
    p.add_argument("--irc-tls-name", help="hostname to verify on the ircd certificate (default: URL host)")
    p.add_argument("--allow-plain-upstream", action="store_true", help="permit a ws:// (unencrypted) ircd upstream")
    p.add_argument("--api-upstream", help="sidecar HTTP base URL; /api/x is proxied to <base>/x")
    p.add_argument("--api-ca", help="CA PEM for an https sidecar")
    p.add_argument("--max-body", type=int, default=DEFAULT_MAX_BODY, help="max API request body in bytes")
    p.add_argument("--client-config", help="JSON file merged into /config.json")
    p.add_argument("--workspace", help="workspace name shown in the client")
    p.add_argument("--default-channel", action="append", dest="default_channels",
                   help="channel joined on sign-in (repeatable)")
    p.add_argument("--allow-insecure-client", action="store_true",
                   help="let the client send credentials over ws:// (lab only)")
    p.add_argument("--allowed-origin", action="append", dest="allowed_origins",
                   help="if set, only these Origin values may open /irc (repeatable)")
    p.add_argument("--calls", action="store_true",
                   help="let the page use the microphone (Permissions-Policy microphone=(self)) "
                        "for calls; needs [calls] in the sidecar")
    p.add_argument("--quiet", action="store_true", help="no request logging")
    args = p.parse_args(argv)

    try:
        client_config = {}
        if args.client_config:
            with open(args.client_config, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if not isinstance(loaded, dict):
                raise ConfigError("--client-config must hold a JSON object")
            client_config.update(loaded)
        if args.workspace:
            client_config["workspace"] = args.workspace
        if args.default_channels:
            client_config["defaultChannels"] = args.default_channels
        if args.allow_insecure_client:
            client_config["allowInsecure"] = True
        settings = build_settings(
            public_dir=args.public,
            irc_upstream=args.irc_upstream,
            irc_ca=args.irc_ca,
            irc_tls_name=args.irc_tls_name,
            allow_plain_upstream=args.allow_plain_upstream,
            api_upstream=args.api_upstream,
            api_ca=args.api_ca,
            max_body=args.max_body,
            client_config=client_config,
            allowed_origins=args.allowed_origins,
            quiet=args.quiet,
            calls=args.calls,
        )
        host, port = parse_listen(args.listen)
        server = make_server(settings, host, port, args.tls_cert, args.tls_key, args.insecure_public_http)
    except (ConfigError, OSError, ssl.SSLError, json.JSONDecodeError) as e:
        print(f"gateway: {e}", file=sys.stderr)
        return 2

    def stop(_signum, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(f"gateway listening on {server.url}", flush=True)
    try:
        server.serve_forever(poll_interval=0.25)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
