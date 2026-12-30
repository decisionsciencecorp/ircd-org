#!/usr/bin/env python3
"""Slice 19 e2e: notification settings, keyword alerts, following threads,
others' paused state, and the Android notification delivery setting.

    IRCD_BIN=... TOIGHT_SIDECAR_BIN=... python3 tools/e2e/slice19_e2e.py --shots dir

The stack runs with sidecar `[push]` pointed at a loopback mock push service
(as slice10_e2e.py). Bob gets two kinds of alerts, both checked:

  - in-page desktop notifications (a Notification spy, tab hidden, no Push
    API so the page uses them): the client's `alertFor`;
  - Web Push from the sidecar to a mock subscription with keys held here
    (decrypted, `kind` and `root` checked): the sidecar's decision.

Checks:
  1. Group DM: a top-level message alerts Bob (kind `message`).
  2. Threads: a reply in a thread Bob follows alerts him (kind `reply`, with
     `root`); after **Unfollow** (thread pane) a reply does not; the message
     menu and the Threads view follow and unfollow too.
  3. Per conversation: **All new messages** on #general alerts Bob on a
     top-level message; **Reset** in Notification settings removes it.
  4. Keywords: a keyword from Notification settings alerts like a mention,
     is highlighted, and shows in Activity as a keyword item.
  5. Custom quiet hours: equal times are refused; a window around now holds
     back a DM; Alice sees Bob paused (DM list, member list, profile card,
     note above the composer). Turning quiet hours off lets the next DM
     through.
  6. Android delivery setting, with the real android/.../webpush-shim.js and
     a stubbed `window.chatNative`: Standard by default, switching to Private
     replaces the sidecar subscription, Standard unavailable is explained,
     and a missing distributor shows an error with no fallback.
  7. Desktop 1280x800 and mobile 390x844 shots.

Needs Playwright Chromium and `cryptography` (as slice10_e2e.py).
"""

import json
import os
import sys
import time

from parity_e2e import Api, goto_channel, home, reply_in_thread, run, wait_for
from playwright.sync_api import expect
from features_e2e import DESKTOP, MOBILE, dm_item, main_msg, more_menu, open_dm_item, open_new_dm, thread_msg, tool
from shell_e2e import assert_no_horizontal_overflow, channel_item, log, send, shot, tid
from slice10_e2e import BrowserKeys, MockPush, decrypt_aes128gcm
from slice11_e2e import group_item, open_group, start_group
from slice14_e2e import HIDE_TAB, NOTIFY_SPY, SHOW_TAB, mute_general, notes, open_user_menu, sign_in_remember, wait_activity
from slice16_e2e import msgid_of
from slice17_e2e import member, members

HERE = os.path.dirname(os.path.abspath(__file__))
SHIM = open(os.path.join(HERE, "..", "..", "..", "android", "app", "src", "main", "assets", "webpush-shim.js"), encoding="utf-8").read()

# Bob's browser: no Push API, so the page shows in-page notifications (spied).
NO_PUSH = "Object.defineProperty(window, 'PushManager', { value: undefined, configurable: true, writable: true });"

POLL = 45_000  # /v1/people is polled every 30 s.
MOCK = MockPush()

