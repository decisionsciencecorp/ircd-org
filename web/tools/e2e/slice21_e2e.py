#!/usr/bin/env python3
"""Slice 21 e2e: live updates, reminders, broadcast replies, link previews.

    IRCD_BIN=... TOIGHT_SIDECAR_BIN=... python3 tools/e2e/slice21_e2e.py --shots dir

The harness runs the sidecar with `[link_previews] allow_private = true` and
starts a small local HTTP site (OpenGraph HTML and a PNG) on 127.0.0.1.
Checks:

1. Live updates: Alice's status and a bookmark she adds reach Bob within 5 s
   (change feed, not the 15 s poll).
2. Reminders: "Remind me about this" from the message menu (a preset), then
   moved a few seconds ahead; it fires (notice and Later badge), shows as
   due in Later, and is completed there.
3. Broadcast reply: a thread reply with "Also send to #general" shows in the
   thread and in the timeline (marker, View thread) for both users, also
   after a reload.
4. Link previews: a message linking the local site gets a card with title,
   description, site, and the image served by the sidecar (the browser never
   contacts the site). The per-account setting hides cards and is stored on
   the sidecar; the author removes the previews; an older reply stays clean.
5. Desktop (1280x800) and mobile (390x844) screenshots.
"""

import re
import struct
import sys
import threading
import time
import zlib
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote

from parity_e2e import goto_channel, home, reload_app, run, wait_for
from playwright.sync_api import expect
from features_e2e import DESKTOP, MOBILE, api_call, main_list, main_msg, more_menu, thread_msg, tool
from shell_e2e import log, send, tid
from slice14_e2e import open_user_menu

POLL = 30_000
LIVE = 5_000  # live updates must arrive within this
SITE_TITLE = "Quarterly launch plan"
SITE_DESC = "Dates, owners, and the rollout checklist for the spring launch."
SITE_NAME = "Lab Wiki"


def enc(s):
    return quote(s, safe="")


def png(size=64):
    """A small PNG: an orange square on teal."""
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    rows = []
    for y in range(size):
        row = bytearray(b"\x00")
        for x in range(size):
            inside = size // 4 <= x < 3 * size // 4 and size // 4 <= y < 3 * size // 4
            row += bytes((240, 140, 40)) if inside else bytes((30, 130, 140))
        rows.append(bytes(row))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"".join(rows))) + chunk(b"IEND", b""))


class Site:
    """A local site with an OpenGraph page and its image. Records each
    request's path and User-Agent so the test can tell who fetched it."""

    def __init__(self):
        self.hits = []
        self.image = png()
        site = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):  # noqa: N802
                site.hits.append((self.path, self.headers.get("User-Agent", "")))
                if self.path.startswith("/launch"):
                    base = f"http://127.0.0.1:{site.port}"
                    body = f"""<!doctype html><html><head>
<title>Fallback title</title>
<meta property="og:title" content="{SITE_TITLE}">
<meta property="og:description" content="{SITE_DESC}">
<meta property="og:site_name" content="{SITE_NAME}">
<meta property="og:image" content="{base}/img/launch.png">
</head><body><h1>Launch</h1></body></html>""".encode()
                    self.reply(200, "text/html; charset=utf-8", body)
                elif self.path == "/img/launch.png":
                    self.reply(200, "image/png", site.image)
                else:
                    self.reply(404, "text/plain", b"not found")

            def reply(self, status, ctype, body):
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def url(self, path):
        return f"http://127.0.0.1:{self.port}{path}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


SITE = {}


def configure(stack):
    stack.link_previews_allow_private = True
    SITE["site"] = Site()
    return SITE["site"].close


def rows(api, conv):
    return api("GET", f"/v1/messages?conv={enc(conv)}&limit=100")["messages"]


def stored(api, conv, text):
    return wait_for(lambda: next((m for m in rows(api, conv) if m["text"] == text), None), f"stored {text[:40]!r}", timeout_s=20)


def badge(scope, where, who="alice"):
    return scope.locator(f'[data-testid="status-badge"][data-where="{where}"][data-account="{who}"]')


def reminder_item(page, rid):
    return page.locator(f'[data-testid="reminder-item"][data-id="{rid}"]')


def open_later(page):
    if tid(page, "rail-later").is_visible():
        tid(page, "rail-later").click()
    else:
        if tid(page, "conv-back").is_visible():
            tid(page, "conv-back").click()
        tid(page, "bnav-later").click()
    expect(tid(page, "reminders-section")).to_be_visible(timeout=15_000)


