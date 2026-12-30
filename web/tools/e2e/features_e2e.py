#!/usr/bin/env python3
"""Browser end-to-end test for slices 5-9 (sidecar features), Playwright sync API.

Local mode (default) starts dsc-ircd in org mode, the toight-sidecar sidecar, and
the gateway with --api-upstream, in a temp dir on ephemeral ports:

    IRCD_BIN=/path/to/ircd TOIGHT_SIDECAR_BIN=/path/to/toight-sidecar \\
        python3 tools/e2e/features_e2e.py --shots e2e-shots

  * ircd: [org] enabled, history and event_log on, a plaintext listener (for
    the SASL seeder) and a WSS listener, raised flood limits, accounts
    alice/bob/carol with random passwords.
  * sidecar: `toight-sidecar --config FILE` with accounts_file = the ircd
    config, poll_ms = 50, and a small max_upload_bytes for the 413 check.
  * gateway: TLS in front of the WSS listener, --api-upstream to the sidecar.

Remote mode runs against a deployed preview that has the sidecar:

    CHAT_E2E_USER_A=... CHAT_E2E_PASS_A=... CHAT_E2E_USER_B=... CHAT_E2E_PASS_B=... \\
    CHAT_E2E_USER_C=... CHAT_E2E_PASS_C=... \\
        python3 tools/e2e/features_e2e.py --url https://chat-preview.example --shots shots

  It uses unique channel names and message text, so reruns on a persistent
  server work. Checks that need the local stack (seeded deep history, the
  413 limit) are skipped and say so.

  --only 5,6   run only those slices (setup always runs)

Prints "[e2e] slice N PASS" per slice and "[e2e] PASS" at the end; exits
nonzero on any failure or unexpected browser error.

Needs: pip install playwright && python3 -m playwright install chromium
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import secrets
import signal
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
import traceback
import zlib
import struct

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from playwright.sync_api import Page, expect, sync_playwright  # noqa: E402

from shell_e2e import (  # noqa: E402
    GATEWAY,
    ErrorWatch,
    Stack,
    assert_no_horizontal_overflow,
    channel_item,
    create_channel,
    join_via_browse,
    log,
    nick_for,
    open_channel,
    send,
    shot,
    sign_in_ok,
    tid,
)

MAX_UPLOAD = 200_000
DEEP_FILLER = 120  # beyond one CHATHISTORY page (50) plus the context window (25)
DESKTOP = {"width": 1280, "height": 800}
MOBILE = {"width": 390, "height": 844}


# --------------------------------------------------------------------------- processes


class FeatureStack(Stack):
    """ircd (org mode) + toight-sidecar + gateway in a temp dir."""

    def __init__(self, ircd_bin, history_bin, keep=False):
        super().__init__(ircd_bin, keep=keep)
        self.history_bin = history_bin
        self.accounts = {name: secrets.token_urlsafe(18) for name in ("alice", "bob", "carol")}
        # Slice 10 turns this on so the local stack can talk to a mock push service.
        self.enable_push = False
        # Slice 13: HMAC session tickets (same secret file on ircd + sidecar).
        self.session_tickets = False
        # Slice 13: scheduled-send worker talks WSS to this ircd.
        self.scheduled_send = False
        self.session_secret = None
        # Slice 21: let link previews fetch a local test site (127.0.0.1, any
        # port). Off by default; the sidecar's own default then applies.
        self.link_previews_allow_private = False

    def start(self):
        os.umask(0o077)
        certs = os.path.join(self.tmp, "certs")
        data = os.path.join(self.tmp, "data")
        side = os.path.join(self.tmp, "sidecar")
        os.makedirs(data)
        os.makedirs(side)
        subprocess.run(
            [self.ircd_bin, "gen-cert", "--out", certs, "--cn", "localhost"],
            check=True,
            stdout=subprocess.DEVNULL,
        )
        self.cert = os.path.join(certs, "cert.pem")
        self.key = os.path.join(certs, "key.pem")

        self.irc_port = self.free_port()
        self.wss_port = self.free_port()
        self.api_port = self.free_port()
        self.gw_port = self.free_port()
        self.url = f"https://127.0.0.1:{self.gw_port}"

        if self.session_tickets or self.scheduled_send:
            self.session_tickets = True
            secret_path = os.path.join(self.tmp, "session.key")
            with open(secret_path, "wb") as f:
                f.write(secrets.token_bytes(48))
            os.chmod(secret_path, 0o600)
            self.session_secret = secret_path

        q = json.dumps
        accounts = "\n".join(
            f"[[accounts]]\nname = {q(name)}\npassword = {q(pw)}\n" for name, pw in self.accounts.items()
        )
        events = os.path.join(data, "events.ndjson")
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

[history]
enabled = true
path = {q(os.path.join(data, "history.sqlite3"))}
max_per_channel = 2000
auto_replay_on_join = 50

[event_log]
enabled = true
path = {q(events)}

[org]
enabled = true
path = {q(os.path.join(data, "org.sqlite3"))}
"""
        if self.session_secret:
            config += f"session_secret_file = {q(self.session_secret)}\n"
        config += f"""
{accounts}
[limits]
max_clients = 128
max_clients_per_ip = 64
flood_lines_per_window = 1000
flood_window_secs = 10

[security]
require_tls_for_auth = false

[websocket]
allowed_origins = [{q(self.url)}]
allow_missing_origin = true
require_irc_subprotocol = true
"""
        self.ircd_config = os.path.join(self.tmp, "ircd.toml")
        with open(self.ircd_config, "w") as f:
            f.write(config)
        ircd = self.spawn("ircd", [self.ircd_bin, "--config", self.ircd_config])
        for port in (self.irc_port, self.wss_port):
            self.wait_port(port, "ircd", ircd)

        sidecar_cfg = f"""
bind = "127.0.0.1:{self.api_port}"
event_log = {q(events)}
db = {q(os.path.join(side, "history.sqlite3"))}
accounts_file = {q(self.ircd_config)}
poll_ms = 50
session_ttl_secs = 3600
max_upload_bytes = {MAX_UPLOAD}
"""
        if self.session_secret:
            sidecar_cfg += f"session_secret_file = {q(self.session_secret)}\n"
        if self.scheduled_send:
            sidecar_cfg += (
                f'irc_upstream = "wss://127.0.0.1:{self.wss_port}/"\n'
                f"irc_ca_file = {q(self.cert)}\n"
                'irc_tls_name = "localhost"\n'
            )
        if self.enable_push:
            vapid = os.path.join(side, "vapid.pem")
            sidecar_cfg += (
                "\n[push]\n"
                f"vapid_key_file = {q(vapid)}\n"
                'subject = "mailto:e2e@chat.example"\n'
                "push_preview = false\n"
                "allow_insecure_endpoints = true\n"
            )
        if self.link_previews_allow_private:
            sidecar_cfg += "\n[link_previews]\nenabled = true\nallow_private = true\n"
        path = os.path.join(self.tmp, "toight-sidecar.toml")
        with open(path, "w") as f:
            f.write(sidecar_cfg)
        api = self.spawn("toight-sidecar", [self.history_bin, "--config", path])
        self.wait_port(self.api_port, "toight-sidecar", api)

        gw = self.spawn("gateway", [
            sys.executable, GATEWAY, "--listen", f"127.0.0.1:{self.gw_port}",
            "--tls-cert", self.cert, "--tls-key", self.key,
            "--irc-upstream", f"wss://127.0.0.1:{self.wss_port}/",
            "--irc-ca", self.cert, "--irc-tls-name", "localhost",
            "--api-upstream", f"http://127.0.0.1:{self.api_port}",
            "--workspace", "E2E features", "--default-channel", "#general",
        ])
        self.wait_port(self.gw_port, "gateway", gw)
        log(f"ircd (org), toight-sidecar, and gateway up in {self.tmp}")

    def seed_as(self, account, channel, lines):
        """Post lines as `account` over the plaintext listener with SASL PLAIN.

        In org mode this replaces any other connection of that account, so
        only use an account that has no browser session open.
        """
        pw = self.accounts[account]
        s = socket.create_connection(("127.0.0.1", self.irc_port), timeout=15)
        f = s.makefile("rb")

        def out(line):
            s.sendall((line + "\r\n").encode())

        def wait(pred, what):
            end = time.time() + 15
            while time.time() < end:
                raw = f.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", "replace").rstrip("\r\n")
                if line.startswith("PING "):
                    out("PONG " + line[5:])
                    continue
                if pred(line):
                    return line
            raise RuntimeError(f"seeder: timed out waiting for {what}")

        out("CAP LS 302")
        out(f"NICK {account}")
        out(f"USER {account} 0 * :{account}")
        wait(lambda l: " CAP " in l and " LS " in l, "CAP LS")
        out("CAP REQ :sasl")
        wait(lambda l: " CAP " in l and " ACK " in l, "CAP ACK")
        out("AUTHENTICATE PLAIN")
        wait(lambda l: l.startswith("AUTHENTICATE"), "AUTHENTICATE +")
        out("AUTHENTICATE " + base64.b64encode(f"{account}\0{account}\0{pw}".encode()).decode())
        wait(lambda l: " 903 " in l, "SASL success")
        out("CAP END")
        wait(lambda l: " 001 " in l, "welcome")
        if channel.startswith("#"):
            out(f"JOIN {channel}")
            wait(lambda l: " 366 " in l, "join")
        for text in lines:
            out(f"PRIVMSG {channel} :{text}")
        out("PING :seeded")
        wait(lambda l: "PONG" in l and "seeded" in l, "pong")
        out("QUIT :seeded")
        s.close()
        log(f"seeded {len(lines)} lines into {channel} as {account}")


