#!/usr/bin/env python3
"""Slice 10 e2e: mobile shell, PWA, and Web Push delivery (Playwright sync API).

Local mode starts the same org-mode stack as features_e2e.py, with sidecar
`[push]` pointed at a loopback mock push service:

    IRCD_BIN=/path/to/ircd TOIGHT_SIDECAR_BIN=/path/to/toight-sidecar \\
        python3 tools/e2e/slice10_e2e.py --shots e2e-shots

Checks:
  1. Mobile 390x844: Home, DMs, Activity, Later, Search on the bottom bar;
     thread sheet and message action sheet; composer stays visible; no
     horizontal overflow. Desktop 1280x800 shots of the same conversation.
  2. /manifest.webmanifest is valid JSON with start_url and icons; sw.js is
     served; the service worker registers.
  3. Mock push: a DM and a mention enqueue a push; push_preview=false omits
     the body; a 410 from the mock removes the dead subscription.

Prints "[e2e] PASS" and exits 0 on success. Needs Playwright Chromium.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import secrets
import signal
import ssl
import sys
import threading
import time
import traceback
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from playwright.sync_api import expect, sync_playwright  # noqa: E402

from features_e2e import (  # noqa: E402
    DESKTOP,
    MOBILE,
    FeatureStack,
    FeatureWatch,
    api_call,
    api_token,
    channel_item,
    create_channel,
    dm_item,
    join_via_browse,
    main_msg,
    open_channel,
    open_dm_item,
    open_new_dm,
    send,
    to_home,
)
from shell_e2e import (  # noqa: E402
    assert_no_horizontal_overflow,
    log,
    nick_for,
    shot,
    sign_in_ok,
    tid,
)

from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDFExpand
from cryptography.hazmat.primitives import hashes, serialization


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def hkdf_extract(salt: bytes, ikm: bytes) -> bytes:
    return hmac.new(salt, ikm, hashlib.sha256).digest()


def hkdf_expand(prk: bytes, info: bytes, length: int) -> bytes:
    return HKDFExpand(algorithm=hashes.SHA256(), length=length, info=info).derive(prk)


def decrypt_aes128gcm(private_key, auth: bytes, body: bytes) -> bytes:
    """Browser-side RFC 8291 decrypt of a one-record aes128gcm body."""
    if len(body) < 21:
        raise AssertionError("short aes128gcm body")
    salt = body[:16]
    id_len = body[20]
    if len(body) < 21 + id_len + 16:
        raise AssertionError("short aes128gcm body")
    as_public = body[21 : 21 + id_len]
    record = body[21 + id_len :]
    ua_public = private_key.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    peer = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), as_public)
    secret = private_key.exchange(ec.ECDH(), peer)
    prk_key = hkdf_extract(auth, secret)
    ikm = hkdf_expand(prk_key, b"WebPush: info\0" + ua_public + as_public, 32)
    prk = hkdf_extract(salt, ikm)
    cek = hkdf_expand(prk, b"Content-Encoding: aes128gcm\0", 16)
    nonce = hkdf_expand(prk, b"Content-Encoding: nonce\0", 12)
    plain = AESGCM(cek).decrypt(nonce, record, None)
    if not plain or plain[-1] != 2:
        raise AssertionError("missing aes128gcm last-record delimiter")
    return plain[:-1]


class MockPush:
    """Loopback push service. Paths under /gone/ answer 410; others 201."""

    def __init__(self):
        self.inbox = []
        self.lock = threading.Lock()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                gone = self.path.startswith("/gone/")
                with outer.lock:
                    outer.inbox.append(
                        {
                            "path": self.path,
                            "headers": {k.lower(): v for k, v in self.headers.items()},
                            "body": body,
                            "gone": gone,
                        }
                    )
                self.send_response(410 if gone else 201)
                self.end_headers()

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def start(self):
        self.thread.start()
        log(f"mock push on 127.0.0.1:{self.port}")

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def snapshot(self):
        with self.lock:
            return list(self.inbox)

    def wait_path(self, prefix, timeout=20):
        end = time.time() + timeout
        while time.time() < end:
            hits = [p for p in self.snapshot() if p["path"].startswith(prefix)]
            if hits:
                return hits
            time.sleep(0.1)
        raise AssertionError(f"no mock push to {prefix} within {timeout}s")


class BrowserKeys:
    def __init__(self):
        self.private = ec.generate_private_key(ec.SECP256R1())
        self.auth = secrets.token_bytes(16)
        self.p256dh = b64url(
            self.private.public_key().public_bytes(
                serialization.Encoding.X962,
                serialization.PublicFormat.UncompressedPoint,
            )
        )
        self.auth_b64 = b64url(self.auth)


def fetch(base, path):
    ctx = ssl._create_unverified_context()
    with urllib.request.urlopen(base + path, context=ctx, timeout=15) as r:
        return r.status, r.headers.get("Content-Type", ""), r.read()


def wait_subs(c, token, pred, timeout=20):
    end = time.time() + timeout
    last = None
    while time.time() < end:
        status, raw = api_call(c, "GET", "/v1/push/subscriptions", token=token)
        assert status == 200, status
        last = json.loads(raw)["subscriptions"]
        if pred(last):
            return last
        time.sleep(0.2)
    raise AssertionError(f"subscriptions did not match: {last}")


def mobile_shell(c):
    a = c.a
    # Setup left A inside the channel on desktop. At 390px that conversation is
    # a full-screen sheet and the desktop rail is hidden, so go back through
    # the conversation back button and use the bottom nav.
    a.set_viewport_size(MOBILE)
    expect(tid(a, "conv-back")).to_be_visible()
    tid(a, "conv-back").click()
    expect(tid(a, "bottom-nav")).to_be_visible()
    for item in ("bnav-home", "bnav-dms", "bnav-activity", "bnav-later", "bnav-search"):
        expect(tid(a, item)).to_be_visible()
    assert_no_horizontal_overflow(a, "home 390")
    shot(a, c.shots, "slice10-home-390x844.png")

    tid(a, "bnav-dms").click()
    expect(tid(a, "bottom-nav")).to_be_visible()
    assert_no_horizontal_overflow(a, "dms 390")
    shot(a, c.shots, "slice10-dms-390x844.png")

    tid(a, "bnav-activity").click()
    expect(tid(a, "view-title")).to_have_text("Activity")
    assert_no_horizontal_overflow(a, "activity 390")
    shot(a, c.shots, "slice10-activity-390x844.png")

    tid(a, "bnav-later").click()
    expect(tid(a, "view-title")).to_have_text("Later")
    assert_no_horizontal_overflow(a, "later 390")
    shot(a, c.shots, "slice10-later-390x844.png")

    tid(a, "bnav-search").click()
    expect(tid(a, "search-input")).to_be_visible()
    assert_no_horizontal_overflow(a, "search 390")
    shot(a, c.shots, "slice10-search-390x844.png")
    tid(a, "search-close").click()
    expect(tid(a, "bottom-nav")).to_be_visible()

    tid(a, "bnav-home").click()
    channel_item(a, c.chan).click()
    expect(tid(a, "conversation-title")).to_have_text(c.chan)
    expect(tid(a, "composer-input")).to_be_visible()
    expect(tid(a, "bottom-nav")).to_be_hidden()
    a.wait_for_timeout(350)  # sheet-in; screenshot after the conversation fills the width
    expect(tid(a, "nav-drawer")).to_be_hidden()
    assert_no_horizontal_overflow(a, "conversation 390")
    shot(a, c.shots, "slice10-conversation-390x844.png")

    root = f"slice10 thread {c.nonce}"
    send(a, root)
    expect(main_msg(a, root)).to_be_visible()
    # Mobile opens threads from the action sheet, not the desktop hover tools.
    main_msg(a, root).get_by_test_id("message-text").click()
    sheet = tid(a, "action-sheet")
    expect(sheet).to_be_visible()
    expect(sheet.get_by_test_id("sheet-reply")).to_be_visible()
    assert_no_horizontal_overflow(a, "action sheet 390")
    shot(a, c.shots, "slice10-action-sheet-390x844.png")
    sheet.get_by_test_id("sheet-reply").click()
    expect(tid(a, "thread-panel")).to_be_visible()
    expect(tid(a, "thread-input")).to_be_visible()
    a.wait_for_timeout(350)
    expect(tid(a, "thread-back")).to_be_visible()
    assert_no_horizontal_overflow(a, "thread sheet 390")
    shot(a, c.shots, "slice10-thread-390x844.png")
    tid(a, "thread-back").click()
    expect(tid(a, "thread-panel")).to_be_hidden()

    # Seed Later + Activity so those tabs are not empty white fields.
    main_msg(a, root).get_by_test_id("message-text").click()
    sheet = tid(a, "action-sheet")
    expect(sheet).to_be_visible()
    sheet.get_by_test_id("sheet-save").click()
    expect(sheet).to_be_hidden()
    mention = f"@{c.nick['A']} slice10 activity {c.nonce}"
    open_channel(c.b, c.chan)
    send(c.b, mention)
    expect(main_msg(a, mention)).to_be_visible()

    tid(a, "conv-back").click()
    expect(tid(a, "bottom-nav")).to_be_visible()
    tid(a, "bnav-dms").click()
    if dm_item(a, c.nick["B"]).count():
        dm_item(a, c.nick["B"]).click()
    else:
        open_new_dm(a, c.nick["B"])
    expect(tid(a, "composer-input")).to_be_visible()
    a.wait_for_timeout(350)
    expect(tid(a, "nav-drawer")).to_be_hidden()
    assert_no_horizontal_overflow(a, "dm conversation 390")
    shot(a, c.shots, "slice10-dm-390x844.png")

    tid(a, "conv-back").click()
    expect(tid(a, "bottom-nav")).to_be_visible()
    tid(a, "bnav-activity").click()
    expect(tid(a, "view-title")).to_have_text("Activity")
    expect(a.locator('[data-testid="activity-item"][data-kind="mention"]').first).to_be_visible()
    assert_no_horizontal_overflow(a, "activity seeded 390")
    shot(a, c.shots, "slice10-activity-390x844.png")

    tid(a, "bnav-later").click()
    expect(tid(a, "view-title")).to_have_text("Later")
    expect(a.locator('[data-testid="save-item"]').first).to_be_visible()
    assert_no_horizontal_overflow(a, "later seeded 390")
    shot(a, c.shots, "slice10-later-390x844.png")

    a.set_viewport_size(DESKTOP)
    to_home(a)
    open_channel(a, c.chan)
    expect(tid(a, "composer-input")).to_be_visible()
    shot(a, c.shots, "slice10-conversation-1280x800.png")
    log("mobile shell PASS")


def pwa_checks(c):
    status, ctype, raw = fetch(c.base, "/manifest.webmanifest")
    assert status == 200, status
    assert "json" in ctype or "manifest" in ctype or raw[:1] == b"{", ctype
    manifest = json.loads(raw)
    for key in ("name", "short_name", "start_url", "display", "icons"):
        assert key in manifest, key
    assert manifest["start_url"]
    assert manifest["icons"], "manifest has no icons"
    status, _, sw = fetch(c.base, "/sw.js")
    assert status == 200 and len(sw) > 20, "sw.js missing"
    registered = c.a.evaluate(
        """async () => {
            const reg = await navigator.serviceWorker.register('/sw.js');
            await navigator.serviceWorker.ready;
            return Boolean(reg);
        }"""
    )
    assert registered, "service worker did not register"
    log("PWA manifest + service worker PASS")


def push_delivery(c, mock):
    token_a = api_token(c, "A")
    live = BrowserKeys()
    dead = BrowserKeys()
    status, raw = api_call(
        c,
        "POST",
        "/v1/push/subscribe",
        token=token_a,
        body={
            "endpoint": f"http://127.0.0.1:{mock.port}/ok/alice",
            "p256dh": live.p256dh,
            "auth": live.auth_b64,
            "label": "e2e-live",
        },
    )
    assert status == 201, (status, raw)
    status, raw = api_call(
        c,
        "POST",
        "/v1/push/subscribe",
        token=token_a,
        body={
            "endpoint": f"http://127.0.0.1:{mock.port}/gone/alice",
            "p256dh": dead.p256dh,
            "auth": dead.auth_b64,
            "label": "e2e-dead",
        },
    )
    assert status == 201, (status, raw)
    wait_subs(c, token_a, lambda rows: len(rows) == 2)

    dm_text = f"slice10 dm secret {c.nonce}"
    open_new_dm(c.b, c.nick["A"])
    send(c.b, dm_text)
    expect(main_msg(c.b, dm_text)).to_be_visible()
    hits = mock.wait_path("/ok/alice")
    payload = json.loads(decrypt_aes128gcm(live.private, live.auth, hits[-1]["body"]))
    assert payload.get("kind") == "dm", payload
    assert payload.get("from") == c.users["B"][0] or payload.get("from") == c.nick["B"], payload
    assert "body" not in payload, "push_preview=false must omit the body"
    assert dm_text not in json.dumps(payload)
    log("DM push PASS (preview omitted)")

    wait_subs(c, token_a, lambda rows: len(rows) == 1)
    log("410 pruned the dead subscription")

    mention = f"@{c.nick['A']} slice10 mention {c.nonce}"
    open_channel(c.a, c.chan)
    open_channel(c.b, c.chan)
    send(c.b, mention)
    expect(main_msg(c.a, mention)).to_be_visible()
    # The mention is a second live push; wait until the mock has two /ok posts.
    end = time.time() + 20
    live_hits = []
    while time.time() < end:
        live_hits = [p for p in mock.snapshot() if p["path"].startswith("/ok/alice")]
        if len(live_hits) >= 2:
            break
        time.sleep(0.1)
    assert len(live_hits) >= 2, f"mention did not enqueue a push ({len(live_hits)} live posts)"
    mention_payload = json.loads(decrypt_aes128gcm(live.private, live.auth, live_hits[-1]["body"]))
    assert mention_payload.get("kind") == "mention", mention_payload
    assert mention_payload.get("conv") == c.chan, mention_payload
    assert "body" not in mention_payload
    assert mention not in json.dumps(mention_payload)
    log("mention push PASS (preview omitted)")


def run_flow(pw, args, stack, mock):
    c = type("Ctx", (), {})()
    c.stack = stack
    c.remote = False
    c.base = stack.url
    c.shots = args.shots
    if c.shots:
        os.makedirs(c.shots, exist_ok=True)
    c.users = {
        "A": ("alice", stack.accounts["alice"]),
        "B": ("bob", stack.accounts["bob"]),
    }
    c.nick = {k: nick_for(u) for k, (u, _) in c.users.items()}
    c.nonce = secrets.token_hex(3)
    watch = FeatureWatch()
    # Lab certs are self-signed. Context ignore_https_errors does not cover
    # the service-worker script fetch; Chromium's flag does.
    c.browser = pw.chromium.launch(
        headless=not args.headed,
        args=["--ignore-certificate-errors"],
    )
    c.ctx_a = c.browser.new_context(ignore_https_errors=True, viewport=DESKTOP)
    c.ctx_b = c.browser.new_context(ignore_https_errors=True, viewport=DESKTOP)
    c.a = c.ctx_a.new_page()
    c.b = c.ctx_b.new_page()
    watch.attach(c.a, "A")
    watch.attach(c.b, "B")
    try:
        sign_in_ok(c.a, c.base, *c.users["A"], None)
        sign_in_ok(c.b, c.base, *c.users["B"], None)
        expect(tid(c.a, "api-notice")).to_be_hidden()
        c.chan = create_channel(c.a, f"s10-{c.nonce}", private=False)
        join_via_browse(c.b, c.chan)
        expect(tid(c.a, "member-count-n")).to_have_text("2")
        log(f"setup ok: {c.chan}")
        mobile_shell(c)
        watch.check()
        pwa_checks(c)
        watch.check()
        push_delivery(c, mock)
        watch.check()
    except Exception:
        if c.shots:
            for label, page in (("A", c.a), ("B", c.b)):
                try:
                    page.screenshot(path=os.path.join(c.shots, f"FAIL-slice10-{label}.png"))
                except Exception:  # noqa: BLE001
                    pass
        raise
    finally:
        c.browser.close()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--shots", default="e2e-shots", help="screenshot directory (default: e2e-shots)")
    ap.add_argument("--headed", action="store_true", help="show the browser")
    ap.add_argument("--keep", action="store_true", help="keep the temp dir (also KEEP_TMP=1)")
    args = ap.parse_args()

    ircd_bin = os.environ.get("IRCD_BIN")
    hist_bin = os.environ.get("TOIGHT_SIDECAR_BIN")
    if not ircd_bin or not os.access(ircd_bin, os.X_OK):
        print("set IRCD_BIN to an executable dsc-ircd binary", file=sys.stderr)
        return 2
    if not hist_bin or not os.access(hist_bin, os.X_OK):
        print("set TOIGHT_SIDECAR_BIN to an executable toight-sidecar binary", file=sys.stderr)
        return 2

    mock = MockPush()
    stack = FeatureStack(ircd_bin, hist_bin, keep=args.keep or os.environ.get("KEEP_TMP") == "1")
    stack.enable_push = True

    def on_term(_sig, _frm):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, on_term)
    ok = False
    try:
        mock.start()
        stack.start()
        with sync_playwright() as pw:
            run_flow(pw, args, stack, mock)
        ok = True
        log("PASS")
    except KeyboardInterrupt:
        log("interrupted")
    except Exception:  # noqa: BLE001
        traceback.print_exc()
        stack.dump_logs()
        log("FAIL")
    finally:
        stack.close()
        mock.close()
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
