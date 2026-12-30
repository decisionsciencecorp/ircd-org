#!/usr/bin/env python3
"""Slice 18 e2e: profiles, avatars, and custom status.

    IRCD_BIN=... TOIGHT_SIDECAR_BIN=... python3 tools/e2e/slice18_e2e.py --shots dir

1. Alice sets a display name, title, time zone, and PNG avatar; Bob sees them
   in the timeline, member list, and profile card. The avatar needs a token.
2. Alice sets an expiring status; Bob sees the emoji and tooltip.
3. Reload keeps profile, avatar, and status. Clearing and expiry remove it.
4. Mobile layouts.
"""

import re
import struct
import sys
import zlib
from datetime import datetime, timedelta, timezone

from parity_e2e import goto_channel, home, reload_app, run, wait_for
from playwright.sync_api import expect
from features_e2e import DESKTOP, MOBILE, api_call, dm_item, main_msg
from shell_e2e import log, send, tid
from slice14_e2e import open_user_menu
from slice17_e2e import member, members

POLL = 30_000
NAME = "Alice Liddell"
TITLE = "Site reliability engineer"
BIO = "Keeps the lights on.\nAsk me about deploys."
TZ = "Asia/Tokyo"
EMOJI = "🌴"


def portrait(size=96):
    """A simple PNG portrait: a head and shoulders on a teal background."""
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    rows = []
    for y in range(size):
        row = bytearray(b"\x00")
        for x in range(size):
            u, v = x / size - 0.5, y / size
            if u * u + (v - 0.4) ** 2 < 0.035:
                row += bytes((250, 214, 170))
            elif u * u * 0.6 + (v - 1.05) ** 2 < 0.13:
                row += bytes((230, 110, 60))
            else:
                row += bytes((30, 130, 140))
        rows.append(bytes(row))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"".join(rows))) + chunk(b"IEND", b""))


def avatar(scope, where, who="alice"):
    return scope.locator(f'[data-testid="avatar"][data-where="{where}"][data-account="{who}"]')


def badge(scope, where, who="alice"):
    return scope.locator(f'[data-testid="status-badge"][data-where="{where}"][data-account="{who}"]')


def has_image(node):
    expect(node).to_have_attribute("data-image", "true", timeout=POLL)
    img = node.locator("img")
    expect(img).to_have_attribute("src", re.compile(r"^blob:"))
    wait_for(lambda: img.evaluate("i => i.complete && i.naturalWidth > 0"), "avatar decoded")


def menu(page, item, dialog):
    open_user_menu(page)
    tid(page, item).click()
    expect(tid(page, dialog)).to_be_visible()


def profile_of(api, who="alice"):
    return next(p for p in api("GET", "/v1/profiles")["profiles"] if p["account"] == who)


def check_card(page):
    expect(tid(page, "profile-card")).to_have_attribute("data-account", "alice")
    expect(tid(page, "profile-card-name")).to_have_text(NAME)
    expect(tid(page, "profile-card-account")).to_have_text("@alice")
    expect(tid(page, "profile-card-title")).to_have_text(TITLE)
    expect(tid(page, "profile-card-bio")).to_contain_text("Ask me about deploys.")
    expect(tid(page, "profile-card-timezone")).to_have_attribute("data-tz", TZ)
    expect(tid(page, "profile-card-timezone")).to_contain_text("local time")
    expect(tid(page, "profile-card-presence")).to_have_attribute("data-presence", "online")
    has_image(avatar(page, "card"))


def close_card(page):
    page.keyboard.press("Escape")
    expect(tid(page, "profile-card")).to_have_count(0)


def set_status(page, text, expiry="1h", shot=None):
    menu(page, "user-menu-status", "status-dialog")
    tid(page, "status-emoji-button").click()
    picker = tid(page, "status-picker")
    picker.get_by_test_id("emoji-search").fill("palm_tree")
    picker.locator(f'[data-testid="emoji-option"][data-emoji="{EMOJI}"]').click()
    expect(tid(page, "status-emoji-button")).to_have_attribute("data-emoji", EMOJI)
    tid(page, "status-text").fill(text)
    tid(page, "status-expiry").select_option(expiry)
    if shot:
        shot()
    tid(page, "status-save").click()
    expect(tid(page, "status-dialog")).to_be_hidden()