# --------------------------------------------------------------------------- browser helpers


class FeatureWatch(ErrorWatch):
    """Like ErrorWatch, but sidecar 403/404/413 responses inside expected()
    blocks and the ingest-lag 404s of our own bounded retries are allowed."""

    def attach(self, page: Page, label: str):
        page.on("pageerror", lambda exc: self.record(label, f"pageerror: {exc}"))

        def on_console(m):
            if m.type != "error":
                return
            url = (m.location or {}).get("url", "")
            if "Failed to load resource" in m.text and "/api/" in url and re.search(r"status of (403|404)\b", m.text):
                log(f"(ingest lag) {label} {m.text} {url}")
                return
            self.record(label, f"console: {m.text} {url}")

        page.on("console", on_console)


def png_bytes(w=8, h=8, rgb=(40, 120, 220)):
    """A tiny valid PNG."""
    def chunk(kind, data):
        c = struct.pack(">I", len(data)) + kind + data
        return c + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


def main_list(page):
    return tid(page, "message-list")


def main_msg(page, text):
    return main_list(page).locator('[data-testid="message"]').filter(has_text=text)


def thread_msg(page, text):
    return tid(page, "thread-list").locator('[data-testid="message"]').filter(has_text=text)


def any_msg(page, text):
    return page.locator('[data-testid="message"]').filter(has_text=text)


def tool(msg, name):
    msg.hover()
    msg.get_by_test_id(name).click()


def more_menu(page, msg, item):
    tool(msg, "msg-more")
    expect(tid(page, "message-menu")).to_be_visible()
    tid(page, item).click()


def dm_item(page, nick):
    return page.locator(f'[data-testid="dm-item"][data-nick="{nick}"]')


def open_dm_item(page, nick):
    expect(dm_item(page, nick)).to_be_attached()
    if dm_item(page, nick).is_hidden():
        tid(page, "rail-dms").click()
    dm_item(page, nick).click()
    expect(tid(page, "conversation-title")).to_have_text(nick)


def to_home(page):
    tid(page, "rail-home").click()


def search(page, query):
    box = tid(page, "search-input")
    if box.is_hidden():
        tid(page, "header-search").click()
    box.fill(query)
    box.press("Enter")


