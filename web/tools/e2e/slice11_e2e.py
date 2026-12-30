#!/usr/bin/env python3
"""Slice 11 e2e: group DM create, rename, add member, reload, authz.

Local mode starts the same org-mode stack as features_e2e.py, plus a fourth
account (dave) for the non-member checks:

    IRCD_BIN=/path/to/ircd TOIGHT_SIDECAR_BIN=/path/to/toight-sidecar \\
        python3 tools/e2e/slice11_e2e.py --shots e2e-shots

Checks:
  1. Alice starts a group DM with Bob and Carol. The client JOINs and
     INVITEs. All three exchange a message, a thread reply, and a reaction.
     No accept/join wizard.
  2. Alice renames. Reload keeps the display name, history, unread, and a thread.
  3. Dave gets 404 on /v1/group-dms and cannot read messages before invite.
     After Alice invites him he sees the group DM.
  4. Desktop ~1280 + mobile ~390 screenshots.

Prints "[e2e] PASS" and exits 0 on success. Needs Playwright Chromium.
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import signal
import sys
import traceback
import urllib.parse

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
    main_msg,
    thread_msg,
    to_home,
    tool,
)
from shell_e2e import (  # noqa: E402
    assert_no_horizontal_overflow,
    log,
    nick_for,
    open_channel,
    send,
    shot,
    sign_in_ok,
    tid,
)


class Slice11Stack(FeatureStack):
    def __init__(self, ircd_bin, history_bin, keep=False):
        super().__init__(ircd_bin, history_bin, keep=keep)
        self.accounts["dave"] = secrets.token_urlsafe(18)


class Ctx:
    remote = False


def enc(conv: str) -> str:
    return urllib.parse.quote(conv, safe="")


def group_item(page):
    return page.locator('[data-testid="group-dm-item"]').first


def group_label(page):
    return group_item(page).get_by_test_id("group-dm-label")


def open_group(page):
    item = group_item(page)
    if item.is_hidden():
        if tid(page, "bnav-dms").is_visible():
            tid(page, "bnav-dms").click()
        elif tid(page, "rail-dms").is_visible():
            tid(page, "rail-dms").click()
    expect(item).to_be_visible()
    item.click()
    expect(tid(page, "conversation-title")).to_be_visible()


def assert_no_raw_gdm(page, where):
    title = tid(page, "conversation-title").inner_text()
    if "#gdm-" in title.lower():
        raise AssertionError(f"raw group-DM name in title at {where}: {title}")
    labels = page.locator('[data-testid="group-dm-label"]')
    for i in range(labels.count()):
        text = labels.nth(i).inner_text()
        if "#gdm-" in text.lower():
            raise AssertionError(f"raw group-DM name in sidebar at {where}: {text}")
    body = page.locator("body").inner_text()
    if "#gdm-" in body.lower():
        raise AssertionError(f"raw group-DM name visible at {where}")


def wait_sheet_settled(page):
    """Mobile conversation slides in over 0.22s; shoot after the sheet lands."""
    page.wait_for_function(
        """() => {
          const el = document.querySelector('.app.is-narrow:not(.m-list) .conversation')
            || document.querySelector('.conversation');
          if (!el) return false;
          const t = getComputedStyle(el).transform;
          return !t || t === 'none' || t === 'matrix(1, 0, 0, 1, 0, 0)';
        }""",
        timeout=5000,
    )
    expect(tid(page, "conversation-title")).to_be_visible()
    expect(tid(page, "conv-back")).to_be_visible()


def wait_status(c, method, path, token, want, timeout=20):
    import time

    end = time.time() + timeout
    last = None
    while time.time() < end:
        status, raw = api_call(c, method, path, token=token)
        last = (status, raw)
        if status == want:
            return status, raw
        time.sleep(0.2)
    raise AssertionError(f"{method} {path} wanted {want}, last {last}")


def start_group(alice, others, name=None):
    tid(alice, "new-dm").click()
    expect(tid(alice, "dm-dialog")).to_be_visible()
    for nick in others:
        alice.locator(f'[data-testid="dm-person-add"][data-nick="{nick}"]').click()
    if name:
        tid(alice, "dm-group-name").fill(name)
    expect(tid(alice, "dm-submit")).to_have_text("Start group message")
    tid(alice, "dm-submit").click()
    expect(tid(alice, "dm-dialog")).to_be_hidden()
    expect(tid(alice, "conversation-title")).to_be_visible()


def run_flow(pw, args, stack):
    c = Ctx()
    c.base = stack.url
    c.shots = args.shots
    if c.shots:
        os.makedirs(c.shots, exist_ok=True)
    c.users = {
        "A": ("alice", stack.accounts["alice"]),
        "B": ("bob", stack.accounts["bob"]),
        "C": ("carol", stack.accounts["carol"]),
        "D": ("dave", stack.accounts["dave"]),
    }
    nonce = secrets.token_hex(3)
    watch = FeatureWatch()
    browser = pw.chromium.launch(headless=not args.headed)
    pages = {}
    try:
        for key in ("A", "B", "C", "D"):
            ctx = browser.new_context(ignore_https_errors=True, viewport=DESKTOP)
            page = ctx.new_page()
            watch.attach(page, key)
            sign_in_ok(page, c.base, *c.users[key], None)
            pages[key] = page
        a, b, carol, dave = pages["A"], pages["B"], pages["C"], pages["D"]
        expect(tid(a, "api-notice")).to_be_hidden()

        start_group(a, ["bob", "carol"], name=None)
        expect(tid(a, "invite-notice")).to_have_count(0)
        expect(group_item(a)).to_be_visible()
        assert_no_raw_gdm(a, "alice after create")
        created_label = tid(a, "conversation-title").inner_text()
        if "bob" not in created_label.lower() or "carol" not in created_label.lower():
            raise AssertionError(f"unnamed group DM label should list participants: {created_label}")

        for page, who in ((b, "bob"), (carol, "carol")):
            expect(tid(page, "invite-notice")).to_have_count(0)
            expect(group_item(page)).to_be_visible(timeout=20_000)
            open_group(page)
            assert_no_raw_gdm(page, f"{who} auto-joined")
            log(f"{who} joined without an accept wizard")

        root = f"group hello {nonce}"
        send(a, root)
        expect(main_msg(b, root)).to_be_visible()
        expect(main_msg(carol, root)).to_be_visible()

        tool(main_msg(b, root), "msg-reply")
        expect(tid(b, "thread-panel")).to_be_visible()
        reply = f"group reply {nonce}"
        tid(b, "thread-input").fill(reply)
        tid(b, "thread-input").press("Enter")
        expect(thread_msg(b, reply)).to_be_visible()
        expect(main_msg(a, root).get_by_test_id("thread-link")).to_have_attribute("data-count", "1")

        tool(main_msg(carol, root), "msg-react")
        expect(tid(carol, "reaction-picker")).to_be_visible()
        carol.locator('[data-testid="reaction-option"][data-emoji="🎉"]').click()
        expect(main_msg(a, root).locator('[data-testid="reaction-chip"][data-emoji="🎉"]')).to_be_visible()

        tid(a, "rename-button").click()
        expect(tid(a, "rename-dialog")).to_be_visible()
        renamed = f"Launch crew {nonce}"
        tid(a, "rename-input").fill(renamed)
        tid(a, "rename-submit").click()
        expect(tid(a, "rename-dialog")).to_be_hidden()
        expect(tid(a, "conversation-title")).to_have_text(renamed)
        expect(group_label(a)).to_have_text(renamed)
        expect(tid(b, "conversation-title")).to_have_text(renamed, timeout=35_000)
        assert_no_raw_gdm(a, "alice after rename")
        assert_no_raw_gdm(b, "bob after rename")

        shot(a, c.shots, "slice11-group-1280x800.png")
        shot(b, c.shots, "slice11-bob-1280x800.png")

        token_a = api_token(c, "A")
        token_d = api_token(c, "D")
        status, raw = api_call(c, "GET", "/v1/group-dms", token=token_a)
        assert status == 200, status
        gdms = json.loads(raw)["group_dms"]
        assert gdms, "alice should list the group DM"
        conv = gdms[0]["conv"]
        assert conv.startswith("#gdm-"), conv
        path = f"/v1/group-dms/{enc(conv)}"
        st, _ = api_call(c, "GET", path, token=token_d)
        assert st == 404, f"dave before invite GET group-dm: {st}"
        st, _ = api_call(c, "GET", f"/v1/messages?conv={enc(conv)}", token=token_d)
        assert st == 404, f"dave before invite GET messages: {st}"
        st, raw = api_call(c, "GET", "/v1/group-dms", token=token_d)
        assert st == 200, st
        assert json.loads(raw)["group_dms"] == []
        expect(group_item(dave)).to_have_count(0)

        # Reload keeps name, history, thread.
        sign_in_ok(a, c.base, *c.users["A"], None)
        expect(group_item(a)).to_be_visible(timeout=20_000)
        open_group(a)
        expect(tid(a, "conversation-title")).to_have_text(renamed)
        expect(main_msg(a, root)).to_be_visible()
        main_msg(a, root).get_by_test_id("thread-link").click()
        expect(thread_msg(a, reply)).to_be_visible()
        if tid(a, "thread-close").is_visible():
            tid(a, "thread-close").click()
        elif tid(a, "thread-back").is_visible():
            tid(a, "thread-back").click()

        # Unread: Home keeps the group conversation on screen, so Alice
        # has to open another channel. Then Bob posts; the badge survives reload.
        to_home(a)
        open_channel(a, "#general")
        unread_msg = f"unread ping {nonce}"
        send(b, unread_msg)
        if group_item(a).is_hidden():
            tid(a, "rail-dms").click()
        expect(group_item(a)).to_be_visible(timeout=20_000)
        expect(group_item(a).get_by_test_id("unread-count")).to_be_visible(timeout=20_000)
        expect(group_item(a)).to_have_attribute("data-unread", "true")
        sign_in_ok(a, c.base, *c.users["A"], None)
        if group_item(a).is_hidden():
            tid(a, "rail-dms").click()
        expect(group_item(a)).to_be_visible(timeout=20_000)
        expect(group_item(a)).to_have_attribute("data-unread", "true")
        expect(group_item(a).get_by_test_id("unread-count")).to_be_visible()
        open_group(a)
        expect(main_msg(a, unread_msg)).to_be_visible()
        expect(group_item(a)).to_have_attribute("data-unread", "false")
        log("reload kept group-DM unread until Alice opened it")

        # Add Dave; he joins without an accept wizard and can read.
        tid(a, "invite-button").click()
        expect(tid(a, "invite-dialog")).to_be_visible()
        dave_btn = a.locator('[data-testid="invite-person"][data-nick="dave"]')
        if dave_btn.count():
            dave_btn.click()
        else:
            tid(a, "invite-nick").fill("dave")
            tid(a, "invite-submit").click()
        expect(tid(a, "invite-dialog")).to_be_hidden()
        expect(tid(dave, "invite-notice")).to_have_count(0)
        expect(group_item(dave)).to_be_visible(timeout=20_000)
        open_group(dave)
        expect(main_msg(dave, root)).to_be_visible(timeout=20_000)
        wait_status(c, "GET", path, token_d, 200)
        wait_status(c, "GET", f"/v1/messages?conv={enc(conv)}", token_d, 200)
        log("dave joined after invite")

        a.set_viewport_size(MOBILE)
        if not tid(a, "conv-back").is_visible():
            open_group(a)
        wait_sheet_settled(a)
        assert_no_raw_gdm(a, "alice mobile group")
        assert_no_horizontal_overflow(a, "group dm 390")
        shot(a, c.shots, "slice11-group-390x844.png")
        tid(a, "conv-back").click()
        expect(tid(a, "bottom-nav")).to_be_visible()
        tid(a, "bnav-dms").click()
        expect(group_item(a)).to_be_visible()
        assert_no_raw_gdm(a, "alice mobile dms")
        shot(a, c.shots, "slice11-dms-390x844.png")
        a.set_viewport_size(DESKTOP)

        watch.check()
        log("PASS")
    except Exception:
        if c.shots:
            for key, page in pages.items():
                try:
                    page.screenshot(path=os.path.join(c.shots, f"FAIL-slice11-{key}.png"))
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

    stack = Slice11Stack(ircd_bin, hist_bin, keep=args.keep or os.environ.get("KEEP_TMP") == "1")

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