def check_badge(node, text):
    expect(node).to_have_attribute("data-emoji", EMOJI, timeout=POLL)
    expect(node).to_contain_text(EMOJI)
    expect(node).to_have_attribute("title", re.compile(rf"^{re.escape(text)} · Until "))


def flow(c):
    a, b, n = c.a, c.b, c.nonce
    alice_api, bob_api = c.api["A"], c.api["B"]
    goto_channel(a, "#general")
    goto_channel(b, "#general")
    hello = f"morning team {n}"
    send(a, hello)
    author_b = main_msg(b, hello).get_by_test_id("message-author")
    expect(author_b).to_have_text("alice")
    expect(avatar(main_msg(b, hello), "message")).to_have_attribute("data-image", "false")
    send(b, f"morning! {n}")

    # 1. Profile and avatar.
    png = portrait()
    menu(a, "user-menu-profile", "profile-dialog")
    tid(a, "profile-display-name").fill(NAME)
    tid(a, "profile-title").fill(TITLE)
    tid(a, "profile-bio").fill(BIO)
    tid(a, "profile-timezone").select_option(TZ)
    tid(a, "profile-avatar-input").set_input_files(files=[{"name": "me.png", "mimeType": "image/png", "buffer": png}])
    expect(tid(a, "profile-avatar-preview").get_by_test_id("avatar")).to_have_attribute("data-image", "true")
    c.shot(a, "edit-profile")
    tid(a, "profile-save").click()
    expect(tid(a, "profile-dialog")).to_be_hidden()
    expect(tid(a, "self-user")).to_have_text(NAME)
    p = profile_of(bob_api)
    assert (p["display_name"], p["title"], p["bio"], p["timezone"]) == (NAME, TITLE, BIO, TZ), p
    assert p["avatar_id"]
    assert api_call(c, "GET", "/v1/profiles/alice/avatar")[0] == 401
    assert bob_api.raw("GET", "/v1/profiles/alice/avatar") == (200, png)
    assert bob_api.raw("PUT", "/v1/profile", {"account": "alice", "title": "x"})[0] == 400

    expect(author_b).to_have_text(NAME, timeout=POLL)
    expect(author_b).to_have_attribute("data-nick", "alice")
    has_image(avatar(main_msg(b, hello), "message"))
    members(b)
    expect(member(b, "alice")).to_contain_text(NAME)
    has_image(avatar(b, "member"))
    author_b.click()
    check_card(b)
    c.shot(b, "profile-card")
    close_card(b)
    avatar(b, "member").click()
    check_card(b)
    expect(tid(b, "conversation-title")).to_have_text("#general")
    tid(b, "profile-card-message").click()
    expect(tid(b, "conversation-title")).to_have_text(NAME)
    expect(dm_item(b, "alice")).to_contain_text(NAME)
    has_image(avatar(dm_item(b, "alice"), "dm"))
    send(b, f"quick question {n}")
    expect(dm_item(a, "bob")).to_be_visible()
    goto_channel(b, "#general")
    log("profile and avatar visible to bob; unauthenticated avatar 401")

    # 2. Status with expiry.
    text = "On vacation"
    set_status(a, text, shot=lambda: c.shot(a, "set-status"))
    check_badge(badge(a, "self"), text)
    exp = datetime.fromisoformat(profile_of(bob_api)["status_expires_at"].replace("Z", "+00:00"))
    left = (exp - datetime.now(timezone.utc)).total_seconds()
    assert 3300 < left <= 3700, left
    check_badge(badge(main_msg(b, hello), "message"), text)
    members(b)
    check_badge(badge(member(b, "alice"), "member"), text)
    check_badge(badge(dm_item(b, "alice"), "dm"), text)
    c.shot(b, "status-seen")
    log("status emoji and tooltip visible to bob")

    # 3. Reload keeps everything.
    reload_app(a)
    reload_app(b)
    for page in (a, b):
        goto_channel(page, "#general")
        msg = main_msg(page, hello)
        expect(msg.get_by_test_id("message-author")).to_have_text(NAME, timeout=15_000)
        has_image(avatar(msg, "message"))
        check_badge(badge(msg, "message"), text)
    expect(tid(a, "self-user")).to_have_text(NAME)
    menu(a, "user-menu-profile", "profile-dialog")
    expect(tid(a, "profile-display-name")).to_have_value(NAME)
    expect(tid(a, "profile-title")).to_have_value(TITLE)
    expect(tid(a, "profile-timezone")).to_have_value(TZ)
    has_image(avatar(a, "editor"))
    tid(a, "profile-cancel").click()
    main_msg(a, hello).get_by_test_id("message-author").click()
    check_card(a)
    expect(tid(a, "profile-card-status")).to_contain_text(text)
    expect(tid(a, "profile-card-edit")).to_be_visible()
    close_card(a)
    log("reload keeps profile, avatar, and status")

    # 4. Mobile, while the status is set.
    b.set_viewport_size(MOBILE)
    goto_channel(b, "#general")
    expect(author_b).to_be_visible()
    c.mobile(b, "timeline")
    author_b.click()
    check_card(b)
    expect(tid(b, "profile-card-status")).to_contain_text(text)
    c.mobile(b, "profile-card")
    tid(b, "profile-card-message").click()
    expect(tid(b, "conversation-title")).to_have_text(NAME)
    home(b)
    expect(dm_item(b, "alice")).to_be_visible()
    c.mobile(b, "home")
    b.set_viewport_size(DESKTOP)
    goto_channel(b, "#general")

    a.set_viewport_size(MOBILE)
    home(a)
    open_user_menu(a)
    c.mobile(a, "user-menu")
    tid(a, "user-menu-profile").click()
    expect(tid(a, "profile-dialog")).to_be_visible()
    c.mobile(a, "edit-profile")
    tid(a, "profile-cancel").click()
    menu(a, "user-menu-status", "status-dialog")
    expect(tid(a, "status-expiry")).to_have_value("keep")
    c.mobile(a, "status")
    tid(a, "status-emoji-button").click()
    expect(tid(a, "status-picker")).to_be_visible()
    c.mobile(a, "status-picker")
    tid(a, "status-emoji-button").click()
    tid(a, "status-cancel").click()
    a.set_viewport_size(DESKTOP)
    goto_channel(a, "#general")
    log("mobile layouts checked")

    # Clear, then automatic expiry.
    menu(a, "user-menu-status", "status-dialog")
    tid(a, "status-clear").click()
    expect(tid(a, "status-dialog")).to_be_hidden()
    expect(badge(a, "self")).to_have_count(0)
    expect(b.locator('[data-testid="status-badge"][data-account="alice"]')).to_have_count(0, timeout=POLL)

    soon = (datetime.now(timezone.utc) + timedelta(seconds=12)).isoformat()
    alice_api("PUT", "/v1/profile/status", {"emoji": EMOJI, "text": "Back soon", "expires_at": soon})
    reload_app(b)
    goto_channel(b, "#general")
    check_badge(badge(main_msg(b, hello), "message"), "Back soon")
    expect(badge(main_msg(b, hello), "message")).to_have_count(0, timeout=45_000)
    p = profile_of(bob_api)
    assert not p["status_text"] and not p["status_emoji"] and p["status_expires_at"] is None, p

    send(a, "/status :palm_tree: Focus time")
    expect(badge(a, "self")).to_have_attribute("title", "Focus time")
    send(a, "/status clear")
    expect(badge(a, "self")).to_have_count(0)
    log("status cleared, expired, and driven by /status")


if __name__ == "__main__":
    sys.exit(run("slice18", __doc__, flow))