def open_new_dm(page, nick):
    tid(page, "new-dm").click()
    expect(tid(page, "dm-dialog")).to_be_visible()
    tid(page, "dm-nick").fill(nick)
    page.locator(f'[data-testid="dm-person"][data-nick="{nick}"]').click()
    expect(tid(page, "conversation-title")).to_have_text(nick)


def find_result(page, query, text):
    """Search until the sidecar has indexed `text`."""
    result = page.locator('[data-testid="search-result"]').filter(has_text=text)
    for _ in range(10):
        search(page, query)
        try:
            expect(result).to_be_visible(timeout=1500)
            break
        except AssertionError:
            continue
    expect(result).to_be_visible()
    return result


def api_call(c, method, path, token=None, body=None):
    """Raw sidecar call through the gateway. Returns (status, bytes)."""
    req = urllib.request.Request(c.base + "/api" + path, method=method)
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    ctx = ssl._create_unverified_context() if not c.remote else None
    try:
        with urllib.request.urlopen(req, data=data, context=ctx, timeout=20) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def api_token(c, key):
    user, pw = c.users[key]
    status, raw = api_call(c, "POST", "/v1/session", body={"account": user, "password": pw})
    assert status == 200, status
    return json.loads(raw)["token"]


def mobile_shot(page, shots, name, where):
    page.set_viewport_size(MOBILE)
    page.wait_for_timeout(300)
    assert_no_horizontal_overflow(page, where)
    shot(page, shots, name)
    page.set_viewport_size(DESKTOP)
    page.wait_for_timeout(200)


def drop_file(page, name, mime, text):
    page.evaluate(
        """([name, mime, text]) => {
            const dt = new DataTransfer();
            dt.items.add(new File([text], name, { type: mime }));
            const el = document.getElementById('conversation');
            el.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
            el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
        }""",
        [name, mime, text],
    )


def paste_png(page, b64):
    page.evaluate(
        """(b64) => {
            const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
            const dt = new DataTransfer();
            dt.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
            const box = document.querySelector('[data-testid="composer-input"]');
            box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        }""",
        b64,
    )


# --------------------------------------------------------------------------- the flow


class Ctx:
    pass


def setup(pw, args, stack, watch):
    c = Ctx()
    c.remote = bool(args.url)
    c.base = args.url.rstrip("/") if c.remote else stack.url
    c.stack = stack
    c.shots = args.shots
    if c.shots:
        os.makedirs(c.shots, exist_ok=True)
    if c.remote:
        env = os.environ
        c.users = {k: (env[f"CHAT_E2E_USER_{k}"], env[f"CHAT_E2E_PASS_{k}"]) for k in ("A", "B", "C")}
    else:
        c.users = {"A": ("alice", stack.accounts["alice"]), "B": ("bob", stack.accounts["bob"]), "C": ("carol", stack.accounts["carol"])}
    c.nick = {k: nick_for(u) for k, (u, _) in c.users.items()}
    c.nonce = secrets.token_hex(3)
    c.browser = pw.chromium.launch(headless=not args.headed)
    c.ctx_a = c.browser.new_context(ignore_https_errors=True, viewport=DESKTOP)
    c.ctx_b = c.browser.new_context(ignore_https_errors=True, viewport=DESKTOP)
    c.a = c.ctx_a.new_page()
    c.b = c.ctx_b.new_page()
    watch.attach(c.a, "A")
    watch.attach(c.b, "B")

    sign_in_ok(c.a, c.base, *c.users["A"], None)
    sign_in_ok(c.b, c.base, *c.users["B"], None)
    expect(tid(c.a, "api-notice")).to_be_hidden()
    expect(tid(c.a, "rail-activity")).to_be_visible()
    c.side_chan = create_channel(c.a, f"side-{c.nonce}", private=False)
    c.chan = create_channel(c.a, f"feat-{c.nonce}", private=False)
    join_via_browse(c.b, c.chan)
    expect(tid(c.a, "member-count-n")).to_have_text("2")
    log(f"setup ok: {c.chan}")
    return c


def relogin(c, page, key):
    # Leave only once everything typed has reached the server.
    expect(page.locator('[data-testid="message"][data-pending="true"]')).to_have_count(0, timeout=20_000)
    sign_in_ok(page, c.base, *c.users[key], None)
    expect(channel_item(page, c.chan)).to_be_visible()