# A stand-in for PushBridge.kt behind window.chatNative, answering like the
# app: `cfg.state` is the delivery state; `cfg.endpoints[mode]` the endpoint
# each mode's distributor returns.
BRIDGE_STUB = """
(() => {
  const cfg = %s;
  const sent = [];
  window.__bridgeSent = sent;
  const listeners = [];
  let stored = null;
  let state = Object.assign({}, cfg.state);
  const reply = (o) => setTimeout(() => listeners.forEach((l) => l({ data: JSON.stringify(o) })), 0);
  window.chatNative = {
    postMessage(text) {
      const m = JSON.parse(text);
      sent.push(m);
      if (m.op === 'hello') reply({ event: 'state', permission: 'granted' });
      else if (m.op === 'permission') reply({ id: m.id, ok: true, result: 'granted' });
      else if (m.op === 'get') reply({ id: m.id, ok: true, result: stored });
      else if (m.op === 'subscribe') {
        const can = state.mode === 'standard' ? state.standard : state.private;
        if (!can) {
          state.error = state.mode === 'standard' ? 'standard-unavailable' : 'no-distributor';
          reply({ id: m.id, ok: false, error: state.error });
        } else {
          stored = Object.assign({ vapid: m.vapid }, cfg.endpoints[state.mode]);
          state.error = null;
          reply({ id: m.id, ok: true, result: stored });
        }
      } else if (m.op === 'unsubscribe') {
        stored = null;
        reply({ id: m.id, ok: true, result: true });
      } else if (m.op === 'delivery') reply({ id: m.id, ok: true, result: state });
      else if (m.op === 'set-delivery') {
        if (m.mode !== state.mode) stored = null;
        state = Object.assign({}, state, { mode: m.mode, error: null });
        reply({ id: m.id, ok: true, result: state });
      }
    },
    addEventListener(type, fn) {
      if (type === 'message') listeners.push(fn);
    },
  };
})();
"""


def configure(stack):
    stack.enable_push = True
    MOCK.start()
    return MOCK.close


class Alerts:
    """Bob's in-page notifications and his mock Web Push subscription."""

    def __init__(self, c, page, api):
        self.c, self.page, self.api = c, page, api
        self.keys = BrowserKeys()
        self.path = f"/ok/bob-{c.nonce}"
        body = {
            "endpoint": f"http://127.0.0.1:{MOCK.port}{self.path}",
            "p256dh": self.keys.p256dh,
            "auth": self.keys.auth_b64,
            "label": "e2e-bob",
        }
        status, raw = api.raw("POST", "/v1/push/subscribe", body)
        assert status == 201, (status, raw)
        self.mark()

    def posts(self):
        return [p for p in MOCK.snapshot() if p["path"] == self.path]

    def mark(self):
        self.n_notes = len(notes(self.page))
        self.n_push = len(self.posts())

    def hide(self):
        self.page.evaluate(HIDE_TAB)
        self.mark()

    def show(self):
        self.page.evaluate(SHOW_TAB)

    def _note(self, text):
        return [n for n in notes(self.page)[self.n_notes:] if text in n.get("body", "") or text in n.get("title", "")]

    def expect(self, text, kind, conv=None):
        """One in-page note mentioning `text` and one push of `kind`."""
        wait_for(lambda: self._note(text), f"in-page notification for {text!r}", 30)
        hits = wait_for(lambda: self.posts()[self.n_push:], f"{kind} push for {text!r}", 30)
        assert len(hits) == 1, f"expected one push, got {len(hits)}"
        payload = json.loads(decrypt_aes128gcm(self.keys.private, self.keys.auth, hits[0]["body"]))
        assert payload.get("kind") == kind, payload
        if conv is not None:
            assert payload.get("conv") == conv, payload
        assert "body" not in payload, payload  # push_preview = false
        self.mark()
        return payload

    def expect_none(self, text, settle_s=6):
        """No note for `text` and no push. Call after a later message has alerted, or let it settle."""
        time.sleep(settle_s)
        assert not self._note(text), f"unexpected in-page notification: {self._note(text)}"
        extra = self.posts()[self.n_push:]
        assert not extra, f"unexpected push: {[decrypt_aes128gcm(self.keys.private, self.keys.auth, p['body']) for p in extra]}"


def sentinel(c, alerts, tag):
    """A mention of Bob in #general that must alert: proves earlier messages were ingested."""
    text = f"@bob sentinel {tag} {c.nonce}"
    send(c.a, text)
    alerts.expect(text, "mention", "#general")


def open_settings(page, quiet=False):
    if quiet:
        open_user_menu(page)
        tid(page, "dnd-preset-quiet").click()
    else:
        open_user_menu(page)
        tid(page, "user-menu-notifications").click()
    expect(tid(page, "notify-settings-dialog")).to_be_visible()


def save_settings(page):
    tid(page, "notify-settings-save").click()
    expect(tid(page, "notify-settings-dialog")).to_be_hidden(timeout=10_000)


