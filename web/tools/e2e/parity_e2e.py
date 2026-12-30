#!/usr/bin/env python3
"""Shared harness for the slice 15+ e2e scripts: two signed-in users on an
ephemeral org-mode ircd, history sidecar, and gateway."""

from __future__ import annotations

import argparse
import json
import os
import secrets
import signal
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from playwright.sync_api import expect, sync_playwright  # noqa: E402

from features_e2e import DESKTOP, Ctx, FeatureStack, FeatureWatch, api_call, api_token  # noqa: E402
from shell_e2e import assert_no_horizontal_overflow, channel_item, log, shot, tid  # noqa: E402
from slice14_e2e import sign_in_remember  # noqa: E402


def home(page):
    """Show the Home sidebar on either layout."""
    if tid(page, "conv-back").is_visible():
        tid(page, "conv-back").click()
        page.wait_for_timeout(150)
    if tid(page, "rail-home").is_visible():
        tid(page, "rail-home").click()
    elif tid(page, "bnav-home").is_visible():
        tid(page, "bnav-home").click()


def goto_channel(page, name):
    home(page)
    item = channel_item(page, name)
    expect(item).to_be_visible(timeout=15_000)
    item.click()
    expect(tid(page, "conversation-title")).to_have_text(name)


def reply_in_thread(page, text):
    box = tid(page, "thread-input")
    box.fill(text)
    box.press("Enter")
    expect(box).to_have_value("")


def reload_app(page):
    expect(page.locator('[data-testid="message"][data-pending="true"]')).to_have_count(0, timeout=20_000)
    page.reload()
    expect(tid(page, "app-shell")).to_be_visible(timeout=20_000)
    expect(tid(page, "login-form")).to_be_hidden()


def wait_for(fn, what, timeout_s=15):
    """Poll fn until it returns something truthy."""
    end = time.time() + timeout_s
    last = None
    while time.time() < end:
        last = fn()
        if last:
            return last
        time.sleep(0.3)
    raise AssertionError(f"timed out waiting for {what} (last: {last!r})")


class Api:
    def __init__(self, c, key):
        self.c = c
        self.token = api_token(c, key)

    def raw(self, method, path, body=None):
        return api_call(self.c, method, path, self.token, body)

    def __call__(self, method, path, body=None):
        status, raw = self.raw(method, path, body)
        if status >= 300:
            raise AssertionError(f"{method} {path} -> {status}: {raw[:300]!r}")
        return json.loads(raw) if raw else None


def run(name, doc, flow, users=("alice", "bob"), extra=(), configure=None, init_scripts=None, launch_args=None):
    """`extra`: more lab accounts with no browser (for raw IRC clients).
    `configure(stack)` runs before the stack starts and may return a cleanup
    callable. `init_scripts`: {page key: [scripts]} added before sign-in."""
    ap = argparse.ArgumentParser(description=doc, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--shots", default="e2e-shots")
    ap.add_argument("--headed", action="store_true")
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    ircd_bin = os.environ.get("IRCD_BIN")
    hist_bin = os.environ.get("TOIGHT_SIDECAR_BIN")
    for var, path in (("IRCD_BIN", ircd_bin), ("TOIGHT_SIDECAR_BIN", hist_bin)):
        if not path or not os.access(path, os.X_OK):
            print(f"set {var} to an executable binary", file=sys.stderr)
            return 2

    stack = FeatureStack(ircd_bin, hist_bin, keep=args.keep or os.environ.get("KEEP_TMP") == "1")
    stack.session_tickets = True
    for user in extra:
        stack.accounts[user] = secrets.token_urlsafe(18)

    def on_term(_sig, _frm):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, on_term)
    ok = False
    cleanup = None
    try:
        if configure:
            cleanup = configure(stack)
        stack.start()
        with sync_playwright() as pw:
            c = Ctx()
            c.remote, c.base, c.stack, c.shots = False, stack.url, stack, args.shots
            os.makedirs(c.shots, exist_ok=True)
            c.nonce = secrets.token_hex(3)
            c.watch = FeatureWatch()
            c.users, c.pages, c.api = {}, {}, {}
            c.shot = lambda page, label: shot(page, c.shots, f"{name}-{label}-1280x800.png")

            def mobile(page, label):
                page.wait_for_timeout(300)
                assert_no_horizontal_overflow(page, f"{label} 390")
                shot(page, c.shots, f"{name}-{label}-390x844.png")

            c.mobile = mobile
            browser = pw.chromium.launch(headless=not args.headed, args=launch_args or [])
            try:
                for key, user in zip("ABCD", users):
                    c.users[key] = (user, stack.accounts[user])
                    ctx = browser.new_context(ignore_https_errors=True, viewport=DESKTOP)
                    for script in (init_scripts or {}).get(key, ()):
                        ctx.add_init_script(script)
                    page = ctx.new_page()
                    c.watch.attach(page, key)
                    c.pages[key] = page
                    sign_in_remember(page, c.base, user, stack.accounts[user])
                    expect(tid(page, "api-notice")).to_be_hidden()
                    expect(channel_item(page, "#general")).to_be_visible(timeout=15_000)
                    c.api[key] = Api(c, key)
                c.a, c.b = c.pages["A"], c.pages["B"]
                c.browser = browser
                flow(c)
                c.watch.check()
                log("PASS")
            except Exception:
                for key, page in c.pages.items():
                    try:
                        page.screenshot(path=os.path.join(c.shots, f"FAIL-{name}-{key}.png"))
                    except Exception:  # noqa: BLE001
                        pass
                raise
            finally:
                browser.close()
        ok = True
    except KeyboardInterrupt:
        log("interrupted")
    except Exception:  # noqa: BLE001
        traceback.print_exc()
        stack.dump_logs()
        log("FAIL")
    finally:
        stack.close()
        if cleanup:
            cleanup()
    return 0 if ok else 1