def slice5(c):
    a, b, n = c.a, c.b, c.nonce
    open_channel(a, c.chan)
    open_channel(b, c.chan)

    # Threads.
    root = f"thread root {n}"
    send(a, root)
    expect(main_msg(b, root)).to_be_visible()
    tool(main_msg(b, root), "msg-reply")
    expect(tid(b, "thread-panel")).to_be_visible()
    expect(thread_msg(b, root)).to_be_visible()
    reply = f"thread reply {n}"
    box = tid(b, "thread-input")
    box.fill(reply)
    box.press("Enter")
    expect(thread_msg(b, reply)).to_be_visible()
    link = main_msg(a, root).get_by_test_id("thread-link")
    expect(link).to_have_attribute("data-count", "1")
    expect(main_msg(a, reply)).to_have_count(0)
    link.click()
    expect(thread_msg(a, reply)).to_be_visible()
    # Live update in an open thread.
    live = f"live thread reply {n}"
    box = tid(b, "thread-input")
    box.fill(live)
    box.press("Enter")
    expect(thread_msg(a, live)).to_be_visible()
    expect(link).to_have_attribute("data-count", "2")

    # Reactions: add, see, toggle off.
    tool(main_msg(b, root), "msg-react")
    expect(tid(b, "reaction-picker")).to_be_visible()
    b.locator('[data-testid="reaction-option"][data-emoji="🎉"]').click()
    chip_a = main_msg(a, root).locator('[data-testid="reaction-chip"][data-emoji="🎉"]')
    expect(chip_a).to_have_attribute("data-count", "1")
    expect(chip_a).to_have_attribute("data-mine", "false")
    chip_b = main_msg(b, root).locator('[data-testid="reaction-chip"][data-emoji="🎉"]')
    expect(chip_b).to_have_attribute("data-mine", "true")
    chip_a.click()  # A adds the same reaction
    expect(chip_b).to_have_attribute("data-count", "2")
    chip_b.click()  # B takes theirs back
    expect(chip_a).to_have_attribute("data-count", "1")
    expect(chip_a).to_have_attribute("data-mine", "true")

    shot(a, c.shots, "thread-reactions-1280x800.png")
    mobile_shot(a, c.shots, "thread-reactions-390x844.png", "thread 390")
    tid(a, "thread-close").click()
    expect(tid(a, "thread-panel")).to_be_hidden()

    # DMs to an offline person, from the people picker; history after reload.
    nick_c = c.nick["C"]
    tid(a, "new-dm").click()
    expect(tid(a, "dm-dialog")).to_be_visible()
    tid(a, "dm-nick").fill(nick_c)
    a.locator(f'[data-testid="dm-person"][data-nick="{nick_c}"]').click()
    expect(tid(a, "conversation-title")).to_have_text(nick_c)
    dm_text = f"offline dm {n}"
    send(a, dm_text)
    expect(main_msg(a, dm_text)).to_have_attribute("data-pending", "false", timeout=20_000)

    # A name that does not exist is not kept in the sidebar.
    ghost = f"nobody{n}"
    tid(a, "new-dm").click()
    tid(a, "dm-nick").fill(ghost)
    expect(tid(a, "dm-people-empty")).to_be_visible()
    tid(a, "dm-submit").click()
    expect(tid(a, "conversation-title")).to_have_text(ghost)
    to_home(a)
    open_channel(a, c.chan)
    expect(dm_item(a, ghost)).to_have_count(0)

    # Reload: channels rejoin from the sidecar, the DM and its history return,
    # thread replies stay in their thread.
    relogin(c, a, "A")
    open_dm_item(a, nick_c)
    expect(main_msg(a, dm_text)).to_be_visible()
    expect(dm_item(a, nick_c).get_by_test_id("dm-presence")).to_have_attribute("aria-label", "offline")
    to_home(a)
    open_channel(a, c.chan)
    expect(main_msg(a, root).get_by_test_id("thread-link")).to_have_attribute("data-count", "2")
    expect(main_msg(a, reply)).to_have_count(0)
    expect(main_msg(a, root).locator('[data-testid="reaction-chip"][data-emoji="🎉"]')).to_have_attribute("data-mine", "true")
    c.root = root

    # C comes online and finds the DM sent while C was away.
    ctx_c = c.browser.new_context(ignore_https_errors=True, viewport=DESKTOP)
    try:
        pc = ctx_c.new_page()
        c.watch.attach(pc, "C")
        sign_in_ok(pc, c.base, *c.users["C"], None)
        expect(dm_item(pc, c.nick["A"])).to_be_visible()
        open_dm_item(pc, c.nick["A"])
        expect(main_msg(pc, dm_text)).to_be_visible()
    finally:
        ctx_c.close()

    # DM scrollback pages from the sidecar.
    if c.remote:
        log("slice 5: DM paging skipped (needs the local seeder)")
        return
    c.stack.seed_as("carol", c.nick["A"], [f"dm page {i:03d} {n}" for i in range(60)])
    relogin(c, a, "A")
    open_dm_item(a, nick_c)
    expect(main_msg(a, f"dm page 059 {n}")).to_be_visible()
    first = main_msg(a, f"dm page 000 {n}")
    expect(first).to_have_count(0)
    a.evaluate(
        """() => { const l = document.querySelector('[data-testid="message-list"]');
                   l.scrollTop = 0; l.dispatchEvent(new Event('scroll')); }"""
    )
    try:
        expect(first).to_have_count(1, timeout=5000)
    except AssertionError:
        tid(a, "load-older").click()
        expect(first).to_have_count(1)
    expect(main_msg(a, dm_text)).to_have_count(1)
    to_home(a)
    open_channel(a, c.chan)


def slice6(c):
    a, b, n = c.a, c.b, c.nonce
    # A looks at another channel; B posts and mentions A.
    to_home(a)
    open_channel(a, c.side_chan)
    open_channel(b, c.chan)
    plain = f"unread one {n}"
    send(b, plain)
    item = channel_item(a, c.chan)
    expect(item.get_by_test_id("unread-count")).to_be_visible()
    mention = f"@{c.nick['A']} look here {n}"
    send(b, mention)
    expect(item.get_by_test_id("unread-mentions")).to_be_visible()
    expect(tid(a, "activity-badge")).to_be_visible()

    # Opening the conversation marks it read and shows the divider.
    item.click()
    expect(tid(a, "conversation-title")).to_have_text(c.chan)
    expect(tid(a, "new-messages-divider")).to_be_visible()
    expect(item).to_have_attribute("data-unread", "false")

    # A reply in A's thread shows in Activity too.
    tool(main_msg(b, c.root), "msg-reply")
    expect(tid(b, "thread-panel")).to_be_visible()
    reply = f"activity reply {n}"
    box = tid(b, "thread-input")
    box.fill(reply)
    box.press("Enter")
    expect(thread_msg(b, reply)).to_be_visible()
    tid(b, "thread-close").click()
    tool(main_msg(b, c.root), "msg-react")
    b.locator('[data-testid="reaction-option"][data-emoji="👍"]').click()
    expect(main_msg(b, c.root).locator('[data-testid="reaction-chip"][data-emoji="👍"]')).to_be_visible()

    tid(a, "rail-activity").click()
    expect(tid(a, "view-pane")).to_be_visible()
    mention_item = a.locator('[data-testid="activity-item"][data-kind="mention"]').filter(has_text=f"look here {n}")
    expect(mention_item).to_be_visible()
    reply_item = a.locator('[data-testid="activity-item"][data-kind="reply"]').filter(has_text=reply)
    expect(reply_item).to_be_visible()
    expect(a.locator('[data-testid="activity-item"][data-kind="reaction"]').filter(has_text=c.root)).to_be_visible()
    expect(tid(a, "activity-badge")).to_be_hidden()
    shot(a, c.shots, "activity-1280x800.png")
    mobile_shot(a, c.shots, "activity-390x844.png", "activity 390")

    mention_item.click()
    expect(tid(a, "conversation-title")).to_have_text(c.chan)
    expect(main_msg(a, f"look here {n}")).to_have_attribute("data-highlighted", "true")
    tid(a, "rail-activity").click()
    reply_item = a.locator('[data-testid="activity-item"][data-kind="reply"]').filter(has_text=reply)
    reply_item.click()
    expect(tid(a, "thread-panel")).to_be_visible()
    expect(thread_msg(a, reply)).to_be_visible()
    tid(a, "thread-close").click()

    # Mark unread sticks while the conversation stays open.
    more_menu(a, main_msg(a, plain), "msg-menu-unread")
    expect(channel_item(a, c.chan)).not_to_have_attribute("data-unread", "false")
    a.wait_for_timeout(2500)
    expect(channel_item(a, c.chan)).not_to_have_attribute("data-unread", "false")
    # Leaving and coming back reads it again.
    open_channel(a, c.side_chan)
    open_channel(a, c.chan)
    expect(channel_item(a, c.chan)).to_have_attribute("data-unread", "false")


