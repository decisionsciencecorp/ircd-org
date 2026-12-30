#!/usr/bin/env python3
"""Slice 14 e2e: @channel/@here, mute, DND, and desktop notification gating.

Local mode starts org-mode ircd with session tickets, the history sidecar,
and the gateway:

    IRCD_BIN=/path/to/ircd TOIGHT_SIDECAR_BIN=/path/to/toight-sidecar \\
        python3 tools/e2e/slice14_e2e.py --shots e2e-shots

Checks:
  1. Alice sends @channel and @here in #general; Bob sees a highlight and
     Activity entries tagged @channel / @here.
  2. Bob mutes #general; Alice posts; the channel stays dimmed with no
     unread badge; reload keeps the mute.
  3. Bob enables DND for 30 minutes; the crescent shows; a hidden-tab DM
     does not dispatch a desktop notification; Resume lets the next DM
     dispatch.
  4. Desktop ~1280 and mobile ~390 screenshots.

Prints "[e2e] PASS" and exits 0 on success. Needs Playwright Chromium.
"""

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

from features_e2e import DESKTOP, MOBILE, FeatureStack, FeatureWatch, open_new_dm  # noqa: E402
from shell_e2e import (  # noqa: E402
    assert_no_horizontal_overflow,
    channel_item,
    log,
    send,
    shot,
    tid,
)

NOTIFY_SPY = """
(() => {
  window.__deskNotes = [];
  function Spy(title, opts) {
    window.__deskNotes.push({ title: String(title || ''), body: String((opts && opts.body) || '') });
    this.close = function () {};
    this.onclick = null;
  }
  Spy.permission = 'granted';
  Spy.requestPermission = function () { return Promise.resolve('granted'); };
  window.Notification = Spy;
})();
"""

HIDE_TAB = """
() => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  document.dispatchEvent(new Event('visibilitychange'));
}
"""

SHOW_TAB = """
() => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  document.dispatchEvent(new Event('visibilitychange'));
}
"""


def sign_in_remember(page, base, account, password):
    page.goto(base + "/")
    expect(tid(page, "login-form")).to_be_visible()
    tid(page, "login-account").fill(account)
    tid(page, "login-password").fill(password)
    tid(page, "login-remember").check()
    tid(page, "login-submit").click()
    expect(tid(page, "app-shell")).to_be_visible()
    expect(tid(page, "self-user")).to_be_visible()


def open_general(page):
    if tid(page, "conv-back").is_visible():
        tid(page, "conv-back").click()
    if tid(page, "rail-home").is_visible():
        tid(page, "rail-home").click()
    elif tid(page, "bnav-home").is_visible():
        tid(page, "bnav-home").click()
    item = channel_item(page, "#general")
    expect(item).to_be_visible()
    item.click()
    expect(tid(page, "conversation-title")).to_have_text("#general")


def open_activity(page):
    if tid(page, "conv-back").is_visible() and not tid(page, "rail-activity").is_visible():
        tid(page, "conv-back").click()
    if tid(page, "rail-activity").is_visible():
        tid(page, "rail-activity").click()
    else:
        expect(tid(page, "bottom-nav")).to_be_visible()
        tid(page, "bnav-activity").click()
    expect(tid(page, "view-title")).to_have_text("Activity")


def notes(page):
    return page.evaluate("() => window.__deskNotes || []")


def hide_tab(page):
    page.evaluate(HIDE_TAB)


def show_tab(page):
    page.evaluate(SHOW_TAB)


def wait_activity(page, kind, text, timeout_s=15):
    deadline = time.time() + timeout_s
    last = None
    while time.time() < deadline:
        open_activity(page)
        item = page.locator(f'[data-testid="activity-item"][data-kind="{kind}"]').filter(has_text=text)
        if item.count():
            return item.first
        last = page.locator('[data-testid="activity-item"]').all_inner_texts()
        page.wait_for_timeout(400)
    raise AssertionError(f"no Activity {kind} for {text!r}: {last}")


def mute_general(page):
    open_general(page)
    if tid(page, "mute-button").is_visible():
        tid(page, "mute-button").click()
        expect(tid(page, "mute-menu")).to_be_visible()
        tid(page, "conv-menu-mute").click()
    else:
        tid(page, "header-more").click()
        expect(tid(page, "header-menu")).to_be_visible()
        tid(page, "conv-menu-mute").click()
    expect(channel_item(page, "#general")).to_have_attribute("data-muted", "true", timeout=10_000)


