"""Tests for gateway/gateway.py (standard library unittest).

    python3 -m unittest discover -s tests -p 'test_*.py' -v

TLS cases need the `openssl` binary to mint throwaway certificates and are
skipped without it.
"""

import base64
import hashlib
import http.client
import http.server
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "gateway"))

import gateway  # noqa: E402

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def accept_for(key):
    return base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()


def serve(server):
    t = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    t.start()
    return t


class FakeWsUpstream:
    """A minimal WebSocket server: records the handshake, replies 101, echoes bytes."""

    def __init__(self, status=101, protocol=None, ssl_context=None, bad_accept=False, banner=b""):
        self.status = status
        self.protocol = protocol
        self.ssl_context = ssl_context
        self.bad_accept = bad_accept
        self.banner = banner
        self.requests = []
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.closed = False
        threading.Thread(target=self.loop, daemon=True).start()

    def loop(self):
        while not self.closed:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self.handle, args=(conn,), daemon=True).start()

    def handle(self, conn):
        try:
            if self.ssl_context:
                conn = self.ssl_context.wrap_socket(conn, server_side=True)
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                buf += chunk
            head, _, rest = buf.partition(b"\r\n\r\n")
            lines = head.decode("latin-1").split("\r\n")
            headers = {}
            for line in lines[1:]:
                k, _, v = line.partition(":")
                headers[k.strip().lower()] = v.strip()
            self.requests.append({"line": lines[0], "headers": headers})
            if self.status != 101:
                conn.sendall(f"HTTP/1.1 {self.status} Nope\r\nContent-Length: 0\r\n\r\n".encode())
                return
            accept = "bogus" if self.bad_accept else accept_for(headers.get("sec-websocket-key", ""))
            resp = (
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n"
            )
            if self.protocol:
                resp += f"Sec-WebSocket-Protocol: {self.protocol}\r\n"
            conn.sendall(resp.encode() + b"\r\n" + self.banner)
            if rest:
                conn.sendall(rest)
            while True:
                data = conn.recv(65536)
                if not data:
                    return
                conn.sendall(data)
        except (OSError, ssl.SSLError):
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def close(self):
        self.closed = True
        self.sock.close()


class ApiHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def respond(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        info = {
            "method": self.command,
            "path": self.path,
            "host": self.headers.get("Host"),
            "auth": self.headers.get("Authorization"),
            "xff": self.headers.get("X-Forwarded-For"),
            "connection": self.headers.get("Connection"),
            "len": len(body),
            "sha": hashlib.sha256(body).hexdigest(),
        }
        out = json.dumps(info).encode()
        self.send_response(201 if self.command == "POST" else 200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.send_header("Content-Security-Policy", "default-src *")  # gateway must replace
        self.send_header("X-Upstream", "yes")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(out)

    do_GET = do_POST = do_PUT = do_DELETE = do_HEAD = respond


def make_public(tmp):
    pub = os.path.join(tmp, "public")
    os.makedirs(os.path.join(pub, "js"))
    with open(os.path.join(pub, "index.html"), "w") as f:
        f.write("<!doctype html><title>t</title>")
    with open(os.path.join(pub, "js", "app.js"), "w") as f:
        f.write("export const x = 1;\n")
    with open(os.path.join(pub, ".hidden"), "w") as f:
        f.write("hidden")
    with open(os.path.join(tmp, "secret.txt"), "w") as f:
        f.write("TOPSECRET")
    return pub


def have_openssl():
    return shutil.which("openssl") is not None


def mint_cert(directory, name):
    cert = os.path.join(directory, f"{name}.pem")
    key = os.path.join(directory, f"{name}.key")
    subprocess.run(
        [
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
            "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
            "-keyout", key, "-out", cert,
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return cert, key


class GatewayTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.public = make_public(self.tmp)
        self.servers = []
        self.upstream = FakeWsUpstream()
        self.api = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ApiHandler)
        self.api.daemon_threads = True
        serve(self.api)
        self.gw = self.start_gateway()

    def tearDown(self):
        for s in self.servers:
            s.shutdown()
            s.server_close()
        self.api.shutdown()
        self.api.server_close()
        self.upstream.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def start_gateway(self, upstream=None, tls=None, **kw):
        up = upstream or self.upstream
        scheme = "wss" if kw.pop("wss", False) else "ws"
        settings = gateway.build_settings(
            public_dir=self.public,
            irc_upstream=f"{scheme}://127.0.0.1:{up.port}/",
            allow_plain_upstream=scheme == "ws",
            api_upstream=kw.pop("api_upstream", f"http://127.0.0.1:{self.api.server_address[1]}"),
            client_config={"workspace": "Toight", "defaultChannels": ["#general"]},
            quiet=True,
            **kw,
        )
        cert, key = tls if tls else (None, None)
        server = gateway.make_server(settings, "127.0.0.1", 0, cert, key)
        serve(server)
        self.servers.append(server)
        return server

    def conn(self, server=None, context=None):
        server = server or self.gw
        host, port = server.server_address[:2]
        if context is not None:
            return http.client.HTTPSConnection(host, port, timeout=5, context=context)
        return http.client.HTTPConnection(host, port, timeout=5)

    def get(self, path, server=None, method="GET", body=None, headers=None):
        c = self.conn(server)
        c.request(method, path, body=body, headers=headers or {})
        r = c.getresponse()
        data = r.read()
        c.close()
        return r, data

    def ws_handshake(self, server=None, origin="https://chat.example", protocol="irc", extra=""):
        host, port = (server or self.gw).server_address[:2]
        s = socket.create_connection((host, port), timeout=5)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            "GET /irc HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n"
        )
        if origin:
            req += f"Origin: {origin}\r\n"
        if protocol:
            req += f"Sec-WebSocket-Protocol: {protocol}\r\n"
        req += extra + "\r\n"
        s.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = s.recv(4096)
            if not chunk:
                break
            buf += chunk
        head, _, rest = buf.partition(b"\r\n\r\n")
        status, _, headers = gateway.parse_head(head)
        return s, key, status, headers, rest


class StaticTests(GatewayTestCase):
    def test_index_and_security_headers(self):
        r, body = self.get("/")
        self.assertEqual(r.status, 200)
        self.assertIn(b"<title>t</title>", body)
        self.assertEqual(r.getheader("Content-Type"), "text/html; charset=utf-8")
        csp = r.getheader("Content-Security-Policy")
        self.assertIn("default-src 'self'", csp)
        self.assertIn("script-src 'self'", csp)
        self.assertIn("frame-ancestors 'none'", csp)
        self.assertIn("object-src 'none'", csp)
        self.assertNotIn("unsafe-inline", csp)
        self.assertNotIn("unsafe-eval", csp)
        self.assertEqual(r.getheader("X-Content-Type-Options"), "nosniff")
        self.assertEqual(r.getheader("Referrer-Policy"), "no-referrer")
        self.assertEqual(r.getheader("X-Frame-Options"), "DENY")
        self.assertEqual(
            r.getheader("Permissions-Policy"),
            "camera=(), microphone=(), geolocation=(), payment=()",
            "no microphone without --calls",
        )

    def test_calls_flag_allows_the_microphone_for_this_origin_only(self):
        gw = self.start_gateway(calls=True)
        for path in ("/", "/config.json", "/api/v1/dms"):
            r, _ = self.get(path, server=gw)
            policy = r.getheader("Permissions-Policy")
            self.assertIn("microphone=(self)", policy, path)
            self.assertIn("camera=()", policy, "no camera in slice 1")
            self.assertNotIn("microphone=*", policy)

    def test_calls_flag_parses(self):
        # main() rejects a missing upstream before binding; only check the flag exists.
        import contextlib
        import io
        out = io.StringIO()
        with self.assertRaises(SystemExit), contextlib.redirect_stdout(out):
            gateway.main(["--calls", "--help"])
        self.assertIn("--calls", out.getvalue())

    def test_module_mime_type(self):
        r, body = self.get("/js/app.js")
        self.assertEqual(r.status, 200)
        self.assertEqual(r.getheader("Content-Type"), "text/javascript; charset=utf-8")
        self.assertEqual(body, b"export const x = 1;\n")

    def test_head(self):
        r, body = self.get("/js/app.js", method="HEAD")
        self.assertEqual(r.status, 200)
        self.assertEqual(body, b"")
        self.assertEqual(r.getheader("Content-Length"), str(len(b"export const x = 1;\n")))

    def test_config_json(self):
        r, body = self.get("/config.json")
        self.assertEqual(r.status, 200)
        self.assertEqual(r.getheader("Cache-Control"), "no-store")
        cfg = json.loads(body)
        self.assertEqual(cfg["workspace"], "Toight")
        self.assertEqual(cfg["ircUrl"], "/irc")
        self.assertEqual(cfg["apiUrl"], "/api")
        self.assertEqual(cfg["defaultChannels"], ["#general"])
        self.assertIs(cfg["allowInsecure"], False)
        self.assertIs(cfg["apiEnabled"], True)

    def test_config_json_api_enabled_follows_upstream(self):
        none = self.start_gateway(api_upstream=None)
        cfg = json.loads(self.get("/config.json", server=none)[1])
        self.assertIs(cfg["apiEnabled"], False)
        # An explicit operator setting wins (a proxy may route /api itself).
        forced = gateway.build_settings(
            public_dir=self.public,
            irc_upstream=f"ws://127.0.0.1:{self.upstream.port}/",
            allow_plain_upstream=True,
            client_config={"apiEnabled": True},
        )
        self.assertIs(forced.client_config["apiEnabled"], True)
        bogus = gateway.build_settings(
            public_dir=self.public,
            irc_upstream=f"ws://127.0.0.1:{self.upstream.port}/",
            allow_plain_upstream=True,
            client_config={"apiEnabled": "yes"},
        )
        self.assertIs(bogus.client_config["apiEnabled"], False)

    def test_csp_allows_blob_images_only(self):
        r, _ = self.get("/")
        csp = r.getheader("Content-Security-Policy")
        self.assertIn("img-src 'self' data: blob:;", csp)
        self.assertIn("script-src 'self';", csp)
        self.assertEqual(csp.count("blob:"), 1)

    def test_path_traversal_refused(self):
        for path in [
            "/../secret.txt",
            "/%2e%2e/secret.txt",
            "/js/..%2f..%2fsecret.txt",
            "/js/%2e%2e/%2e%2e/secret.txt",
            "/..%5csecret.txt",
            "/js/%00app.js",
            "/./../secret.txt",
        ]:
            with self.subTest(path=path):
                r, body = self.get(path)
                self.assertIn(r.status, (400, 404))
                self.assertNotIn(b"TOPSECRET", body)
                self.assertEqual(r.getheader("X-Content-Type-Options"), "nosniff")

    def test_symlink_escape_refused(self):
        link = os.path.join(self.public, "escape.txt")
        try:
            os.symlink(os.path.join(self.tmp, "secret.txt"), link)
        except (OSError, NotImplementedError):
            self.skipTest("symlinks unavailable")
        r, body = self.get("/escape.txt")
        self.assertEqual(r.status, 404)
        self.assertNotIn(b"TOPSECRET", body)

    def test_dotfiles_and_missing(self):
        self.assertEqual(self.get("/.hidden")[0].status, 404)
        self.assertEqual(self.get("/nope.js")[0].status, 404)

    def test_methods(self):
        r, _ = self.get("/", method="POST", body=b"x")
        self.assertEqual(r.status, 405)
        r, _ = self.get("/irc", method="POST", body=b"x")
        self.assertEqual(r.status, 405)

    def test_error_before_headers_parsed_still_gets_security_headers(self):
        # >100 header lines fail inside parse_request, before self.headers exists.
        host, port = self.gw.server_address[:2]
        s = socket.create_connection((host, port), timeout=5)
        req = b"GET / HTTP/1.1\r\n" + b"".join(b"X-H%d: v\r\n" % i for i in range(100)) + b"\r\n"
        s.sendall(req)
        data = b""
        while b"\r\n\r\n" not in data:
            chunk = s.recv(65536)
            if not chunk:
                break
            data += chunk
        s.close()
        self.assertIn(b" 431 ", data.split(b"\r\n", 1)[0])
        self.assertIn(b"X-Content-Type-Options: nosniff", data)


class ApiTimeoutTests(unittest.TestCase):
    def test_long_polls_outlast_their_wait(self):
        public = os.path.join(HERE, "..", "public")
        common = {"public_dir": public, "irc_upstream": "wss://irc.example/"}
        short = gateway.build_settings(upstream_timeout=2.0, **common)
        self.assertEqual(gateway.api_read_timeout(short, "/v1/dms"), 6.0)
        self.assertEqual(gateway.api_read_timeout(short, "/v1/changes"), gateway.LONG_POLL_TIMEOUT)
        self.assertGreater(gateway.LONG_POLL_TIMEOUT, 25 + 5, "sidecar max wait plus slack")
        slow = gateway.build_settings(upstream_timeout=20.0, **common)
        self.assertEqual(gateway.api_read_timeout(slow, "/v1/changes"), 60.0)
        # Call signaling polls wait as long as the change feed.
        self.assertEqual(
            gateway.api_read_timeout(short, "/v1/calls/abc123/signal"), gateway.LONG_POLL_TIMEOUT
        )
        self.assertEqual(gateway.api_read_timeout(short, "/v1/calls/abc123"), 6.0)
        self.assertEqual(gateway.api_read_timeout(short, "/v1/calls"), 6.0)


class ApiTests(GatewayTestCase):
    def test_get_strips_prefix_and_forwards_headers(self):
        r, body = self.get("/api/v1/dms?limit=5", headers={"Authorization": "Bearer t0k", "Connection": "keep-alive"})
        self.assertEqual(r.status, 200)
        info = json.loads(body)
        self.assertEqual(info["path"], "/v1/dms?limit=5")
        self.assertEqual(info["auth"], "Bearer t0k")
        self.assertEqual(info["host"], f"127.0.0.1:{self.api.server_address[1]}")
        self.assertEqual(info["xff"], "127.0.0.1")
        self.assertEqual(r.getheader("X-Upstream"), "yes")
        # Gateway owns the security headers.
        self.assertIn("default-src 'self'", r.getheader("Content-Security-Policy"))

    def test_bare_prefix_and_head(self):
        r, body = self.get("/api")
        self.assertEqual(json.loads(body)["path"], "/")
        r, body = self.get("/api/x", method="HEAD")
        self.assertEqual(r.status, 200)
        self.assertEqual(body, b"")

    def test_prefix_must_be_a_path_segment(self):
        r, _ = self.get("/apix")
        self.assertEqual(r.status, 404)

    def test_post_large_body(self):
        body = os.urandom(3 * 1024 * 1024)
        r, data = self.get("/api/v1/upload", method="POST", body=body, headers={"Content-Type": "application/octet-stream"})
        self.assertEqual(r.status, 201)
        info = json.loads(data)
        self.assertEqual(info["len"], len(body))
        self.assertEqual(info["sha"], hashlib.sha256(body).hexdigest())

    def test_body_limit(self):
        small = self.start_gateway(max_body=1024)
        r, _ = self.get("/api/v1/upload", server=small, method="POST", body=b"x" * 4096)
        self.assertEqual(r.status, 413)
        r, _ = self.get("/api/v1/upload", server=small, method="POST", body=b"x" * 1024)
        self.assertEqual(r.status, 201)

    def test_default_body_limit_is_25_mib(self):
        self.assertEqual(gateway.DEFAULT_MAX_BODY, 25 * 1024 * 1024)
        self.assertEqual(self.gw.settings.max_body, 25 * 1024 * 1024)

    def test_chunked_and_bad_length(self):
        host, port = self.gw.server_address[:2]
        s = socket.create_connection((host, port), timeout=5)
        s.sendall(b"POST /api/x HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n")
        self.assertIn(b" 411 ", s.recv(4096).split(b"\r\n", 1)[0])
        s.close()
        r, _ = self.get("/api/x", method="POST", headers={"Content-Length": "-5"})
        self.assertEqual(r.status, 400)

    def test_api_not_configured(self):
        none = self.start_gateway(api_upstream=None)
        r, body = self.get("/api/v1/x", server=none)
        self.assertEqual(r.status, 404)
        self.assertEqual(json.loads(body)["error"], "api not configured")

    def test_api_upstream_down(self):
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        down = self.start_gateway(api_upstream=f"http://127.0.0.1:{port}")
        r, _ = self.get("/api/x", server=down)
        self.assertEqual(r.status, 502)


class WebSocketTests(GatewayTestCase):
    def test_forwards_origin_and_subprotocol_and_relays_bytes(self):
        s, key, status, headers, rest = self.ws_handshake()
        try:
            self.assertEqual(status, 101)
            self.assertEqual(headers["sec-websocket-accept"], accept_for(key))
            # Upstream (like ircd) omitted the subprotocol; the gateway selects the offered irc.
            self.assertEqual(headers["sec-websocket-protocol"], "irc")
            req = self.upstream.requests[-1]
            self.assertEqual(req["headers"]["origin"], "https://chat.example")
            self.assertEqual(req["headers"]["sec-websocket-protocol"], "irc")
            self.assertEqual(req["headers"]["sec-websocket-key"], key)
            self.assertEqual(req["headers"]["host"], f"127.0.0.1:{self.upstream.port}")
            # Masked client text frame "PING :x" passes through untouched (echo upstream).
            payload = b"PING :x"
            mask = os.urandom(4)
            frame = bytes([0x81, 0x80 | len(payload)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            s.sendall(frame)
            got = rest
            while len(got) < len(frame):
                got += s.recv(4096)
            self.assertEqual(got, frame)
        finally:
            s.close()

    def test_upstream_protocol_is_kept(self):
        up = FakeWsUpstream(protocol="irc")
        try:
            gw = self.start_gateway(upstream=up)
            s, _, status, headers, _ = self.ws_handshake(server=gw, protocol="text.ircv3.net, irc")
            s.close()
            self.assertEqual(status, 101)
            self.assertEqual(headers["sec-websocket-protocol"], "irc")
            self.assertEqual(up.requests[-1]["headers"]["sec-websocket-protocol"], "text.ircv3.net, irc")
        finally:
            up.close()

    def test_bytes_sent_with_the_101_are_relayed(self):
        up = FakeWsUpstream(banner=b"\x81\x05hello")
        try:
            gw = self.start_gateway(upstream=up)
            s, _, status, _, rest = self.ws_handshake(server=gw)
            while len(rest) < 7:
                rest += s.recv(4096)
            s.close()
            self.assertEqual(status, 101)
            self.assertEqual(rest, b"\x81\x05hello")
        finally:
            up.close()

    def test_no_origin_is_not_invented(self):
        s, _, status, _, _ = self.ws_handshake(origin=None)
        s.close()
        self.assertEqual(status, 101)
        self.assertNotIn("origin", self.upstream.requests[-1]["headers"])

    def test_upstream_refusal_and_bad_accept(self):
        up = FakeWsUpstream(status=403)
        bad = FakeWsUpstream(bad_accept=True)
        unoffered = FakeWsUpstream(protocol="chat")
        try:
            s, _, status, _, _ = self.ws_handshake(server=self.start_gateway(upstream=up))
            s.close()
            self.assertEqual(status, 403)
            s, _, status, _, _ = self.ws_handshake(server=self.start_gateway(upstream=bad))
            s.close()
            self.assertEqual(status, 502)
            s, _, status, _, _ = self.ws_handshake(server=self.start_gateway(upstream=unoffered))
            s.close()
            self.assertEqual(status, 502)
        finally:
            up.close()
            bad.close()
            unoffered.close()

    def test_upstream_down(self):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))

        class Dead:
            port = sock.getsockname()[1]

        sock.close()
        s, _, status, _, _ = self.ws_handshake(server=self.start_gateway(upstream=Dead))
        s.close()
        self.assertEqual(status, 502)

    def test_requires_upgrade(self):
        r, _ = self.get("/irc")
        self.assertEqual(r.status, 426)

    def test_origin_allowlist(self):
        gw = self.start_gateway(allowed_origins=["https://ok.example"])
        s, _, status, _, _ = self.ws_handshake(server=gw, origin="https://evil.example")
        s.close()
        self.assertEqual(status, 403)
        s, _, status, _, _ = self.ws_handshake(server=gw, origin="https://ok.example")
        s.close()
        self.assertEqual(status, 101)


class ConfigTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.public = make_public(self.tmp)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_plain_upstream_needs_explicit_flag(self):
        with self.assertRaises(gateway.ConfigError):
            gateway.build_settings(public_dir=self.public, irc_upstream="ws://127.0.0.1:1/")
        s = gateway.build_settings(public_dir=self.public, irc_upstream="ws://127.0.0.1:1/", allow_plain_upstream=True)
        self.assertIsNone(s.irc_ssl)

    def test_wss_upstream_verifies_by_default(self):
        s = gateway.build_settings(public_dir=self.public, irc_upstream="wss://irc.example:7668/")
        self.assertEqual(s.irc_ssl.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(s.irc_ssl.check_hostname)
        self.assertEqual(s.irc_upstream.port, 7668)

    def test_bad_upstreams(self):
        for url in ["http://x/", "wss://", "irc://x"]:
            with self.subTest(url=url), self.assertRaises(gateway.ConfigError):
                gateway.build_settings(public_dir=self.public, irc_upstream=url)
        with self.assertRaises(gateway.ConfigError):
            gateway.build_settings(public_dir=self.public, irc_upstream="wss://x/", api_upstream="ftp://x")
        with self.assertRaises(gateway.ConfigError):
            gateway.build_settings(public_dir=os.path.join(self.tmp, "missing"), irc_upstream="wss://x/")
        with self.assertRaises(gateway.ConfigError):
            gateway.build_settings(public_dir=self.public, irc_upstream="wss://x/", max_body=-1)

    def test_plain_http_only_on_loopback(self):
        gateway.check_listen("127.0.0.1", tls=False, insecure_public=False)
        gateway.check_listen("::1", tls=False, insecure_public=False)
        gateway.check_listen("localhost", tls=False, insecure_public=False)
        with self.assertRaises(gateway.ConfigError):
            gateway.check_listen("0.0.0.0", tls=False, insecure_public=False)
        with self.assertRaises(gateway.ConfigError):
            gateway.check_listen("chat.example", tls=False, insecure_public=False)
        gateway.check_listen("0.0.0.0", tls=True, insecure_public=False)
        gateway.check_listen("0.0.0.0", tls=False, insecure_public=True)

    def test_cli_rejects_bad_config(self):
        self.assertEqual(gateway.main(["--irc-upstream", "ws://127.0.0.1:1/", "--public", self.public]), 2)
        self.assertEqual(
            gateway.main(["--irc-upstream", "wss://127.0.0.1:1/", "--public", self.public, "--listen", "0.0.0.0:0"]), 2
        )
        self.assertEqual(
            gateway.main(["--irc-upstream", "wss://127.0.0.1:1/", "--public", self.public, "--tls-cert", "x.pem"]), 2
        )

    def test_parse_listen_and_upstream(self):
        self.assertEqual(gateway.parse_listen("127.0.0.1:0"), ("127.0.0.1", 0))
        self.assertEqual(gateway.parse_listen("[::1]:8080"), ("::1", 8080))
        with self.assertRaises(gateway.ConfigError):
            gateway.parse_listen("nope")
        up = gateway.parse_upstream("wss://irc.example/path?x=1", ("wss",))
        self.assertEqual((up.host, up.port, up.path, up.host_header), ("irc.example", 443, "/path?x=1", "irc.example"))
        self.assertEqual(gateway.parse_upstream("ws://[::1]:7667", ("ws",)).host_header, "[::1]:7667")


@unittest.skipUnless(have_openssl(), "openssl binary not available")
class TlsTests(GatewayTestCase):
    def setUp(self):
        super().setUp()
        self.cert, self.key = mint_cert(self.tmp, "server")
        self.other_cert, _ = mint_cert(self.tmp, "other")

    def server_ctx(self):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(self.cert, self.key)
        return ctx

    def test_gateway_terminates_tls(self):
        gw = self.start_gateway(tls=(self.cert, self.key))
        ctx = gateway.client_tls_context(self.cert)
        c = http.client.HTTPSConnection("localhost", gw.server_address[1], timeout=5, context=ctx)
        c.request("GET", "/")
        r = c.getresponse()
        r.read()
        c.close()
        self.assertEqual(r.status, 200)
        csp = r.getheader("Content-Security-Policy")
        self.assertNotIn("ws://", csp)  # TLS gateway never allows plain ws in CSP
        self.assertTrue(gw.url.startswith("https://"))

    def test_wss_upstream_verified_against_ca(self):
        up = FakeWsUpstream(ssl_context=self.server_ctx())
        try:
            gw = self.start_gateway(upstream=up, wss=True, irc_ca=self.cert, irc_tls_name="localhost")
            s, _, status, _, _ = self.ws_handshake(server=gw)
            s.close()
            self.assertEqual(status, 101)
            self.assertEqual(up.requests[-1]["headers"]["origin"], "https://chat.example")
        finally:
            up.close()

    def test_wss_upstream_wrong_ca_refused(self):
        up = FakeWsUpstream(ssl_context=self.server_ctx())
        try:
            gw = self.start_gateway(upstream=up, wss=True, irc_ca=self.other_cert, irc_tls_name="localhost")
            s, _, status, _, _ = self.ws_handshake(server=gw)
            s.close()
            self.assertEqual(status, 502)
            self.assertEqual(up.requests, [])
        finally:
            up.close()

    def test_wss_upstream_wrong_name_refused(self):
        up = FakeWsUpstream(ssl_context=self.server_ctx())
        try:
            gw = self.start_gateway(upstream=up, wss=True, irc_ca=self.cert, irc_tls_name="not-the-name.example")
            s, _, status, _, _ = self.ws_handshake(server=gw)
            s.close()
            self.assertEqual(status, 502)
        finally:
            up.close()


if __name__ == "__main__":
    unittest.main()