def slice7(c):
    a, b, n = c.a, c.b, c.nonce
    word = f"zephyr{n}"
    open_channel(b, c.chan)
    send(b, f"the {word} deploy is done")

    # Hints show on focus.
    box = tid(a, "search-input")
    if box.is_hidden():
        tid(a, "header-search").click()
    box.click()
    expect(tid(a, "search-hints")).to_be_visible()
    expect(a.locator('[data-testid="search-hint"]').filter(has_text="from:")).to_be_visible()

    result = a.locator('[data-testid="search-result"]').filter(has_text=word)
    for _ in range(10):  # the sidecar indexes within a poll or two
        search(a, f"{word} from:{c.nick['B']}")
        try:
            expect(result).to_be_visible(timeout=1500)
            break
        except AssertionError:
            continue
    expect(result).to_be_visible()
    expect(result.get_by_test_id("search-result-author")).to_have_text(c.nick["B"])
    expect(result.get_by_test_id("search-result-conv")).to_contain_text(c.chan)
    expect(result.get_by_test_id("search-match")).to_have_text(word)
    shot(a, c.shots, "search-1280x800.png")
    mobile_shot(a, c.shots, "search-390x844.png", "search 390")
    result.click()
    expect(tid(a, "conversation-title")).to_have_text(c.chan)
    expect(main_msg(a, word)).to_have_attribute("data-highlighted", "true")

    today = time.strftime("%Y-%m-%d", time.gmtime())
    find_result(a, f"{word} in:{c.chan} on:{today}", word)

    # DM hit, hidden from a third person.
    dm_word = f"quokka{n}"
    open_new_dm(a, c.nick["B"])
    send(a, f"private {dm_word} note")
    expect(main_msg(a, dm_word)).to_be_visible()
    dm_hit = find_result(a, f"{dm_word} in:@{c.nick['B']}", dm_word)
    expect(dm_hit.get_by_test_id("search-result-conv")).to_contain_text(c.nick["B"])
    to_home(a)
    open_channel(a, c.chan)
    find_result(a, dm_word, dm_word).click()
    expect(tid(a, "conversation-title")).to_have_text(c.nick["B"])
    expect(main_msg(a, dm_word)).to_have_attribute("data-highlighted", "true")
    ctx_c = c.browser.new_context(ignore_https_errors=True, viewport=DESKTOP)
    try:
        pc = ctx_c.new_page()
        c.watch.attach(pc, "C")
        sign_in_ok(pc, c.base, *c.users["C"], None)
        expect(tid(pc, "rail-activity")).to_be_visible()
        search(pc, dm_word)
        expect(tid(pc, "search-empty")).to_be_visible()
        expect(pc.locator('[data-testid="search-result"]')).to_have_count(0)
    finally:
        ctx_c.close()

    # Errors are plain.
    search(a, f"in:#nochan{n} x")
    expect(tid(a, "search-error")).to_be_visible()
    with c.watch.expected():
        with a.expect_response(lambda r: "/api/v1/search" in r.url and r.status == 400):
            search(a, "on:2026-13-45 x")
        expect(tid(a, "search-error")).to_contain_text("Search could not run")
        a.wait_for_timeout(300)  # let the console report the 400
    to_home(a)
    open_channel(a, c.chan)

    # A thread reply result opens its thread.
    search(a, f"activity reply {n}")
    r = a.locator('[data-testid="search-result"]').filter(has_text=f"activity reply {n}")
    expect(r).to_be_visible()
    r.click()
    expect(tid(a, "thread-panel")).to_be_visible()
    tid(a, "thread-close").click()

    if c.remote:
        log("slice 7: deep-history context jump skipped (needs the local seeder)")
        return
    # An old message outside the loaded page: context view + jump to latest.
    # Own channel, so the seeder's membership stays out of later slices.
    deep = c.side_chan
    open_channel(a, deep)
    needle = f"needle{n}"
    c.stack.seed_as("carol", deep, [f"{needle} is old"] + [f"filler {i:03d} {n}" for i in range(DEEP_FILLER)])
    expect(main_msg(a, f"filler {DEEP_FILLER - 1:03d} {n}")).to_be_visible()
    relogin(c, a, "A")
    open_channel(a, deep)
    expect(main_msg(a, f"filler {DEEP_FILLER - 1:03d} {n}")).to_be_visible()
    expect(main_msg(a, f"{needle} is old")).to_have_count(0)
    r = find_result(a, needle, needle)
    r.click()
    expect(main_msg(a, f"{needle} is old")).to_have_attribute("data-highlighted", "true")
    expect(tid(a, "context-bar")).to_be_visible()
    tid(a, "jump-latest").click()
    expect(tid(a, "context-bar")).to_be_hidden()
    expect(main_msg(a, f"filler {DEEP_FILLER - 1:03d} {n}")).to_be_visible()
    open_channel(a, c.chan)


