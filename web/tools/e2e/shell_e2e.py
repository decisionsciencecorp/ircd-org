#!/usr/bin/env python3
"""Browser end-to-end test for the ircd-chat shell (Playwright, sync API).

Local mode (default) starts everything in a temp dir on ephemeral ports:

    IRCD_BIN=/path/to/ircd python3 tools/e2e/shell_e2e.py --shots e2e-shots

  * dsc-ircd with a plaintext IRC listener (for seeding), a WSS listener, and a
    plain WS listener; a self-signed cert from `ircd gen-cert`;
    [security] require_tls_for_auth = true; history and event_log enabled;
    raised flood limits; two lab accounts with random passwords.
  * the gateway with TLS in front of the WSS listener, with ircd
    [websocket] allowed_origins set to the gateway origin.
  * two more gateways for the negative checks: HTTPS -> plain WS ircd
    (ircd must refuse SASL), and plain HTTP with allowInsecure=false (the
    client must refuse to send credentials).

Remote mode runs the same user flow against a deployed preview:

    CHAT_E2E_USER_A=... CHAT_E2E_PASS_A=... CHAT_E2E_USER_B=... CHAT_E2E_PASS_B=... \\
        python3 tools/e2e/shell_e2e.py --url https://chat-preview.example --shots shots

  It uses a unique channel instead of #general and skips seeding and the
  plaintext checks.

Needs: pip install playwright && python3 -m playwright install chromium
"""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import traceback
from contextlib import contextmanager

from playwright.sync_api import Page, expect, sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
GATEWAY = os.path.join(ROOT, "gateway", "gateway.py")
SEED_COUNT = 70  # more than one CHATHISTORY page (50)
TIMEOUT_MS = 20_000

expect.set_options(timeout=TIMEOUT_MS)


def log(msg):
    print(f"[e2e] {msg}", flush=True)


def nick_for(account):
    """Same rule as core/text.js sanitizeNick."""
    n = re.sub(r"[^A-Za-z0-9_-]", "_", account)[:30]
    return n or "user"


# --------------------------------------------------------------------------- processes