def notify_menu(page):
    if tid(page, "notify-button").is_visible():
        tid(page, "notify-button").click()
    else:
        tid(page, "header-more").click()
        tid(page, "header-menu-notifications").click()
    expect(tid(page, "notify-menu")).to_be_visible()


def local_hhmm(page, minutes):
    """The page's local clock `minutes` from now, as HH:MM."""
    return page.evaluate(
        """(m) => { const d = new Date(Date.now() + m * 60000);
                    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }""",
        minutes,
    )


def following(api, root):
    data = api("GET", "/v1/threads/following?limit=1000")
    return root in data["roots"], root in data["unfollowed"]


# --------------------------------------------------------------------------- flow


def flow(c):
    a, b, carol, n = c.a, c.b, c.pages["C"], c.nonce
    bob_api = c.api["B"]
    alerts = Alerts(c, b, bob_api)
    for page in (a, b, carol):
        goto_channel(page, "#general")

    # 1. Group DM: top-level messages alert (group DMs default to all new messages).
    start_group(a, ["bob", "carol"])
    expect(group_item(b)).to_be_visible(timeout=20_000)
    open_group(b)
    goto_channel(b, "#general")
    alerts.hide()
    gdm = f"group plans {n}"
    send(a, gdm)
    p = alerts.expect(gdm, "message")
    assert p["conv"].lower().startswith("#gdm-"), p
    alerts.show()
    log("group DM message alerted (kind message)")

    # 2. Threads: followed reply alerts, unfollowed does not.
    goto_channel(a, "#general")
    root_text = f"release checklist {n}"
    send(a, root_text)
    root_b = main_msg(b, root_text)
    expect(root_b).to_be_visible(timeout=15_000)
    root = msgid_of(root_b)
    tool(root_b, "msg-reply")
    expect(tid(b, "thread-panel")).to_be_visible()
    expect(tid(b, "thread-follow")).to_have_attribute("data-following", "false")
    reply_in_thread(b, f"I'll take step two {n}")
    expect(tid(b, "thread-follow")).to_have_attribute("data-following", "true", timeout=15_000)
    expect(tid(b, "thread-follow")).to_have_text("Unfollow")
    wait_for(lambda: following(bob_api, root)[0], "bob follows after replying")
    c.shot(b, "thread-following")

    tool(main_msg(a, root_text), "msg-reply")
    expect(tid(a, "thread-panel")).to_be_visible()
    alerts.hide()
    followed = f"step one done {n}"
    reply_in_thread(a, followed)
    p = alerts.expect(followed, "reply", "#general")
    assert p.get("root") == root, p
    alerts.show()
    log("followed thread reply alerted (kind reply, root set)")

    tid(b, "thread-follow").click()
    expect(tid(b, "thread-follow")).to_have_attribute("data-following", "false")
    expect(tid(b, "thread-follow")).to_have_text("Follow")
    wait_for(lambda: following(bob_api, root) == (False, True), "unfollow stored")
    alerts.hide()
    unfollowed = f"step three done {n}"
    reply_in_thread(a, unfollowed)
    expect(thread_msg(a, unfollowed)).to_be_visible()
    sentinel(c, alerts, "unfollowed")
    alerts.expect_none(unfollowed, settle_s=1)
    alerts.show()
    log("unfollowed thread reply stayed quiet")

    # The message menu and the Threads view follow and unfollow too.
    tid(b, "thread-close").click()
    more_menu(b, main_msg(b, root_text), "msg-menu-follow")
    wait_for(lambda: following(bob_api, root) == (True, False), "follow from the message menu")
    tid(b, "nav-threads").click()
    item = b.locator(f'[data-testid="threads-item"][data-root="{root}"]')
    expect(item).to_be_visible(timeout=15_000)
    btn = item.get_by_test_id("threads-follow")
    expect(btn).to_have_attribute("data-following", "true")
    c.shot(b, "threads-view")
    btn.click()
    expect(btn).to_have_attribute("data-following", "false")
    wait_for(lambda: following(bob_api, root) == (False, True), "unfollow from the Threads view")
    btn.click()
    expect(btn).to_have_attribute("data-following", "true")
    wait_for(lambda: following(bob_api, root) == (True, False), "follow from the Threads view")
    tid(a, "thread-close").click()
    log("message menu and Threads view follow / unfollow")

    # 3. Per conversation: All new messages, then Reset in settings.
    goto_channel(b, "#general")
    notify_menu(b)
    expect(tid(b, "notify-level-default")).to_have_attribute("data-checked", "true")
    expect(tid(b, "conv-menu-mute")).to_be_visible()  # mute choices stay alongside
    c.shot(b, "notify-menu")
    tid(b, "notify-level-all").click()
    expect(tid(b, "notify-button")).to_have_attribute("data-level", "all", timeout=10_000)
    levels = bob_api("GET", "/v1/notify-levels")["levels"]
    assert {"conv": "#general", "level": "all"} in levels, levels
    alerts.hide()
    everything = f"lunch is here {n}"
    send(a, everything)
    alerts.expect(everything, "message", "#general")
    alerts.show()

    open_settings(b)
    row = b.locator('[data-testid="notify-exception"][data-conv="#general"]')
    expect(row).to_be_visible()
    expect(row.get_by_test_id("notify-exception-what")).to_contain_text("All new messages")
    c.shot(b, "settings-exceptions")
    row.get_by_test_id("notify-exception-reset").click()
    expect(row).to_have_count(0, timeout=10_000)
    tid(b, "notify-settings-cancel").click()
    expect(tid(b, "notify-button")).to_have_attribute("data-level", "", timeout=10_000)
    assert bob_api("GET", "/v1/notify-levels")["levels"] == [], "reset kept the level"
    alerts.hide()
    plain = f"coffee later {n}"
    send(a, plain)
    sentinel(c, alerts, "default-level")
    alerts.expect_none(plain, settle_s=1)
    alerts.show()
    log("All new messages alerted; Reset returned to the default")

    # 4. Keywords.
    kw = f"kiwi{n}"
    open_settings(b)
    tid(b, "keyword-input").fill(kw)
    tid(b, "keyword-add").click()
    expect(b.locator(f'[data-testid="keyword-item"][data-keyword="{kw}"]')).to_be_visible()
    c.shot(b, "settings-keywords")
    save_settings(b)
    prefs = bob_api("GET", "/v1/preferences/notifications")
    assert kw in [k.lower() for k in prefs["keywords"]], prefs
    alerts.hide()
    kw_text = f"the {kw.upper()} build is green {n}"
    send(a, kw_text)
    alerts.expect(kw_text, "mention", "#general")
    alerts.show()
    hit = main_msg(b, kw_text).get_by_test_id("keyword-hit")
    expect(hit).to_have_text(kw.upper())
    c.shot(b, "keyword-highlight")
    item = wait_activity(b, "keyword", kw_text)
    expect(item).to_be_visible()
    c.shot(b, "activity-keyword")
    goto_channel(b, "#general")
    log("keyword alerted like a mention, highlighted, and listed in Activity")

    # 5. Custom quiet hours, visible to Alice.
    open_settings(b, quiet=True)
    expect(tid(b, "quiet-enabled")).to_be_checked()
    expect(tid(b, "quiet-start")).to_have_value("22:00")
    expect(tid(b, "quiet-end")).to_have_value("08:00")
    tid(b, "quiet-end").fill("22:00")
    tid(b, "notify-settings-save").click()
    expect(tid(b, "notify-settings-error")).to_contain_text("different start and end")
    start, end = local_hhmm(b, -60), local_hhmm(b, 60)
    tid(b, "quiet-start").fill(start)
    tid(b, "quiet-end").fill(end)
    c.shot(b, "settings-quiet")
    save_settings(b)
    expect(tid(b, "self-dnd")).to_be_visible(timeout=15_000)
    open_user_menu(b)
    expect(tid(b, "dnd-preset-quiet")).to_contain_text(f"{start}–{end}")
    b.keyboard.press("Escape")
    prefs = bob_api("GET", "/v1/preferences/notifications")
    assert prefs["quiet_start"] == start and prefs["quiet_end"] == end, prefs

    open_new_dm(a, "bob")
    expect(tid(a, "paused-note")).to_be_visible(timeout=POLL)
    expect(tid(a, "paused-note")).to_have_attribute("data-nick", "bob")
    expect(tid(a, "paused-note-text")).to_contain_text("paused notifications")
    expect(dm_item(a, "bob").get_by_test_id("dm-paused")).to_be_visible()
    c.shot(a, "paused-dm")
    alerts.hide()
    quiet_dm = f"are you around {n}"
    send(a, quiet_dm)
    alerts.expect_none(quiet_dm, settle_s=8)
    alerts.show()
    goto_channel(a, "#general")
    members(a)
    expect(member(a, "bob").get_by_test_id("member-paused")).to_be_visible()
    a.locator('[data-testid="avatar"][data-where="member"][data-account="bob"]').click()
    expect(tid(a, "profile-card-paused")).to_be_visible()
    c.shot(a, "paused-profile")
    a.keyboard.press("Escape")
    log("quiet hours held back a DM; Alice sees Bob paused")

    # Mobile, while Bob is paused.
    a.set_viewport_size(MOBILE)
    home(a)
    if tid(a, "bnav-dms").is_visible():
        tid(a, "bnav-dms").click()
    expect(dm_item(a, "bob")).to_be_visible()
    c.mobile(a, "paused-dms")
    dm_item(a, "bob").click()
    expect(tid(a, "paused-note")).to_be_visible()
    c.mobile(a, "paused-dm")
    a.set_viewport_size(DESKTOP)

    b.set_viewport_size(MOBILE)
    open_settings(b)
    c.mobile(b, "settings")
    tid(b, "notify-settings-cancel").click()
    goto_channel(b, "#general")
    notify_menu(b)
    c.mobile(b, "notify-menu")
    b.keyboard.press("Escape")
    b.set_viewport_size(DESKTOP)

    open_settings(b)
    tid(b, "quiet-enabled").uncheck()
    save_settings(b)
    expect(tid(b, "self-dnd")).to_be_hidden(timeout=15_000)
    goto_channel(b, "#general")
    open_dm_item(a, "bob")
    alerts.hide()
    after = f"ok, back now? {n}"
    send(a, after)
    alerts.expect(after, "dm", "@alice")
    alerts.show()
    expect(tid(a, "paused-note")).to_be_hidden(timeout=POLL)
    log("quiet hours off: the next DM alerted and the paused note went away")

    # Old selectors still work: the user-menu quiet preset opens settings, mute stays.
    mute_general(b)
    expect(tid(b, "mute-button")).to_have_text("Unmute", timeout=10_000)

    # 6. Android delivery setting.
    android_delivery(c)