def slice8(c):
    a, b, n = c.a, c.b, c.nonce
    open_channel(a, c.chan)
    open_channel(b, c.chan)
    png = png_bytes(160, 100)
    name = f"pic-{n}.png"
    tid(a, "file-input").set_input_files(files=[{"name": name, "mimeType": "image/png", "buffer": png}])
    img_b = main_list(b).get_by_test_id("file-image").last
    expect(img_b).to_be_visible()
    expect(img_b).to_have_attribute("src", re.compile(r"^blob:"))
    src = img_b.get_attribute("src")
    assert "token" not in src.lower(), src
    b.wait_for_function("(el) => el.complete && el.naturalWidth > 0", arg=img_b.element_handle())

    doc = f"notes-{n}.txt"
    drop_file(a, doc, "text/plain", f"hello file {n}\n")
    card = main_list(b).get_by_test_id("file-card").filter(has_text=doc)
    expect(card).to_be_visible()
    expect(card.get_by_test_id("file-download")).to_be_visible()

    paste_png(a, base64.b64encode(png).decode())
    expect(main_list(a).get_by_test_id("file-image")).to_have_count(2)
    last_img = main_list(a).get_by_test_id("file-image").last
    a.wait_for_function("(el) => el.complete && el.naturalWidth > 0", arg=last_img.element_handle())
    expect(last_img).to_be_in_viewport(ratio=1)
    shot(a, c.shots, "file-message-1280x800.png")
    mobile_shot(a, c.shots, "file-message-390x844.png", "file message 390")

    if c.remote:
        log("slice 8: 413 check skipped (server limit unknown)")
    else:
        up = tid(a, "upload-item").filter(has_text="too large")
        with c.watch.expected():
            tid(a, "file-input").set_input_files(files=[{"name": f"big-{n}.bin", "mimeType": "application/octet-stream", "buffer": b"\0" * (MAX_UPLOAD + 1)}])
            expect(up).to_be_visible()
            a.wait_for_timeout(300)
        up.get_by_test_id("upload-dismiss").click()
        expect(tid(a, "upload-item")).to_have_count(0)

    # Files tab: listed for both; only the uploader may delete.
    tid(b, "tab-files").click()
    expect(tid(b, "files-pane")).to_be_visible()
    row_b = b.locator('[data-testid="file-row"]').filter(has_text=doc)
    expect(row_b).to_be_visible()
    expect(row_b.get_by_test_id("file-row-delete")).to_have_count(0)
    tid(a, "tab-files").click()
    row_a = a.locator('[data-testid="file-row"]').filter(has_text=doc)
    expect(row_a).to_be_visible()
    shot(a, c.shots, "files-1280x800.png")
    mobile_shot(a, c.shots, "files-390x844.png", "files 390")
    file_id = row_a.get_attribute("data-file-id")
    path = f"/v1/files/{file_id}"
    assert api_call(c, "GET", path)[0] == 401
    status, raw = api_call(c, "GET", path, api_token(c, "B"))
    assert status == 200 and raw == f"hello file {n}\n".encode(), status
    status, _ = api_call(c, "GET", path, api_token(c, "C"))
    assert status == 404, status
    row_a.get_by_test_id("file-row-delete").click()
    expect(tid(a, "confirm-dialog")).to_be_visible()
    tid(a, "confirm-ok").click()
    expect(row_a).to_have_count(0)
    tid(a, "tab-messages").click()
    tid(b, "tab-messages").click()