class Stack:
    """ircd + gateways in a temp dir. Always cleaned up by close()."""

    def __init__(self, ircd_bin, keep=False):
        self.ircd_bin = ircd_bin
        self.keep = keep
        self.procs = []
        self.logs = {}
        self.tmp = tempfile.mkdtemp(prefix="ircd-chat-e2e-")
        self.accounts = {
            "alice": secrets.token_urlsafe(18),
            "bob": secrets.token_urlsafe(18),
        }

    @staticmethod
    def free_port():
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        return port

    @staticmethod
    def wait_port(port, what, proc=None, timeout=30):
        end = time.time() + timeout
        while time.time() < end:
            if proc is not None and proc.poll() is not None:
                raise RuntimeError(f"{what} exited early with {proc.returncode}")
            try:
                socket.create_connection(("127.0.0.1", port), timeout=1).close()
                return
            except OSError:
                time.sleep(0.1)
        raise RuntimeError(f"{what} did not open port {port}")

    def spawn(self, name, argv):
        path = os.path.join(self.tmp, f"{name}.log")
        fh = open(path, "ab")
        proc = subprocess.Popen(argv, stdout=fh, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        fh.close()
        self.procs.append((name, proc))
        self.logs[name] = path
        return proc

    def start(self):
        os.umask(0o077)
        certs = os.path.join(self.tmp, "certs")
        data = os.path.join(self.tmp, "data")
        os.makedirs(data)
        subprocess.run(
            [self.ircd_bin, "gen-cert", "--out", certs, "--cn", "localhost"],
            check=True,
            stdout=subprocess.DEVNULL,
        )
        self.cert = os.path.join(certs, "cert.pem")
        self.key = os.path.join(certs, "key.pem")

        self.irc_port = self.free_port()
        self.wss_port = self.free_port()
        self.ws_port = self.free_port()
        self.gw_port = self.free_port()
        self.gw_plainws_port = self.free_port()
        self.gw_http_port = self.free_port()
        self.url = f"https://127.0.0.1:{self.gw_port}"
        self.url_plainws = f"https://127.0.0.1:{self.gw_plainws_port}"
        self.url_http = f"http://127.0.0.1:{self.gw_http_port}"

        q = json.dumps  # TOML basic strings accept JSON string escapes
        accounts = "\n".join(
            f"[[accounts]]\nname = {q(name)}\npassword = {q(pw)}\n" for name, pw in self.accounts.items()
        )
        origins = ", ".join(q(o) for o in (self.url, self.url_plainws, self.url_http))
        config = f"""
[server]
name = "e2e.chat.local"

[[listen]]
bind = "127.0.0.1:{self.irc_port}"
tls = false

[[listen]]
bind = "127.0.0.1:{self.wss_port}"
websocket = true
tls = true
cert = {q(self.cert)}
key = {q(self.key)}

[[listen]]
bind = "127.0.0.1:{self.ws_port}"
websocket = true
tls = false

[history]
enabled = true
path = {q(os.path.join(data, "history.sqlite3"))}
max_per_channel = 2000
auto_replay_on_join = 50

[event_log]
enabled = true
path = {q(os.path.join(data, "events.ndjson"))}

{accounts}
[limits]
max_clients = 128
max_clients_per_ip = 64
flood_lines_per_window = 1000
flood_window_secs = 10

[security]
require_tls_for_auth = true

[websocket]
allowed_origins = [{origins}]
allow_missing_origin = true
require_irc_subprotocol = true
"""
        cfg_path = os.path.join(self.tmp, "ircd.toml")
        with open(cfg_path, "w") as f:
            f.write(config)
        os.chmod(cfg_path, 0o600)

        ircd = self.spawn("ircd", [self.ircd_bin, "--config", cfg_path])
        for port in (self.irc_port, self.wss_port, self.ws_port):
            self.wait_port(port, "ircd", ircd)

        py = sys.executable
        common = ["--workspace", "E2E chat", "--default-channel", "#general"]
        gw = self.spawn("gateway", [
            py, GATEWAY, "--listen", f"127.0.0.1:{self.gw_port}",
            "--tls-cert", self.cert, "--tls-key", self.key,
            "--irc-upstream", f"wss://127.0.0.1:{self.wss_port}/",
            "--irc-ca", self.cert, "--irc-tls-name", "localhost", *common,
        ])
        gw2 = self.spawn("gateway-plain-ws", [
            py, GATEWAY, "--listen", f"127.0.0.1:{self.gw_plainws_port}",
            "--tls-cert", self.cert, "--tls-key", self.key,
            "--irc-upstream", f"ws://127.0.0.1:{self.ws_port}/", "--allow-plain-upstream", *common,
        ])
        gw3 = self.spawn("gateway-http", [
            py, GATEWAY, "--listen", f"127.0.0.1:{self.gw_http_port}",
            "--irc-upstream", f"wss://127.0.0.1:{self.wss_port}/",
            "--irc-ca", self.cert, "--irc-tls-name", "localhost", *common,
        ])
        self.wait_port(self.gw_port, "gateway", gw)
        self.wait_port(self.gw_plainws_port, "gateway-plain-ws", gw2)
        self.wait_port(self.gw_http_port, "gateway-http", gw3)
        log(f"ircd and gateways up in {self.tmp}")

    def seed(self, channel, count):
        """Post `count` messages from a plaintext IRC client (no SASL needed)."""
        s = socket.create_connection(("127.0.0.1", self.irc_port), timeout=15)
        f = s.makefile("rb")

        def send(line):
            s.sendall((line + "\r\n").encode())

        def wait(pred, what):
            end = time.time() + 15
            while time.time() < end:
                raw = f.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", "replace").rstrip("\r\n")
                if line.startswith("PING "):
                    send("PONG " + line[5:])
                    continue
                if pred(line):
                    return line
            raise RuntimeError(f"seeder: timed out waiting for {what}")

        send("NICK seeder")
        send("USER seeder 0 * :seeder")
        wait(lambda l: " 001 " in l, "welcome")
        send(f"JOIN {channel}")
        wait(lambda l: " 366 " in l, "join")
        for i in range(1, count + 1):
            send(f"PRIVMSG {channel} :seed message {i:03d}")
        send("PING :seeded")
        wait(lambda l: "PONG" in l and "seeded" in l, "pong")
        send("QUIT :seeded")
        s.close()
        log(f"seeded {count} messages into {channel}")

    def dump_logs(self):
        for name, path in self.logs.items():
            try:
                with open(path, "rb") as fh:
                    tail = fh.read()[-4000:].decode("utf-8", "replace")
            except OSError:
                continue
            print(f"---- {name} log (tail)\n{tail}", file=sys.stderr)

    def close(self):
        for name, proc in reversed(self.procs):
            if proc.poll() is None:
                proc.terminate()
        for name, proc in reversed(self.procs):
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        if self.keep:
            log(f"kept {self.tmp}")
        else:
            shutil.rmtree(self.tmp, ignore_errors=True)


# --------------------------------------------------------------------------- browser helpers


class ErrorWatch:
    """Collect page errors and console errors; allow them inside expected-failure blocks."""

    def __init__(self):
        self.errors = []
        self.suppressed = 0

    def attach(self, page: Page, label: str):
        page.on("pageerror", lambda exc: self.record(label, f"pageerror: {exc}"))
        page.on("console", lambda m: m.type == "error" and self.record(label, f"console: {m.text}"))

    def record(self, label, text):
        # Playwright ignore_https_errors covers page loads, not the service
        # worker script fetch. Local lab certs are self-signed, so Chromium
        # logs this even though registration is caught and non-fatal.
        if "SSL certificate error occurred when fetching the script" in text:
            log(f"(lab SW cert) {label} {text}")
            return
        if self.suppressed:
            log(f"(expected) {label} {text}")
            return
        self.errors.append(f"{label}: {text}")

    @contextmanager
    def expected(self):
        self.suppressed += 1
        try:
            yield
        finally:
            self.suppressed -= 1

    def check(self):
        if self.errors:
            raise AssertionError("browser errors:\n  " + "\n  ".join(self.errors))


def tid(page, name):
    return page.get_by_test_id(name)


def message(page, text):
    return page.locator('[data-testid="message-text"]').filter(has_text=text)


def channel_item(page, name):
    return page.locator(f'[data-testid="channel-item"][data-channel="{name}"]')


def type_slowly(locator, text):
    fn = getattr(locator, "press_sequentially", None) or locator.type
    fn(text)


def sign_in(page, base, account, password):
    page.goto(base + "/")
    expect(tid(page, "login-form")).to_be_visible()
    tid(page, "login-account").fill(account)
    tid(page, "login-password").fill(password)
    tid(page, "login-submit").click()


def sign_in_ok(page, base, account, password, channel):
    sign_in(page, base, account, password)
    expect(tid(page, "app-shell")).to_be_visible()
    expect(tid(page, "self-user")).to_have_text(nick_for(account))
    if channel:
        expect(channel_item(page, channel)).to_be_visible()


def open_channel(page, name):
    channel_item(page, name).click()
    expect(tid(page, "conversation-title")).to_have_text(name)


def send(page, text):
    box = tid(page, "composer-input")
    box.fill(text)
    box.press("Enter")
    expect(box).to_have_value("")


def shot(page, shots, name):
    if shots:
        path = os.path.join(shots, name)
        page.screenshot(path=path, full_page=False)
        log(f"screenshot {path}")


def assert_no_horizontal_overflow(page, where):
    over = page.evaluate(
        "() => ({sw: document.documentElement.scrollWidth, bw: document.body.scrollWidth, w: window.innerWidth})"
    )
    if over["sw"] > over["w"] or over["bw"] > over["w"]:
        raise AssertionError(f"horizontal overflow at {where}: {over}")


def join_via_browse(page, channel):
    tid(page, "browse-channels").click()
    dlg = tid(page, "browse-dialog")
    expect(dlg).to_be_visible()
    tid(page, "browse-filter").fill(channel.lstrip("#"))
    item = page.locator(f'[data-testid="browse-item"][data-channel="{channel}"]')
    expect(item).to_be_visible()
    item.get_by_test_id("browse-join").click()
    expect(dlg).to_be_hidden()
    expect(tid(page, "conversation-title")).to_have_text(channel)


def create_channel(page, name, private):
    tid(page, "create-channel").click()
    expect(tid(page, "create-dialog")).to_be_visible()
    tid(page, "create-name").fill(name)
    if private:
        tid(page, "create-private").check()
    tid(page, "create-submit").click()
    full = "#" + name.lstrip("#")
    expect(tid(page, "conversation-title")).to_have_text(full)
    return full


def set_away(page, message_text):
    tid(page, "user-menu-button").click()
    expect(tid(page, "user-menu")).to_be_visible()
    if message_text is not None:
        tid(page, "away-message").fill(message_text)
    tid(page, "away-toggle").click()


# --------------------------------------------------------------------------- the flow


def run_flow(pw, args, stack, watch):
    remote = bool(args.url)
    base = args.url.rstrip("/") if remote else stack.url
    if remote:
        user_a, pass_a = os.environ["CHAT_E2E_USER_A"], os.environ["CHAT_E2E_PASS_A"]
        user_b, pass_b = os.environ["CHAT_E2E_USER_B"], os.environ["CHAT_E2E_PASS_B"]
    else:
        user_a, pass_a = "alice", stack.accounts["alice"]
        user_b, pass_b = "bob", stack.accounts["bob"]
    nick_a, nick_b = nick_for(user_a), nick_for(user_b)
    nonce = secrets.token_hex(3)
    shots = args.shots
    if shots:
        os.makedirs(shots, exist_ok=True)

    browser = pw.chromium.launch(headless=not args.headed)
    desktop = {"width": 1280, "height": 800}
    ctx_a = browser.new_context(ignore_https_errors=True, viewport=desktop)
    ctx_b = browser.new_context(ignore_https_errors=True, viewport=desktop)
    a = ctx_a.new_page()
    b = ctx_b.new_page()
    watch.attach(a, "alice")
    watch.attach(b, "bob")
    pages = {"alice": a, "bob": b}

    try:
        # ---- login screen and a wrong password
        a.goto(base + "/")
        expect(tid(a, "login-form")).to_be_visible()
        shot(a, shots, "login-1280x800.png")
        with watch.expected():
            sign_in(a, base, user_a, pass_a + "-wrong")
            expect(tid(a, "login-error")).to_contain_text("Sign-in failed")
            expect(tid(a, "app-shell")).to_be_hidden()
        log("wrong password refused")

        mobile_ctx = browser.new_context(ignore_https_errors=True, viewport={"width": 390, "height": 844})
        m = mobile_ctx.new_page()
        watch.attach(m, "mobile")
        m.goto(base + "/")
        expect(tid(m, "login-form")).to_be_visible()
        assert_no_horizontal_overflow(m, "login 390")
        shot(m, shots, "login-390x844.png")
        mobile_ctx.close()

        # ---- seed history (local) before anyone joins
        main = "#general" if not remote else f"#e2e-{nonce}"
        if not remote:
            stack.seed(main, SEED_COUNT)

        # ---- sign in both
        sign_in_ok(a, base, user_a, pass_a, "#general" if not remote else None)
        sign_in_ok(b, base, user_b, pass_b, "#general" if not remote else None)
        log("both signed in")
        if remote:
            create_channel(a, main, private=False)
            join_via_browse(b, main)
        else:
            open_channel(a, main)
            open_channel(b, main)
            expect(message(a, f"seed message {SEED_COUNT:03d}")).to_be_visible()
        expect(a.locator(f'[data-testid="member-item"][data-nick="{nick_b}"]')).to_be_visible()

        # ---- exchange messages
        hello = f"hello from alice {nonce}"
        send(a, hello)
        expect(message(b, hello)).to_be_visible()
        mine = a.locator('[data-testid="message"]').filter(has_text=hello)
        expect(mine).to_have_count(1)
        expect(mine).to_have_attribute("data-pending", "false")
        expect(mine).to_have_attribute("data-failed", "false")
        reply = f"hi alice, bob here {nonce} https://example.com/docs?x=1"
        send(b, reply)
        expect(message(a, reply)).to_be_visible()
        link = message(a, reply).get_by_test_id("message-link")
        expect(link).to_have_attribute("rel", "noopener noreferrer")
        expect(link).to_have_attribute("href", "https://example.com/docs?x=1")
        log("messages exchanged")

        # ---- @mention with the suggestion list
        box = tid(b, "composer-input")
        box.fill("")
        box.click()
        typed = "@" + nick_a[:2]
        type_slowly(box, typed)
        suggestions = tid(b, "mention-suggestions")
        expect(suggestions).to_be_visible()
        expect(b.locator(f'[data-testid="mention-option"][data-nick="{nick_a}"]')).to_be_visible()
        box.press("Escape")
        expect(suggestions).to_be_hidden()
        box.press("Backspace")
        type_slowly(box, typed[-1])  # typing again reopens the list
        expect(suggestions).to_be_visible()
        options = b.locator('[data-testid="mention-option"]').evaluate_all("els => els.map(e => e.dataset.nick)")
        for _ in range(options.index(nick_a)):
            box.press("ArrowDown")
        expect(b.locator(f'[data-testid="mention-option"][data-nick="{nick_a}"]')).to_have_attribute("aria-selected", "true")
        box.press("Enter")
        expect(box).to_have_value(f"@{nick_a} ")
        type_slowly(box, f"ping {nonce}")
        box.press("Enter")
        mention_text = f"ping {nonce}"
        expect(message(a, mention_text)).to_be_visible()
        expect(message(a, mention_text).get_by_test_id("mention-self")).to_have_text(f"@{nick_a}")
        expect(message(b, mention_text).get_by_test_id("mention")).to_have_text(f"@{nick_a}")
        log("mention delivered and highlighted")

        shot(a, shots, "channel-1280x800.png")

        # ---- private channel + invite
        priv = create_channel(a, f"priv-{nonce}", private=True)
        expect(tid(a, "lock-icon")).to_be_visible()
        tid(a, "invite-button").click()
        expect(tid(a, "invite-dialog")).to_be_visible()
        tid(a, "invite-nick").fill(nick_b)
        tid(a, "invite-submit").click()
        expect(message(a, f"Invited {nick_b} to {priv}")).to_be_visible()
        notice = b.locator(f'[data-testid="invite-notice"][data-channel="{priv}"]')
        expect(notice).to_be_visible()
        notice.get_by_test_id("invite-accept").click()
        expect(tid(b, "conversation-title")).to_have_text(priv)
        expect(channel_item(b, priv)).to_have_attribute("data-private", "true")
        expect(tid(b, "lock-icon")).to_be_visible()
        secret = f"private hello {nonce}"
        send(b, secret)
        expect(message(a, secret)).to_be_visible()
        log("private channel and invite ok")

        # ---- DM from the member list
        open_channel(a, main)
        if tid(a, "member-panel").is_hidden():
            tid(a, "member-count").click()
        a.locator(f'[data-testid="member-item"][data-nick="{nick_b}"]').click()
        expect(tid(a, "conversation-title")).to_have_text(nick_b)
        dm_text = f"direct {nonce}"
        send(a, dm_text)
        dm_item = b.locator(f'[data-testid="dm-item"][data-nick="{nick_a}"]')
        expect(dm_item).to_be_visible()
        dm_item.click()
        expect(message(b, dm_text)).to_be_visible()
        send(b, f"direct reply {nonce}")
        expect(message(a, f"direct reply {nonce}")).to_be_visible()
        # DM to someone who is not online.
        ghost = f"nobody{nonce}"
        tid(a, "new-dm").click()
        tid(a, "dm-nick").fill(ghost)
        tid(a, "dm-submit").click()
        expect(tid(a, "conversation-title")).to_have_text(ghost)
        send(a, "anyone there?")
        expect(message(a, f"{ghost} is not online")).to_be_visible()
        log("DMs ok")

        # ---- away
        open_channel(b, main)
        if tid(b, "member-panel").is_hidden():
            tid(b, "member-count").click()
        set_away(a, "lunch")
        expect(tid(a, "self-presence")).to_have_attribute("data-away", "true")
        expect(tid(a, "self-status")).to_have_text("lunch")
        expect(b.locator(f'[data-testid="member-item"][data-nick="{nick_a}"]')).to_have_attribute("data-away", "true")
        expect(b.locator(f'[data-testid="dm-item"][data-nick="{nick_a}"]')).to_have_attribute("data-away", "true")
        set_away(a, None)
        expect(tid(a, "self-presence")).to_have_attribute("data-away", "false")
        expect(b.locator(f'[data-testid="member-item"][data-nick="{nick_a}"]')).to_have_attribute("data-away", "false")
        log("away ok")

        # ---- leave the private channel (before the reload: a +i channel needs a
        # fresh invite to rejoin, so bob leaves it too)
        open_channel(a, priv)
        tid(a, "leave-channel").click()
        expect(channel_item(a, priv)).to_have_count(0)
        open_channel(b, priv)
        expect(b.locator(f'[data-testid="member-item"][data-nick="{nick_a}"]')).to_have_count(0)
        tid(b, "leave-channel").click()
        expect(channel_item(b, priv)).to_have_count(0)
        log("leave ok")

        # ---- mobile layout
        open_channel(a, main)
        a.set_viewport_size({"width": 390, "height": 844})
        # The open conversation stays on screen as a full-screen sheet.
        expect(tid(a, "conv-back")).to_be_visible()
        expect(tid(a, "bottom-nav")).to_be_hidden()
        expect(tid(a, "member-panel")).to_be_hidden()
        assert_no_horizontal_overflow(a, "channel 390")
        a.wait_for_timeout(300)  # sheet slide-in
        shot(a, shots, "channel-390x844.png")
        # Back: the Home list with the bottom nav.
        tid(a, "conv-back").click()
        expect(tid(a, "bottom-nav")).to_be_visible()
        expect(tid(a, "nav-drawer")).to_be_visible()
        expect(tid(a, "bnav-home")).to_have_attribute("aria-current", "page")
        assert_no_horizontal_overflow(a, "home list 390")
        shot(a, shots, "home-390x844.png")
        tid(a, "bnav-dms").click()
        expect(tid(a, "dm-list")).to_be_visible()
        expect(tid(a, "channel-list")).to_be_hidden()
        tid(a, "bnav-home").click()
        channel_item(a, main).click()
        expect(tid(a, "conversation-title")).to_have_text(main)
        expect(tid(a, "bottom-nav")).to_be_hidden()
        # Members: a sheet over the conversation, with back.
        tid(a, "member-count").click()
        expect(tid(a, "member-panel")).to_be_visible()
        assert_no_horizontal_overflow(a, "members 390")
        tid(a, "members-back").click()
        expect(tid(a, "member-panel")).to_be_hidden()
        expect(tid(a, "conversation-title")).to_be_visible()
        # The browser back button closes the conversation sheet too.
        a.go_back()
        expect(tid(a, "bottom-nav")).to_be_visible()
        channel_item(a, main).click()
        expect(tid(a, "conversation-title")).to_have_text(main)
        # PWA: manifest linked, service worker registered (shell cache only).
        expect(a.locator('link[rel="manifest"]')).to_have_attribute("href", "/manifest.webmanifest")
        # (Registration itself can be refused under a self-signed lab cert, so check the files.)
        for path in ("/manifest.webmanifest", "/sw.js", "/icons/icon-192.png"):
            status = a.evaluate("(p) => fetch(p).then((r) => r.status)", path)
            if status != 200:
                raise AssertionError(f"{path}: HTTP {status}")
        a.set_viewport_size(desktop)
        log("mobile layout ok")

        # ---- reload: back to login, then history after signing in again
        b.reload()
        expect(tid(b, "login-form")).to_be_visible()
        expect(tid(b, "app-shell")).to_be_hidden()
        stored = b.evaluate("() => JSON.stringify(Object.entries(localStorage))")
        if pass_b in stored:
            raise AssertionError("password found in localStorage")
        sign_in_ok(b, base, user_b, pass_b, main)
        open_channel(b, main)
        expect(message(b, hello)).to_be_visible()
        expect(message(b, reply)).to_be_visible()
        log("history after reload ok")

        # ---- page older history (local: seeded > 50)
        if not remote:
            expect(message(b, "seed message 001")).to_have_count(0)
            b.evaluate(
                """() => { const l = document.querySelector('[data-testid="message-list"]');
                           l.scrollTop = 0; l.dispatchEvent(new Event('scroll')); }"""
            )
            older = tid(b, "load-older")
            try:
                expect(message(b, "seed message 001")).to_have_count(1, timeout=5000)
            except AssertionError:
                if older.count():
                    older.click()
                expect(message(b, "seed message 001")).to_have_count(1)
            expect(tid(b, "history-start")).to_be_attached()
            kept = b.evaluate("() => document.querySelector('[data-testid=\"message-list\"]').scrollTop")
            if kept < 50:
                raise AssertionError(f"scroll position not preserved after prepend (scrollTop={kept})")
            texts = b.locator('[data-testid="message-text"]').filter(has_text="seed message").all_inner_texts()
            nums = [int(t.rsplit(" ", 1)[1]) for t in texts]
            if nums != sorted(nums) or len(nums) != SEED_COUNT:
                raise AssertionError(f"seed history out of order or incomplete: {nums[:5]}... ({len(nums)})")
            log("older history paged in order")

        # ---- remote: leave the test channel so the deployment stays tidy
        if remote:
            for p in (a, b):
                open_channel(p, main)
                tid(p, "leave-channel").click()
                expect(channel_item(p, main)).to_have_count(0)
            log("left the test channel")

        # ---- negative checks against plaintext paths (local only)
        if not remote:
            c_ctx = browser.new_context(ignore_https_errors=True, viewport=desktop)
            c = c_ctx.new_page()
            watch.attach(c, "plain")
            sockets = []
            c.on("websocket", lambda ws: sockets.append(ws.url))
            with watch.expected():
                # HTTPS page, but the gateway talks plain WS to ircd: ircd refuses SASL.
                sign_in(c, stack.url_plainws, "alice", stack.accounts["alice"])
                expect(tid(c, "login-error")).to_contain_text("Sign-in failed")
                expect(tid(c, "app-shell")).to_be_hidden()
            if not sockets:
                raise AssertionError("expected a WebSocket attempt through the plain-WS gateway")
            log("ircd refused SASL over plaintext WebSocket")
            sockets.clear()
            with watch.expected():
                # Plain HTTP page with allowInsecure=false: the client refuses up front.
                sign_in(c, stack.url_http, "alice", stack.accounts["alice"])
                expect(tid(c, "login-error")).to_contain_text("not using an encrypted connection")
            if sockets:
                raise AssertionError(f"client opened a WebSocket over plain HTTP: {sockets}")
            log("client refused credentials over ws:")
            c_ctx.close()

        watch.check()
        log("PASS")
    except Exception:
        for name, p in pages.items():
            try:
                if shots:
                    p.screenshot(path=os.path.join(shots, f"FAIL-{name}.png"))
            except Exception:  # noqa: BLE001 - best effort
                pass
        raise
    finally:
        browser.close()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", help="run against a deployed preview instead of a local stack")
    ap.add_argument("--shots", default="e2e-shots", help="screenshot directory (default: e2e-shots)")
    ap.add_argument("--headed", action="store_true", help="show the browser")
    ap.add_argument("--keep", action="store_true", help="keep the temp dir (also KEEP_TMP=1)")
    args = ap.parse_args()

    stack = None
    if args.url:
        missing = [k for k in ("CHAT_E2E_USER_A", "CHAT_E2E_PASS_A", "CHAT_E2E_USER_B", "CHAT_E2E_PASS_B") if not os.environ.get(k)]
        if missing:
            print(f"--url needs env vars: {', '.join(missing)}", file=sys.stderr)
            return 2
    else:
        ircd_bin = os.environ.get("IRCD_BIN")
        if not ircd_bin or not os.access(ircd_bin, os.X_OK):
            print("set IRCD_BIN to an executable dsc-ircd binary (or pass --url)", file=sys.stderr)
            return 2
        stack = Stack(ircd_bin, keep=args.keep or os.environ.get("KEEP_TMP") == "1")

    def on_term(_sig, _frm):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, on_term)
    watch = ErrorWatch()
    ok = False
    try:
        if stack:
            stack.start()
        with sync_playwright() as pw:
            run_flow(pw, args, stack, watch)
        ok = True
    except KeyboardInterrupt:
        log("interrupted")
    except Exception:  # noqa: BLE001 - report and fail
        traceback.print_exc()
        if stack:
            stack.dump_logs()
    finally:
        if stack:
            stack.close()
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