def android_page(c, state, tag):
    """Carol in a fresh context with the real shim over a stubbed app bridge."""
    keys = {mode: BrowserKeys() for mode in ("standard", "private")}
    endpoints = {
        mode: {
            "endpoint": f"http://127.0.0.1:{MOCK.port}/ok/android-{mode}-{tag}-{c.nonce}",
            "p256dh": k.p256dh,
            "auth": k.auth_b64,
        }
        for mode, k in keys.items()
    }
    ctx = c.browser.new_context(ignore_https_errors=True, viewport=DESKTOP)
    ctx.add_init_script(BRIDGE_STUB % json.dumps({"state": state, "endpoints": endpoints}))
    ctx.add_init_script(SHIM)
    page = ctx.new_page()
    c.watch.attach(page, f"android-{tag}")
    sign_in_remember(page, c.base, "carol", c.stack.accounts["carol"])
    expect(channel_item(page, "#general")).to_be_visible(timeout=15_000)
    return ctx, page, endpoints


def carol_endpoints(api, tag):
    rows = api("GET", "/v1/push/subscriptions")["subscriptions"]
    return sorted(r["endpoint"].split("/ok/")[-1] for r in rows if f"-{tag}-" in r["endpoint"])


def bridge_ops(page, op):
    return page.evaluate("(op) => window.__bridgeSent.filter((m) => m.op === op)", op)