def slice9(c):
    a, b, n = c.a, c.b, c.nonce
    open_channel(a, c.chan)
    open_channel(b, c.chan)

    # Edit in place, seen live by the other side.
    text = f"edit me {n}"
    send(a, text)
    expect(main_msg(b, text)).to_be_visible()
    more_menu(a, main_msg(a, text), "msg-menu-edit")
    expect(tid(a, "message-editor")).to_be_visible()
    tid(a, "edit-input").fill(f"edited text {n}")
    tid(a, "edit-save").click()
    edited_b = main_msg(b, f"edited text {n}")
    expect(edited_b.get_by_test_id("message-edited")).to_be_visible()
    # Not the author: no edit or delete.
    tool(main_msg(b, f"edited text {n}"), "msg-more")
    expect(tid(b, "message-menu")).to_be_visible()
    expect(tid(b, "msg-menu-edit")).to_have_count(0)
    expect(tid(b, "msg-menu-delete")).to_have_count(0)
    b.keyboard.press("Escape")

    # Delete with confirmation.
    gone = f"delete me {n}"
    send(a, gone)
    expect(main_msg(b, gone)).to_be_visible()
    more_menu(a, main_msg(a, gone), "msg-menu-delete")
    expect(tid(a, "confirm-dialog")).to_be_visible()
    tid(a, "confirm-ok").click()
    expect(main_msg(b, gone)).to_have_count(0)
    expect(main_list(b).get_by_test_id("message-deleted").first).to_be_visible()

    # Edit inside a thread.
    tool(main_msg(a, c.root), "msg-reply")
    expect(tid(a, "thread-panel")).to_be_visible()
    tr = f"thread typo {n}"
    box = tid(a, "thread-input")
    box.fill(tr)
    box.press("Enter")
    tmsg = thread_msg(a, tr)
    expect(tmsg).to_be_visible()
    more_menu(a, tmsg, "msg-menu-edit")
    tid(a, "edit-input").fill(f"thread fixed {n}")
    tid(a, "edit-save").click()
    expect(thread_msg(a, f"thread fixed {n}").get_by_test_id("message-edited")).to_be_visible()
    tid(a, "thread-close").click()

    # Edit in a DM.
    nick_c = c.nick["C"]
    if dm_item(a, nick_c).count():
        open_dm_item(a, nick_c)
    else:
        open_new_dm(a, nick_c)
    dm = f"dm typo {n}"
    send(a, dm)
    more_menu(a, main_msg(a, dm), "msg-menu-edit")
    tid(a, "edit-input").fill(f"dm fixed {n}")
    tid(a, "edit-save").click()
    expect(main_msg(a, f"dm fixed {n}").get_by_test_id("message-edited")).to_be_visible()
    dm_gone = f"dm gone {n}"
    send(a, dm_gone)
    more_menu(a, main_msg(a, dm_gone), "msg-menu-delete")
    tid(a, "confirm-ok").click()
    expect(main_msg(a, dm_gone)).to_have_count(0)
    expect(main_list(a).get_by_test_id("message-deleted").last).to_be_visible()

    # All of it survives a reload.
    relogin(c, a, "A")
    open_channel(a, c.chan)
    expect(main_msg(a, f"edited text {n}").get_by_test_id("message-edited")).to_be_visible()
    expect(main_msg(a, gone)).to_have_count(0)
    expect(main_list(a).get_by_test_id("message-deleted").first).to_be_visible()
    open_dm_item(a, nick_c)
    expect(main_msg(a, f"dm fixed {n}").get_by_test_id("message-edited")).to_be_visible()
    expect(main_msg(a, dm_gone)).to_have_count(0)
    expect(main_list(a).get_by_test_id("message-deleted").last).to_be_visible()
    to_home(a)
    open_channel(a, c.chan)

    # Pins: pin, see it on the other side, list it, unpin.
    pin_text = f"edited text {n}"
    more_menu(a, main_msg(a, pin_text), "msg-menu-pin")
    expect(main_msg(a, pin_text).get_by_test_id("pinned-marker")).to_be_visible()
    expect(main_msg(b, pin_text).get_by_test_id("pinned-marker")).to_be_visible(timeout=30_000)  # periodic reconcile
    more_menu(b, main_msg(b, c.root), "msg-menu-pin")
    expect(main_msg(b, c.root).get_by_test_id("pinned-marker")).to_be_visible()
    tid(b, "tab-pins").click()
    pin_row = b.locator('[data-testid="pin-row"]').filter(has_text=pin_text)
    expect(pin_row).to_be_visible()
    tid(a, "tab-pins").click()
    expect(a.locator('[data-testid="pin-row"]').filter(has_text=pin_text)).to_be_visible()
    expect(a.locator('[data-testid="pin-row"]').filter(has_text=c.root)).to_be_visible()
    shot(a, c.shots, "pins-1280x800.png")
    mobile_shot(a, c.shots, "pins-390x844.png", "pins 390")
    relogin(c, a, "A")
    open_channel(a, c.chan)
    expect(main_msg(a, pin_text).get_by_test_id("pinned-marker")).to_be_visible()
    tid(a, "tab-pins").click()
    a.locator('[data-testid="pin-row"]').filter(has_text=pin_text).get_by_test_id("pin-remove").click()
    expect(a.locator('[data-testid="pin-row"]').filter(has_text=pin_text)).to_have_count(0)
    tid(a, "tab-messages").click()
    tid(b, "tab-messages").click()
    expect(main_msg(a, pin_text).get_by_test_id("pinned-marker")).to_have_count(0)

    # Saves: save, Later, done, jump, remove.
    more_menu(a, main_msg(a, c.root), "msg-menu-save")
    tid(a, "rail-later").click()
    item = a.locator('[data-testid="save-item"]').filter(has_text=c.root)
    expect(item).to_be_visible()
    item.get_by_test_id("save-done").check()
    expect(item).to_have_attribute("data-done", "true")
    shot(a, c.shots, "later-1280x800.png")
    mobile_shot(a, c.shots, "later-390x844.png", "later 390")
    relogin(c, a, "A")
    tid(a, "rail-later").click()
    expect(item).to_have_attribute("data-done", "true")
    item.get_by_test_id("save-done").uncheck()
    expect(item).to_have_attribute("data-done", "false")
    item.get_by_test_id("save-jump").click()
    expect(tid(a, "conversation-title")).to_have_text(c.chan)
    expect(main_msg(a, c.root)).to_have_attribute("data-highlighted", "true")
    tid(a, "rail-later").click()
    item = a.locator('[data-testid="save-item"]').filter(has_text=c.root)
    item.get_by_test_id("save-remove").click()
    expect(item).to_have_count(0)
    to_home(a)