def iso(dt):
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def close_user_menu(page):
    if tid(page, "user-menu").is_visible():
        tid(page, "user-menu-button").click()
    expect(tid(page, "user-menu")).to_be_hidden()


def set_previews(page, on):
    open_user_menu(page)
    row = tid(page, "link-previews-row")
    expect(row).to_be_visible()
    box = tid(page, "link-previews-toggle")
    if box.is_checked() != on:
        box.click()
    expect(box).to_be_checked(checked=on)
    close_user_menu(page)


def flow(c):
    a, b, n = c.a, c.b, c.nonce
    alice_api, bob_api = c.api["A"], c.api["B"]
    site = SITE["site"]
    goto_channel(a, "#general")
    goto_channel(b, "#general")
    hello = f"good morning {n}"
    send(a, hello)
    expect(main_msg(b, hello)).to_be_visible(timeout=POLL)
    for page in (a, b):
        expect(tid(page, "app-shell")).to_have_attribute("data-change-feed", "live", timeout=15_000)

    # 1a. Status: Bob sees it within 5 s.
    status = f"Heads down {n}"
    t0 = time.time()
    send(a, f"/status :palm_tree: {status}")
    expect(badge(a, "self")).to_have_attribute("title", status)
    expect(badge(main_msg(b, hello), "message")).to_have_attribute("title", status, timeout=LIVE)
    log(f"status reached bob in {time.time() - t0:.1f}s")
    c.shot(b, "live-status")

    # 1b. Bookmark: Bob sees it within 5 s.
    title = f"Runbook {n}"
    expect(tid(a, "bookmarks-bar")).to_be_visible(timeout=15_000)
    tid(a, "bookmark-add").click()
    tid(a, "bookmark-url").fill(f"https://example.com/runbook-{n}")
    tid(a, "bookmark-title").fill(title)
    t0 = time.time()
    tid(a, "bookmark-save").click()
    expect(tid(a, "bookmark-dialog")).to_be_hidden()
    expect(tid(b, "bookmark").filter(has_text=title)).to_be_visible(timeout=LIVE)
    log(f"bookmark reached bob in {time.time() - t0:.1f}s")
    c.shot(b, "live-bookmark")
    send(a, "/status clear")
    expect(b.locator('[data-testid="status-badge"][data-account="alice"]')).to_have_count(0, timeout=LIVE)

    # 2. Reminder from the message menu, moved a few seconds ahead.
    about = f"remind me about the budget {n}"
    send(b, about)
    msg = main_msg(a, about)
    expect(msg).to_be_visible(timeout=POLL)
    expect(msg).to_have_attribute("data-pending", "false", timeout=POLL)
    more_menu(a, msg, "msg-menu-remind")
    expect(tid(a, "remind-dialog")).to_be_visible()
    c.shot(a, "remind-dialog")
    a.locator('[data-testid="remind-preset"][data-preset="20m"]').click()
    expect(tid(a, "remind-dialog")).to_be_hidden()
    mid = stored(alice_api, "#general", about)["msgid"]
    rem = wait_for(
        lambda: next((r for r in alice_api("GET", "/v1/reminders")["reminders"] if r["msgid"] == mid), None),
        "reminder stored",
    )
    assert rem["state"] == "pending", rem
    rid = rem["id"]
    assert all(r["id"] != rid for r in bob_api("GET", "/v1/reminders")["reminders"])
    assert bob_api.raw("PATCH", f"/v1/reminders/{rid}", {"state": "done"})[0] == 404
    open_later(a)
    expect(reminder_item(a, rid)).to_have_attribute("data-state", "pending", timeout=15_000)
    expect(tid(a, "later-badge")).to_be_hidden()
    goto_channel(a, "#general")
    soon = datetime.now(timezone.utc) + timedelta(seconds=4)
    alice_api("PATCH", f"/v1/reminders/{rid}", {"due_at": iso(soon)})
    notice = a.locator(f'[data-testid="reminder-notice"][data-id="{rid}"]')
    expect(notice).to_be_visible(timeout=20_000)
    expect(notice.get_by_test_id("reminder-notice-text")).to_contain_text(f"Reminder: bob: {about}")
    expect(tid(a, "later-badge")).to_be_visible()
    c.shot(a, "reminder-notice")
    open_later(a)
    expect(reminder_item(a, rid)).to_have_attribute("data-state", "due", timeout=15_000)
    c.shot(a, "reminder-due")
    reminder_item(a, rid).get_by_test_id("reminder-complete").click()
    wait_for(
        lambda: next((r for r in alice_api("GET", "/v1/reminders")["reminders"] if r["id"] == rid and r["state"] == "done"), None),
        "reminder done",
    )
    expect(notice).to_have_count(0, timeout=15_000)
    expect(tid(a, "later-badge")).to_be_hidden(timeout=15_000)
    done = reminder_item(a, rid)
    wait_for(lambda: done.count() == 0 or done.get_attribute("data-state") == "done", "reminder item done")
    c.shot(a, "reminder-done")
    log("reminder set from the menu, fired, and completed")
    goto_channel(a, "#general")

    # 3. Broadcast reply.
    root = f"thread about the offsite {n}"
    send(a, root)
    expect(main_msg(b, root)).to_be_visible(timeout=POLL)
    tool(main_msg(b, root), "msg-reply")
    expect(tid(b, "thread-panel")).to_be_visible()
    expect(tid(b, "thread-broadcast-row")).to_be_visible()
    box = tid(b, "thread-broadcast")
    box.check()
    reply = f"count me in for the offsite {n}"
    tid(b, "thread-input").fill(reply)
    c.shot(b, "broadcast-compose")
    tid(b, "thread-input").press("Enter")
    expect(tid(b, "thread-input")).to_have_value("")
    expect(box).not_to_be_checked()

    def broadcast_everywhere(page, who):
        wide = main_msg(page, reply)
        expect(wide).to_have_count(1, timeout=POLL)
        expect(wide).to_have_attribute("data-broadcast", "true", timeout=POLL)
        expect(wide.get_by_test_id("broadcast-marker")).to_contain_text("replied to a thread")
        expect(wide.get_by_test_id("broadcast-root-link")).to_be_visible()
        if tid(page, "thread-panel").is_visible():
            tid(page, "thread-close").click()
        wide.get_by_test_id("broadcast-root-link").click()
        expect(tid(page, "thread-panel")).to_be_visible()
        in_thread = thread_msg(page, reply)
        expect(in_thread).to_have_count(1, timeout=POLL)
        expect(in_thread.get_by_test_id("broadcast-marker")).to_have_text("Also sent to the conversation")
        expect(thread_msg(page, root)).to_have_count(1)
        log(f"broadcast reply in thread and timeline for {who}")

    broadcast_everywhere(a, "alice")
    broadcast_everywhere(b, "bob")
    c.shot(a, "broadcast")
    row = stored(alice_api, "#general", reply)
    assert row.get("broadcast") is True and row.get("reply_to"), row
    reload_app(a)
    reload_app(b)
    for page, who in ((a, "alice"), (b, "bob")):
        goto_channel(page, "#general")
        broadcast_everywhere(page, f"{who} after reload")
        tid(page, "thread-close").click()

    # 4. Link previews from the local site.
    link = site.url(f"/launch?n={n}")
    text = f"plan is here {link} {n}"
    send(a, text)
    for page in (a, b):
        msg = main_msg(page, "plan is here")
        card = msg.get_by_test_id("link-preview")
        expect(card).to_have_count(1, timeout=POLL)
        expect(card).to_have_attribute("data-url", link)
        expect(card.get_by_test_id("link-preview-title")).to_have_text(SITE_TITLE)
        expect(card.get_by_test_id("link-preview-title")).to_have_attribute("href", link)
        expect(card.get_by_test_id("link-preview-title")).to_have_attribute("rel", "noopener noreferrer")
        expect(card.get_by_test_id("link-preview-description")).to_have_text(SITE_DESC)
        expect(card.get_by_test_id("link-preview-site")).to_have_text(SITE_NAME)
        img = card.get_by_test_id("link-preview-image").locator("img")
        expect(img).to_have_attribute("src", re.compile(r"^blob:"), timeout=POLL)
        wait_for(lambda: img.evaluate("i => i.complete && i.naturalWidth > 0"), "preview image decoded")
    row = stored(bob_api, "#general", text)
    assert len(row["previews"]) == 1, row
    p = row["previews"][0]
    assert (p["url"], p["title"], p["description"], p["site_name"]) == (link, SITE_TITLE, SITE_DESC, SITE_NAME), p
    image_id = p["image_id"]
    assert re.fullmatch(r"[0-9a-f]{32}", image_id), p
    assert bob_api.raw("GET", f"/v1/previews/images/{image_id}") == (200, site.image)
    assert api_call(c, "GET", f"/v1/previews/images/{image_id}")[0] == 401
    agents = {ua for path, ua in site.hits}
    assert agents and all("link preview" in ua for ua in agents), agents
    assert any(path == "/img/launch.png" for path, _ in site.hits), site.hits
    main_msg(b, "plan is here").scroll_into_view_if_needed()
    c.shot(b, "link-preview")
    log("link preview card with sidecar-served image for both users")

    # Old history is never fetched: a reload brings the same card, no new hits.
    before = len(site.hits)
    reload_app(b)
    goto_channel(b, "#general")
    expect(main_msg(b, "plan is here").get_by_test_id("link-preview")).to_have_count(1, timeout=POLL)
    assert len(site.hits) == before, site.hits[before:]

    # The per-account setting hides cards and lives on the sidecar.
    set_previews(b, False)
    expect(main_list(b).get_by_test_id("link-preview")).to_have_count(0, timeout=15_000)
    wait_for(lambda: bob_api("GET", "/v1/preferences/link-previews") == {"enabled": False, "available": True}, "setting stored")
    assert alice_api("GET", "/v1/preferences/link-previews") == {"enabled": True, "available": True}
    expect(main_msg(a, "plan is here").get_by_test_id("link-preview")).to_have_count(1)
    reload_app(b)
    goto_channel(b, "#general")
    expect(main_msg(b, "plan is here")).to_be_visible(timeout=POLL)
    expect(main_list(b).get_by_test_id("link-preview")).to_have_count(0)
    c.shot(b, "previews-off")
    set_previews(b, True)
    expect(main_msg(b, "plan is here").get_by_test_id("link-preview")).to_have_count(1, timeout=15_000)
    log("show link previews: off hides cards, survives reload, back on")

    # Only the author may remove them; then they are gone for everyone.
    tool(main_msg(b, "plan is here"), "msg-more")
    expect(tid(b, "message-menu")).to_be_visible()
    expect(tid(b, "msg-menu-remove-previews")).to_have_count(0)
    b.keyboard.press("Escape")
    status, body = bob_api.raw("DELETE", f"/v1/messages/{row['msgid']}/previews")
    assert status == 403, (status, body)
    more_menu(a, main_msg(a, "plan is here"), "msg-menu-remove-previews")
    for page in (a, b):
        expect(main_msg(page, "plan is here").get_by_test_id("link-preview")).to_have_count(0, timeout=POLL)
    assert stored(bob_api, "#general", text)["previews"] == []
    log("the author removed the previews; bob cannot")

    # 5. Mobile.
    send(a, f"second look {site.url('/launch?m=1')} {n}")
    b.set_viewport_size(MOBILE)
    goto_channel(b, "#general")
    card = main_msg(b, "second look").get_by_test_id("link-preview")
    expect(card).to_have_count(1, timeout=POLL)
    expect(card.get_by_test_id("link-preview-image").locator("img")).to_have_attribute("src", re.compile(r"^blob:"), timeout=POLL)
    card.scroll_into_view_if_needed()
    c.mobile(b, "link-preview")
    wide = main_msg(b, reply)
    wide.scroll_into_view_if_needed()
    c.mobile(b, "broadcast")
    wide.get_by_test_id("broadcast-root-link").click()
    expect(tid(b, "thread-panel")).to_be_visible()
    expect(thread_msg(b, reply)).to_have_count(1, timeout=POLL)
    c.mobile(b, "broadcast-thread")
    tid(b, "thread-back").click()
    home(b)
    b.set_viewport_size(DESKTOP)
    goto_channel(b, "#general")

    a.set_viewport_size(MOBILE)
    goto_channel(a, "#general")
    soon = datetime.now(timezone.utc) + timedelta(seconds=4)
    note = f"stretch break {n}"
    created = alice_api("POST", "/v1/reminders", {"text": note, "due_at": iso(soon)})
    notice = a.locator(f'[data-testid="reminder-notice"][data-id="{created["id"]}"]')
    expect(notice).to_be_visible(timeout=20_000)
    c.mobile(a, "reminder-notice")
    home(a)
    expect(tid(a, "bnav-later-badge")).to_be_visible()
    open_later(a)
    expect(reminder_item(a, created["id"])).to_have_attribute("data-state", "due", timeout=15_000)
    c.mobile(a, "later")
    reminder_item(a, created["id"]).get_by_test_id("reminder-complete").click()
    expect(notice).to_have_count(0, timeout=15_000)
    open_user_menu(a)
    expect(tid(a, "link-previews-row")).to_be_visible()
    c.mobile(a, "user-menu")
    close_user_menu(a)
    a.set_viewport_size(DESKTOP)
    goto_channel(a, "#general")
    log("mobile layouts checked")


if __name__ == "__main__":
    sys.exit(run("slice21", __doc__, flow, configure=configure))