def open_user_menu(page):
    # The me button lives in the sidebar. On a phone, Activity / Later cover it.
    if not tid(page, "user-menu-button").is_visible():
        if tid(page, "conv-back").is_visible():
            tid(page, "conv-back").click()
        if tid(page, "bnav-home").is_visible():
            tid(page, "bnav-home").click()
    expect(tid(page, "user-menu-button")).to_be_visible()
    if tid(page, "user-menu").is_hidden():
        tid(page, "user-menu-button").click()
    expect(tid(page, "user-menu")).to_be_visible()


def run_flow(pw, args, stack):
    base = stack.url
    shots = args.shots
    if shots:
        os.makedirs(shots, exist_ok=True)
    nonce = secrets.token_hex(3)
    watch = FeatureWatch()
    browser = pw.chromium.launch(headless=not args.headed)
    pages = {}
    try:
        alice_pw = stack.accounts["alice"]
        bob_pw = stack.accounts["bob"]
        for key, account, password in (("A", "alice", alice_pw), ("B", "bob", bob_pw)):
            ctx = browser.new_context(ignore_https_errors=True, viewport=DESKTOP)
            ctx.add_init_script(NOTIFY_SPY)
            page = ctx.new_page()
            watch.attach(page, key)
            pages[key] = page
        a, b = pages["A"], pages["B"]

        sign_in_remember(a, base, "alice", alice_pw)
        sign_in_remember(b, base, "bob", bob_pw)
        expect(tid(a, "api-notice")).to_be_hidden()
        expect(tid(b, "api-notice")).to_be_hidden()
        open_general(a)
        open_general(b)

        # 1. Broadcast mentions highlight and land in Activity.
        chan_text = f"@channel standup {nonce}"
        send(a, chan_text)
        expect(b.locator('[data-testid="message-text"]').filter(has_text=chan_text)).to_be_visible(timeout=15_000)
        expect(b.locator(".msg.mentions-self").filter(has_text=chan_text)).to_be_visible()
        expect(b.locator('[data-testid="mention-self"][data-nick="channel"]')).to_be_visible()
        here_text = f"@here ping {nonce}"
        send(a, here_text)
        expect(b.locator('[data-testid="message-text"]').filter(has_text=here_text)).to_be_visible(timeout=15_000)
        expect(b.locator(".msg.mentions-self").filter(has_text=here_text)).to_be_visible()
        shot(b, shots, "slice14-broadcast-1280x800.png")
        item = wait_activity(b, "broadcast", chan_text)
        expect(item.locator('[data-testid="activity-tag"]')).to_have_text("@channel")
        here_item = wait_activity(b, "here", here_text)
        expect(here_item.locator('[data-testid="activity-tag"]')).to_have_text("@here")
        shot(b, shots, "slice14-activity-1280x800.png")
        log("broadcast mentions highlighted and listed in Activity")

        # 2. Mute #general: dimmed, no unread badge, survives reload.
        mute_general(b)
        open_new_dm(b, "alice")
        muted_ping = f"muted ping {nonce}"
        send(a, muted_ping)
        if tid(b, "rail-home").is_visible():
            tid(b, "rail-home").click()
        muted_row = channel_item(b, "#general")
        expect(muted_row).to_be_visible()
        expect(muted_row).to_have_attribute("data-muted", "true")
        expect(muted_row).to_have_attribute("data-unread", "false")
        expect(muted_row.locator('[data-testid="unread-count"]')).to_have_count(0)
        expect(muted_row.locator('[data-testid="unread-mentions"]')).to_have_count(0)
        expect(muted_row.locator('[data-testid="muted-glyph"]')).to_be_visible()
        open_general(b)
        expect(tid(b, "mute-button")).to_have_text("Unmute")
        expect(b.locator('[data-testid="message-text"]').filter(has_text=muted_ping)).to_be_visible()
        shot(b, shots, "slice14-mute-1280x800.png")
        b.reload()
        expect(tid(b, "app-shell")).to_be_visible(timeout=20_000)
        expect(tid(b, "login-form")).to_be_hidden()
        if tid(b, "rail-home").is_visible():
            tid(b, "rail-home").click()
        expect(channel_item(b, "#general")).to_have_attribute("data-muted", "true", timeout=15_000)
        expect(channel_item(b, "#general")).to_have_attribute("data-unread", "false")
        log("mute dimmed the channel, hid the unread badge, and survived reload")

        # 3. DND crescent + hidden-tab desktop notification gating.
        open_user_menu(b)
        tid(b, "dnd-preset-30m").click()
        expect(tid(b, "self-dnd")).to_be_visible(timeout=10_000)
        expect(tid(b, "user-menu-button")).to_have_attribute("data-dnd", "true")
        shot(b, shots, "slice14-dnd-1280x800.png")
        before = len(notes(b))
        hide_tab(b)
        dnd_dm = f"dnd hidden {nonce}"
        open_new_dm(a, "bob")
        send(a, dnd_dm)
        b.wait_for_timeout(1500)
        if len(notes(b)) != before:
            raise AssertionError(f"DND still dispatched a desktop notification: {notes(b)}")
        show_tab(b)
        open_user_menu(b)
        expect(tid(b, "dnd-resume")).to_be_visible()
        tid(b, "dnd-resume").click()
        expect(tid(b, "self-dnd")).to_be_hidden(timeout=10_000)
        hide_tab(b)
        resumed = f"resumed hidden {nonce}"
        send(a, resumed)
        deadline = time.time() + 10
        while time.time() < deadline and not any(resumed in (n.get("body") or "") or resumed in (n.get("title") or "") for n in notes(b)):
            b.wait_for_timeout(200)
        if not any(resumed in (n.get("body") or "") or resumed in (n.get("title") or "") for n in notes(b)):
            raise AssertionError(f"resume did not dispatch a desktop notification: {notes(b)}")
        show_tab(b)
        log("DND suppressed desktop notifications and resume restored them")

        # 4. Mobile shots of mute + DND + Activity.
        b.set_viewport_size(MOBILE)
        if tid(b, "conv-back").is_visible():
            tid(b, "conv-back").click()
        expect(tid(b, "bottom-nav")).to_be_visible()
        tid(b, "bnav-home").click()
        expect(channel_item(b, "#general")).to_have_attribute("data-muted", "true")
        assert_no_horizontal_overflow(b, "mute 390")
        shot(b, shots, "slice14-mute-390x844.png")
        tid(b, "bnav-activity").click()
        expect(tid(b, "view-title")).to_have_text("Activity")
        assert_no_horizontal_overflow(b, "activity 390")
        shot(b, shots, "slice14-activity-390x844.png")
        open_user_menu(b)
        tid(b, "dnd-preset-30m").click()
        expect(tid(b, "self-dnd")).to_be_visible(timeout=10_000)
        shot(b, shots, "slice14-dnd-390x844.png")

        # 5. Slash commands drive the same mute and DND state.
        b.set_viewport_size(DESKTOP)
        open_general(b)
        box = tid(b, "composer-input")
        box.fill("/dnd off")
        box.press("Enter")
        expect(tid(b, "self-dnd")).to_be_hidden(timeout=10_000)
        box.fill("/dnd 1h")
        box.press("Enter")
        expect(tid(b, "self-dnd")).to_be_visible(timeout=10_000)
        box.fill("/mute")
        box.press("Enter")
        expect(tid(b, "mute-button")).to_have_text("Mute", timeout=10_000)
        box.fill("/mute")
        box.press("Enter")
        expect(tid(b, "mute-button")).to_have_text("Unmute", timeout=10_000)
        log("/mute and /dnd slash commands work")

        watch.check()
        log("PASS")
    except Exception:
        if shots:
            for key, page in pages.items():
                try:
                    page.screenshot(path=os.path.join(shots, f"FAIL-slice14-{key}.png"))
                except Exception:  # noqa: BLE001
                    pass
        raise
    finally:
        browser.close()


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

    stack = FeatureStack(ircd_bin, hist_bin, keep=args.keep or os.environ.get("KEEP_TMP") == "1")
    stack.session_tickets = True

    def on_term(_sig, _frm):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, on_term)
    ok = False
    try:
        stack.start()
        with sync_playwright() as pw:
            run_flow(pw, args, stack)
        ok = True
    except KeyboardInterrupt:
        log("interrupted")
    except Exception:  # noqa: BLE001
        traceback.print_exc()
        stack.dump_logs()
        log("FAIL")
    finally:
        stack.close()
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