def mobile_layout(c):
    """390px: conversation sheet, overflow menu, action sheet, bottom nav, search sheet, no overflow."""
    a = c.a
    to_home(a)
    open_channel(a, c.chan)
    a.set_viewport_size(MOBILE)
    try:
        expect(tid(a, "conversation-title")).to_be_visible()
        expect(tid(a, "bottom-nav")).to_be_hidden()
        assert_no_horizontal_overflow(a, "conversation 390")
        expect(tid(a, "invite-button")).to_be_hidden()
        expect(tid(a, "leave-channel")).to_be_hidden()
        tid(a, "header-more").click()
        expect(tid(a, "header-menu")).to_be_visible()
        expect(tid(a, "header-menu-leave")).to_be_visible()
        a.keyboard.press("Escape")
        # Tapping a message opens the action sheet with Copy link and Forward.
        msgs = a.locator(
            '[data-testid="message-list"] [data-testid="message"][data-kind="privmsg"]:not([data-msgid=""])'
        ).filter(has=a.get_by_test_id("message-text"))
        msgs.last.locator('[data-testid="message-text"]').click()
        sheet = tid(a, "action-sheet")
        expect(sheet).to_be_visible()
        expect(sheet.get_by_test_id("sheet-reaction").first).to_be_visible()
        for item in ("sheet-reply", "sheet-pin", "sheet-save", "sheet-unread", "sheet-copy-link"):
            expect(sheet.get_by_test_id(item)).to_be_visible()
        expect(sheet.get_by_test_id("sheet-copy-link")).to_contain_text("Copy link")
        expect(sheet.get_by_test_id("sheet-forward")).to_be_visible()
        expect(sheet.get_by_test_id("sheet-forward")).to_contain_text("Forward")
        assert_no_horizontal_overflow(a, "action sheet 390")
        shot(a, c.shots, "action-sheet-390x844.png")
        tid(a, "sheet-cancel").click()
        expect(sheet).to_be_hidden()
        # Forward from the sheet: the dialog fits a phone screen.
        msgs.last.locator('[data-testid="message-text"]').click()
        expect(sheet).to_be_visible()
        tid(a, "sheet-forward").click()
        expect(sheet).to_be_hidden()
        expect(tid(a, "forward-dialog")).to_be_visible()
        expect(tid(a, "forward-target").first).to_be_visible()
        assert_no_horizontal_overflow(a, "forward dialog 390")
        shot(a, c.shots, "forward-dialog-390x844.png")
        tid(a, "forward-cancel").click()
        expect(tid(a, "forward-dialog")).to_be_hidden()
        # Copy link closes the sheet and confirms with a toast (clipboard API,
        # or the textarea fallback; on failure the toast shows the link).
        msgs.last.locator('[data-testid="message-text"]').click()
        expect(sheet).to_be_visible()
        tid(a, "sheet-copy-link").click()
        expect(sheet).to_be_hidden()
        expect(tid(a, "toast").filter(has_text="link").last).to_be_visible()
        # Back to the Home list: bottom nav with Activity, Later, Search.
        tid(a, "conv-back").click()
        expect(tid(a, "bottom-nav")).to_be_visible()
        for item in ("bnav-home", "bnav-dms", "bnav-activity", "bnav-later", "bnav-search"):
            expect(tid(a, item)).to_be_visible()
        assert_no_horizontal_overflow(a, "home 390")
        tid(a, "bnav-search").click()
        expect(tid(a, "search-input")).to_be_visible()
        expect(tid(a, "bottom-nav")).to_be_hidden()
        tid(a, "search-close").click()
        expect(tid(a, "bottom-nav")).to_be_visible()
        tid(a, "bnav-activity").click()
        expect(tid(a, "view-title")).to_have_text("Activity")
        tid(a, "bnav-home").click()
    finally:
        a.set_viewport_size(DESKTOP)
        to_home(a)


SLICES = {5: slice5, 6: slice6, 7: slice7, 8: slice8, 9: slice9}


def run_flow(pw, args, stack, watch, only):
    c = setup(pw, args, stack, watch)
    c.watch = watch
    try:
        c.root = None
        for num in sorted(SLICES):
            if num not in only:
                continue
            if num != 5 and c.root is None:
                # Later slices use a thread root; make one when slice 5 is skipped.
                open_channel(c.a, c.chan)
                c.root = f"thread root {c.nonce}"
                send(c.a, c.root)
                tool(main_msg(c.a, c.root), "msg-reply")
                box = tid(c.a, "thread-input")
                box.fill(f"activity reply {c.nonce}")
                box.press("Enter")
                tid(c.a, "thread-close").click()
            log(f"slice {num} ...")
            SLICES[num](c)
            watch.check()
            log(f"slice {num} PASS")
        mobile_layout(c)
        watch.check()
    except Exception:
        for label, page in (("A", c.a), ("B", c.b)):
            try:
                if c.shots:
                    page.screenshot(path=os.path.join(c.shots, f"FAIL-features-{label}.png"))
            except Exception:  # noqa: BLE001 - best effort
                pass
        raise
    finally:
        c.browser.close()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", help="run against a deployed preview (with the sidecar) instead of a local stack")
    ap.add_argument("--shots", default="e2e-shots", help="screenshot directory (default: e2e-shots)")
    ap.add_argument("--only", default="5,6,7,8,9", help="comma-separated slices to run (default: all)")
    ap.add_argument("--headed", action="store_true", help="show the browser")
    ap.add_argument("--keep", action="store_true", help="keep the temp dir (also KEEP_TMP=1)")
    args = ap.parse_args()
    try:
        only = {int(x) for x in args.only.split(",") if x.strip()}
    except ValueError:
        print("--only takes slice numbers like 5,6", file=sys.stderr)
        return 2
    if not only or not only <= set(SLICES):
        print(f"--only must name slices from {sorted(SLICES)}", file=sys.stderr)
        return 2

    stack = None
    if args.url:
        need = [f"CHAT_E2E_{k}_{x}" for x in "ABC" for k in ("USER", "PASS")]
        missing = [k for k in need if not os.environ.get(k)]
        if missing:
            print(f"--url needs env vars: {', '.join(missing)}", file=sys.stderr)
            return 2
    else:
        ircd_bin = os.environ.get("IRCD_BIN")
        hist_bin = os.environ.get("TOIGHT_SIDECAR_BIN")
        if not ircd_bin or not os.access(ircd_bin, os.X_OK):
            print("set IRCD_BIN to an executable dsc-ircd binary (or pass --url)", file=sys.stderr)
            return 2
        if not hist_bin or not os.access(hist_bin, os.X_OK):
            print("set TOIGHT_SIDECAR_BIN to an executable toight-sidecar binary (or pass --url)", file=sys.stderr)
            return 2
        stack = FeatureStack(ircd_bin, hist_bin, keep=args.keep or os.environ.get("KEEP_TMP") == "1")

    def on_term(_sig, _frm):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, on_term)
    watch = FeatureWatch()
    ok = False
    try:
        if stack:
            stack.start()
        with sync_playwright() as pw:
            run_flow(pw, args, stack, watch, only)
        ok = True
        log("PASS")
    except KeyboardInterrupt:
        log("interrupted")
    except Exception:  # noqa: BLE001 - report and fail
        traceback.print_exc()
        if stack:
            stack.dump_logs()
        log("FAIL")
    finally:
        if stack:
            stack.close()
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