def android_delivery(c):
    carol_api = Api(c, "C")
    n = c.nonce

    # Standard by default, then switch to Private.
    ctx, page, _ = android_page(c, {"mode": "standard", "standard": True, "private": True, "error": None}, "switch")
    wait_for(lambda: carol_endpoints(carol_api, "switch") == [f"android-standard-switch-{n}"], "standard subscription", 30)
    open_settings(page)
    expect(tid(page, "push-delivery")).to_be_visible()
    expect(tid(page, "push-delivery-standard")).to_be_checked()
    expect(tid(page, "push-delivery-standard-unavailable")).to_be_hidden()
    expect(tid(page, "push-delivery-status")).to_contain_text("Standard")
    c.shot(page, "android-delivery")
    tid(page, "push-delivery-private").click()
    expect(tid(page, "push-delivery")).to_have_attribute("data-busy", "false", timeout=30_000)
    expect(tid(page, "push-delivery-private")).to_be_checked()
    expect(tid(page, "push-delivery-error")).to_be_hidden()
    wait_for(lambda: carol_endpoints(carol_api, "switch") == [f"android-private-switch-{n}"], "private replaced standard", 30)
    assert [m["mode"] for m in bridge_ops(page, "set-delivery")] == ["private"]
    page.set_viewport_size(MOBILE)
    page.wait_for_timeout(300)
    assert_no_horizontal_overflow(page, "android delivery 390")
    shot(page, c.shots, "slice19-android-delivery-390x844.png")
    tid(page, "notify-settings-cancel").click()
    ctx.close()
    log("Android delivery: Standard by default; Private replaced the sidecar subscription")

    # No Google Play services: Standard unavailable, Private offered.
    ctx, page, _ = android_page(
        c, {"mode": "standard", "standard": False, "private": True, "error": "standard-unavailable"}, "noplay"
    )
    open_settings(page)
    expect(tid(page, "push-delivery-standard-unavailable")).to_be_visible(timeout=15_000)
    expect(tid(page, "push-delivery-error")).to_contain_text("Google Play services")
    c.shot(page, "android-standard-unavailable")
    tid(page, "push-delivery-private").click()
    expect(tid(page, "push-delivery")).to_have_attribute("data-busy", "false", timeout=30_000)
    expect(tid(page, "push-delivery-private")).to_be_checked()
    wait_for(lambda: carol_endpoints(carol_api, "noplay") == [f"android-private-noplay-{n}"], "private without Play services", 30)
    ctx.close()
    log("Android delivery: Standard unavailable explained, Private works")

    # Private with no distributor app: an error, and never back to Google.
    ctx, page, _ = android_page(c, {"mode": "standard", "standard": True, "private": False, "error": None}, "nodist")
    wait_for(lambda: carol_endpoints(carol_api, "nodist") == [f"android-standard-nodist-{n}"], "standard subscription", 30)
    open_settings(page)
    tid(page, "push-delivery-private").click()
    expect(tid(page, "push-delivery")).to_have_attribute("data-busy", "false", timeout=30_000)
    expect(tid(page, "push-delivery-error")).to_contain_text("UnifiedPush app")
    expect(tid(page, "push-delivery-private")).to_be_checked()
    expect(tid(page, "push-delivery")).to_have_attribute("data-mode", "private")
    assert [m["mode"] for m in bridge_ops(page, "set-delivery")] == ["private"], bridge_ops(page, "set-delivery")
    assert carol_endpoints(carol_api, "nodist") == [], "old Standard subscription should be gone"
    c.shot(page, "android-no-distributor")
    ctx.close()
    log("Android delivery: missing distributor reported, no silent fallback")


if __name__ == "__main__":
    sys.exit(
        run(
            "slice19",
            __doc__,
            flow,
            users=("alice", "bob", "carol"),
            configure=configure,
            init_scripts={"B": [NOTIFY_SPY, NO_PUSH]},
            launch_args=["--ignore-certificate-errors"],  # the service worker needs it in the lab
        )
    )
