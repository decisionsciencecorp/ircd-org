#!/usr/bin/env python3
"""Slice 13 e2e: reload stays signed in, drafts sync, scheduled send delivers.

Local mode starts org-mode ircd with session tickets, the history sidecar
(tickets + scheduled send), and the gateway:

    IRCD_BIN=/path/to/ircd TOIGHT_SIDECAR_BIN=/path/to/toight-sidecar \\
        python3 tools/e2e/slice13_e2e.py --shots e2e-shots

Checks:
  1. Stay signed in, reload, auto-reconnect. No password in Web Storage.
     Sign out revokes (401 on token reuse); reload shows login.
  2. Draft in #general and a thread; reload restores text and sidebar
     pencil; Drafts & sent lists it.
  3. Schedule 5s ahead (sidecar allows any future second; the picker
     itself asks for a minute). Appears in Scheduled; delivers as the
     author; pending row leaves. Edit/cancel before send works.
  4. Second account cannot read/edit/cancel the first account's drafts
     or scheduled messages.
  5. Desktop ~1280 + mobile ~390 screenshots.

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
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from playwright.sync_api import expect, sync_playwright  # noqa: E402

from features_e2e import (  # noqa: E402
    DESKTOP,
    MOBILE,
    FeatureStack,
    FeatureWatch,
    main_msg,
    tool,
)
from shell_e2e import (  # noqa: E402
    assert_no_horizontal_overflow,
    log,
    send,
    shot,
    sign_in_ok,
    tid,
)

SESSION_KEY = "toight.session"
DRAFT_WAIT_MS = 1200


def wait_sheet_settled(page):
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


def session_blob(page):
    return page.evaluate(
        """(key) => {
          const grab = (store) => {
            try { return store.getItem(key); } catch { return null; }
          };
          const dump = (store) => {
            const out = {};
            try {
              for (let i = 0; i < store.length; i++) {
                const k = store.key(i);
                out[k] = store.getItem(k);
              }
            } catch {}
            return out;
          };
          return {
            session: grab(sessionStorage),
            local: grab(localStorage),
            sessionAll: dump(sessionStorage),
            localAll: dump(localStorage),
          };
        }""",
        SESSION_KEY,
    )


def assert_no_password_in_storage(page, password, where):
    blob = session_blob(page)
    packed = json.dumps(blob)
    if password and password in packed:
        raise AssertionError(f"{where}: password appeared in Web Storage")
    raw = blob["local"] or blob["session"]
    if not raw:
        raise AssertionError(f"{where}: no stored session token")
    data = json.loads(raw)
    if set(data) - {"v", "token", "account"}:
        raise AssertionError(f"{where}: unexpected session keys {sorted(data)}")
    if "password" in packed.lower() and password not in packed:
        # token JSON should not grow a password field
        if "password" in (data or {}):
            raise AssertionError(f"{where}: password field in stored session")
    return data["token"]


def sign_in_remember(page, base, account, password):
    page.goto(base + "/")
    expect(tid(page, "login-form")).to_be_visible()
    tid(page, "login-account").fill(account)
    tid(page, "login-password").fill(password)
    tid(page, "login-remember").check()
    tid(page, "login-submit").click()
    expect(tid(page, "app-shell")).to_be_visible()
    expect(tid(page, "self-user")).to_be_visible()


def api(page, method, path, body=None):
    token = session_blob(page)
    raw = token["local"] or token["session"]
    bearer = json.loads(raw)["token"] if raw else ""
    return page.evaluate(
        """async ({method, path, body, bearer}) => {
          const res = await fetch('/api' + path, {
            method,
            headers: {
              authorization: 'Bearer ' + bearer,
              ...(body ? {'content-type': 'application/json'} : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
          });
          let data = null;
          try { data = await res.json(); } catch {}
          return {status: res.status, data};
        }""",
        {"method": method, "path": path, "body": body, "bearer": bearer},
    )


def api_with_token(base, method, path, token, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        base + "/api" + path,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            **({"Content-Type": "application/json"} if body is not None else {}),
        },
    )
    ctx = __import__("ssl")._create_unverified_context()
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=15) as res:
            raw = res.read()
            parsed = json.loads(raw) if raw else None
            return res.status, parsed
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            parsed = json.loads(raw) if raw else None
        except json.JSONDecodeError:
            parsed = None
        return e.code, parsed


def type_draft(page, testid, text):
    box = tid(page, testid)
    box.click()
    box.fill(text)
    box.dispatch_event("input")
    page.wait_for_timeout(DRAFT_WAIT_MS)


def open_general(page):
    item = page.locator('[data-testid="channel-item"][data-channel="#general"]')
    if item.count() and item.first.is_visible():
        item.first.click()
    expect(tid(page, "conversation-title")).to_have_text("#general")


def open_drafts(page, tab="drafts"):
    if tid(page, "drafts-sent-item").is_hidden() and tid(page, "bnav-home").is_visible():
        tid(page, "bnav-home").click()
    tid(page, "drafts-sent-item").click()
    expect(tid(page, "drafts-tabs")).to_be_visible()
    tid(page, f"drafts-tab-{tab}").click()
    expect(tid(page, f"drafts-pane-{tab}")).to_be_visible()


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
            page = ctx.new_page()
            watch.attach(page, key)
            pages[key] = page
        a, b = pages["A"], pages["B"]

        # 1. Stay signed in, reload, no password in storage.
        sign_in_remember(a, base, "alice", alice_pw)
        expect(tid(a, "api-notice")).to_be_hidden()
        token = assert_no_password_in_storage(a, alice_pw, "after login")
        a.reload()
        expect(tid(a, "app-shell")).to_be_visible(timeout=20_000)
        expect(tid(a, "login-form")).to_be_hidden()
        expect(tid(a, "self-user")).to_be_visible()
        assert_no_password_in_storage(a, alice_pw, "after reload")
        shot(a, shots, "slice13-reload-1280x800.png")
        log("reload stayed signed in")

        open_general(a)
        sign_in_ok(b, base, "bob", bob_pw, None)
        open_general(b)

        # 2. Drafts in the channel and a thread.
        chan_draft = f"channel draft {nonce}"
        type_draft(a, "composer-input", chan_draft)
        root = f"thread root {nonce}"
        # Sending the root must not keep the channel draft as the sent line.
        tid(a, "composer-input").fill(root)
        tid(a, "composer-send").click()
        expect(main_msg(a, root)).to_be_visible()
        expect(main_msg(b, root)).to_be_visible(timeout=15_000)
        type_draft(a, "composer-input", chan_draft)
        tool(main_msg(a, root), "msg-reply")
        expect(tid(a, "thread-panel")).to_be_visible()
        thread_draft = f"thread draft {nonce}"
        type_draft(a, "thread-input", thread_draft)
        a.reload()
        expect(tid(a, "app-shell")).to_be_visible(timeout=20_000)
        open_general(a)
        expect(tid(a, "composer-input")).to_have_value(chan_draft, timeout=10_000)
        # Pencil is hidden on the conversation you are already viewing.
        open_drafts(a, "drafts")
        pencil = a.locator('[data-testid="channel-item"][data-channel="#general"] [data-testid="draft-pencil"]')
        expect(pencil).to_be_visible()
        open_general(a)
        tool(main_msg(a, root), "msg-reply")
        expect(tid(a, "thread-input")).to_have_value(thread_draft, timeout=10_000)
        tid(a, "thread-back").click() if tid(a, "thread-back").is_visible() else tid(a, "thread-close").click()
        open_drafts(a, "drafts")
        expect(a.locator('[data-testid="draft-item"]').filter(has_text=chan_draft)).to_be_visible()
        expect(a.locator('[data-testid="draft-item"]').filter(has_text=thread_draft)).to_be_visible()
        shot(a, shots, "slice13-drafts-1280x800.png")
        log("drafts restored after reload")

        # 4 (early). Bob cannot see Alice's drafts.
        bob_drafts = api(b, "GET", "/v1/drafts")
        if bob_drafts["status"] != 200:
            raise AssertionError(f"bob drafts GET {bob_drafts}")
        bob_texts = [d.get("text") for d in (bob_drafts["data"] or {}).get("drafts") or []]
        if chan_draft in bob_texts or thread_draft in bob_texts:
            raise AssertionError("bob can read alice drafts")
        stolen = api(b, "PUT", "/v1/drafts", {"conv": "#general", "text": "bob overwrite"})
        # Bob writing his own draft is allowed; Alice's list must stay hers.
        alice_drafts = api(a, "GET", "/v1/drafts")
        alice_texts = [d.get("text") for d in (alice_drafts["data"] or {}).get("drafts") or []]
        if chan_draft not in alice_texts:
            raise AssertionError("alice draft disappeared")
        if stolen["status"] not in (200, 201, 204):
            log(f"bob own draft put status {stolen['status']}")

        # Clear Alice's composer drafts so later screenshots are clean.
        open_general(a)
        tid(a, "composer-input").fill("")
        tid(a, "composer-input").dispatch_event("input")
        a.wait_for_timeout(DRAFT_WAIT_MS)

        # 3. Schedule 5s ahead via the sidecar (picker minimum is 1 minute).
        due_text = f"scheduled hello {nonce}"
        send_at = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() + 5))
        created = api(a, "POST", "/v1/scheduled", {"conv": "#general", "text": due_text, "send_at": send_at})
        if created["status"] != 201:
            raise AssertionError(f"schedule create {created}")
        due_id = created["data"]["id"]
        open_drafts(a, "scheduled")
        pending = a.locator(f'[data-testid="scheduled-item"][data-id="{due_id}"]')
        expect(pending).to_be_visible()
        expect(pending).to_have_attribute("data-status", "pending")
        shot(a, shots, "slice13-scheduled-1280x800.png")

        # Delivery replaces Alice's IRC session for a moment; the client reconnects.
        # The conversation pane is hidden while Drafts & sent is open.
        open_general(a)
        with watch.expected():
            expect(main_msg(a, due_text)).to_be_visible(timeout=25_000)
            expect(main_msg(b, due_text)).to_be_visible(timeout=25_000)
        sent = api(a, "GET", "/v1/sent")
        sent_texts = [
            ((row.get("message") or {}).get("text") or row.get("text") or "")
            for row in (sent.get("data") or {}).get("sent") or []
        ]
        if due_text not in sent_texts:
            raise AssertionError(f"scheduled delivery not in alice sent list: {sent}")
        a.wait_for_timeout(2500)
        open_drafts(a, "scheduled")
        left = a.locator(f'[data-testid="scheduled-item"][data-id="{due_id}"][data-status="pending"]')
        expect(left).to_have_count(0)
        log("scheduled message delivered as alice")

        # Edit / cancel before send, using the clock (1 hour preset).
        tid(a, "tab-messages").click() if tid(a, "tab-messages").is_visible() else None
        open_general(a)
        edit_text = f"will edit {nonce}"
        tid(a, "composer-input").fill(edit_text)
        expect(tid(a, "composer-schedule")).to_be_visible()
        tid(a, "composer-schedule").click()
        expect(tid(a, "schedule-dialog")).to_be_visible()
        a.locator('[data-testid="schedule-preset"][data-preset="hour"]').click()
        expect(tid(a, "schedule-dialog")).to_be_hidden(timeout=10_000)
        open_drafts(a, "scheduled")
        edit_row = a.locator('[data-testid="scheduled-item"][data-status="pending"]').filter(has_text=edit_text)
        expect(edit_row).to_be_visible()
        edit_row.locator('[data-testid="scheduled-edit"]').click()
        expect(tid(a, "schedule-dialog")).to_be_visible()
        edited = f"edited later {nonce}"
        tid(a, "schedule-text").fill(edited)
        tid(a, "schedule-submit").click()
        expect(tid(a, "schedule-dialog")).to_be_hidden(timeout=10_000)
        expect(a.locator('[data-testid="scheduled-item"]').filter(has_text=edited)).to_be_visible()

        cancel_text = f"will cancel {nonce}"
        open_general(a)
        tid(a, "composer-input").fill(cancel_text)
        tid(a, "composer-schedule").click()
        expect(tid(a, "schedule-dialog")).to_be_visible()
        a.locator('[data-testid="schedule-preset"][data-preset="hour"]').click()
        expect(tid(a, "schedule-dialog")).to_be_hidden(timeout=10_000)
        open_drafts(a, "scheduled")
        cancel_row = a.locator('[data-testid="scheduled-item"][data-status="pending"]').filter(has_text=cancel_text)
        expect(cancel_row).to_be_visible()
        cancel_row.locator('[data-testid="scheduled-cancel"]').click()
        expect(tid(a, "confirm-dialog")).to_be_visible()
        tid(a, "confirm-ok").click()
        expect(a.locator('[data-testid="scheduled-item"][data-status="pending"]').filter(has_text=cancel_text)).to_have_count(0)
        log("edit and cancel before send")

        # 4 continued. Bob cannot touch Alice's remaining pending row.
        alice_sched = api(a, "GET", "/v1/scheduled")
        pending_rows = [r for r in (alice_sched["data"] or {}).get("scheduled") or [] if r.get("status") == "pending"]
        if not pending_rows:
            raise AssertionError("expected alice to still have a pending scheduled row")
        victim = pending_rows[0]["id"]
        bob_list = api(b, "GET", "/v1/scheduled")
        bob_ids = [r.get("id") for r in (bob_list["data"] or {}).get("scheduled") or []]
        if victim in bob_ids:
            raise AssertionError("bob can list alice scheduled row")
        for method, path, body in (
            ("PATCH", f"/v1/scheduled/{victim}", {"send_now": True}),
            ("PATCH", f"/v1/scheduled/{victim}", {"text": "bob"}),
            ("DELETE", f"/v1/scheduled/{victim}", None),
        ):
            hit = api(b, method, path, body)
            if hit["status"] != 404:
                raise AssertionError(f"bob {method} {path} -> {hit}")
        log("bob cannot read or change alice scheduled rows")

        # Mobile shots.
        a.set_viewport_size(MOBILE)
        if tid(a, "conv-back").is_visible():
            tid(a, "conv-back").click()
        if tid(a, "bnav-home").is_visible():
            tid(a, "bnav-home").click()
        wait_sheet_settled(a)
        assert_no_horizontal_overflow(a, "slice13 390 home")
        shot(a, shots, "slice13-home-390x844.png")
        open_drafts(a, "scheduled")
        wait_sheet_settled(a)
        assert_no_horizontal_overflow(a, "slice13 390 scheduled")
        shot(a, shots, "slice13-scheduled-390x844.png")
        a.set_viewport_size(DESKTOP)

        # Sign out revokes; reuse is 401; reload shows login.
        tid(a, "user-menu-button").click()
        tid(a, "sign-out").click()
        expect(tid(a, "login-form")).to_be_visible()
        status, _ = api_with_token(base, "GET", "/v1/session", token)
        # GET /v1/session may not exist; drafts is authenticated.
        status, _ = api_with_token(base, "GET", "/v1/drafts", token)
        if status != 401:
            raise AssertionError(f"revoked token reuse returned {status}, not 401")
        a.reload()
        expect(tid(a, "login-form")).to_be_visible()
        leftover = session_blob(a)
        if leftover["local"] or leftover["session"]:
            raise AssertionError("session token still stored after sign out")
        shot(a, shots, "slice13-signed-out-1280x800.png")
        log("sign out revoked the token")

        watch.check()
        log("PASS")
    except Exception:
        if shots:
            for key, page in pages.items():
                try:
                    page.screenshot(path=os.path.join(shots, f"FAIL-slice13-{key}.png"))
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
    stack.scheduled_send = True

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
