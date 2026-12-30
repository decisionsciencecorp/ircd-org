#!/usr/bin/env python3
"""Slice 16 e2e: permalinks, forwarding, bookmarks, and has: search.

    IRCD_BIN=... TOIGHT_SIDECAR_BIN=... python3 tools/e2e/slice16_e2e.py --shots dir

1. Copy link on a message that later falls out of the loaded page; a fresh
   browser opens it, signs in, and lands on the highlighted message.
   Notification clicks (sw.js, Android) use the same routes.
2. Forward #general -> #random with a jump back. Forwarded DM and private
   channel messages are unavailable to a third user and leak nothing.
3. Bookmarks survive a reload; an operator may remove another's bookmark.
4. has:file, has:link, has:pin, has:reaction return exactly their hits.
5. Mobile layouts.
"""

import sys
from urllib.parse import quote

from parity_e2e import goto_channel, home, reload_app, reply_in_thread, run, wait_for
from playwright.sync_api import expect
from features_e2e import DEEP_FILLER, DESKTOP, MOBILE, drop_file, main_list, main_msg, more_menu, open_new_dm, search, thread_msg, tool
from shell_e2e import channel_item, create_channel, join_via_browse, log, send, tid

CLIP = ["clipboard-read", "clipboard-write"]
LINK_ERROR = "That link could not be opened."


def enc(s):
    return quote(s, safe="")


def msgid_of(msg):
    expect(msg).to_have_attribute("data-pending", "false", timeout=15_000)
    return wait_for(lambda: msg.get_attribute("data-msgid"), "msgid")


def stored(api, conv, text):
    def find():
        status, raw = api.raw("GET", f"/v1/messages?conv={enc(conv)}")
        if status != 200:
            return None
        return next((m for m in api("GET", f"/v1/messages?conv={enc(conv)}")["messages"] if m["text"] == text), None)
    return wait_for(find, f"stored {text!r}")


def copy_link(page, msg):
    page.context.grant_permissions(CLIP)
    more_menu(page, msg, "msg-menu-copy-link")
    expect(tid(page, "toast").filter(has_text="Link copied").last).to_be_visible()
    return page.evaluate("navigator.clipboard.readText()")


def fresh_page(c, key, url):
    """Replace `key`'s browser with a signed-out one that opens `url`."""
    old = c.pages[key]
    browser = old.context.browser
    old.context.close()
    page = browser.new_context(ignore_https_errors=True, viewport=DESKTOP).new_page()
    c.watch.attach(page, key)
    c.pages[key] = page
    page.goto(url)
    user, pw = c.users[key]
    expect(tid(page, "login-form")).to_be_visible()
    tid(page, "login-account").fill(user)
    tid(page, "login-password").fill(pw)
    tid(page, "login-remember").check()
    tid(page, "login-submit").click()
    expect(tid(page, "app-shell")).to_be_visible(timeout=20_000)
    return page


def push_open(page, conv, msgid):
    """What sw.js and the Android app post to an open page on a click."""
    page.evaluate(
        """([conv, msgid]) => navigator.serviceWorker.dispatchEvent(
            new MessageEvent('message', {data: {type: 'push-open', conv, msgid}}))""",
        [conv, msgid],
    )


def forward(page, msg, target, note="", shot=None):
    more_menu(page, msg, "msg-menu-forward")
    dlg = tid(page, "forward-dialog")
    expect(dlg).to_be_visible()
    expect(tid(page, "forward-send")).to_be_disabled()
    tid(page, "forward-filter").fill(target.lstrip("#@"))
    dlg.locator(f'[data-testid="forward-target"][data-conv="{target}"]').click()
    if note:
        tid(page, "forward-note").fill(note)
    if shot:
        shot()
    tid(page, "forward-send").click()
    expect(dlg).to_be_hidden()


def add_bookmark(page, url, title):
    tid(page, "bookmark-add").click()
    tid(page, "bookmark-url").fill(url)
    tid(page, "bookmark-title").fill(title)
    tid(page, "bookmark-save").click()


def flow(c):
    a, b, carol, n = c.a, c.b, c.pages["C"], c.nonce
    alice_api, bob_api, carol_api = c.api["A"], c.api["B"], c.api["C"]

    # 1. Permalinks.
    deep = create_channel(a, f"deep{n}", private=False)
    join_via_browse(b, deep)
    old = f"the old decision {n}"
    send(a, old)
    old_id = msgid_of(main_msg(a, old))
    link = copy_link(a, main_msg(a, old))
    assert link == f"{c.base}/#/c/{enc(deep)}/m/{old_id}", link
    c.stack.seed_as("dave", deep, [f"filler {i:03d} {n}" for i in range(DEEP_FILLER)])
    stored(alice_api, deep, f"filler {DEEP_FILLER - 1:03d} {n}")
    b = c.b = fresh_page(c, "B", link)
    expect(tid(b, "conversation-title")).to_have_text(deep, timeout=20_000)
    expect(main_msg(b, old)).to_have_attribute("data-highlighted", "true")
    expect(main_msg(b, old)).to_be_in_viewport()
    expect(tid(b, "context-bar")).to_be_visible()
    assert "#" not in b.url, b.url
    c.shot(b, "permalink")
    tid(b, "jump-latest").click()

    # A thread reply link, opened in the same tab.
    root = f"filler {DEEP_FILLER - 1:03d} {n}"
    tool(main_msg(a, root), "msg-reply")
    reply_in_thread(a, f"reply {n}")
    reply_id = msgid_of(thread_msg(a, f"reply {n}"))
    root_id = msgid_of(main_msg(a, root))
    tlink = copy_link(a, thread_msg(a, f"reply {n}"))
    assert tlink.endswith(f"/t/{root_id}/m/{reply_id}"), tlink
    tid(a, "thread-close").click()
    wait_for(lambda: alice_api.raw("GET", f"/v1/messages/{reply_id}/context")[0] == 200, "stored reply")
    goto_channel(b, "#general")
    b.evaluate("(u) => { location.hash = new URL(u).hash; }", tlink)
    expect(thread_msg(b, f"reply {n}")).to_have_attribute("data-highlighted", "true", timeout=15_000)
    tid(b, "thread-close").click()

    # Notification clicks: open page, cold start, and a message that is gone.
    goto_channel(b, "#general")
    push_open(b, deep, reply_id)
    expect(thread_msg(b, f"reply {n}")).to_have_attribute("data-highlighted", "true", timeout=15_000)
    tid(b, "thread-close").click()
    goto_channel(b, "#general")
    push_open(b, deep, "dsc-gone")
    expect(tid(b, "conversation-title")).to_have_text(deep, timeout=15_000)
    expect(tid(b, "toast").filter(has_text=LINK_ERROR)).to_have_count(0)
    b.goto(f"{c.base}/?conv={enc(deep)}#/c/{enc(deep)}/m/{old_id}")
    expect(tid(b, "conversation-title")).to_have_text(deep, timeout=20_000)
    expect(main_msg(b, old)).to_have_attribute("data-highlighted", "true", timeout=15_000)
    assert b.url.rstrip("/") == c.base.rstrip("/"), b.url
    tid(b, "jump-latest").click()
    log("notification clicks open permalinks")

    # Carol is not in that channel: the same error as for a missing message.
    for frag in (link.split("#", 1)[1], f"/c/{enc('#general')}/m/doesnotexist"):
        carol.evaluate("(h) => { location.hash = h; }", frag)
        expect(tid(carol, "toast").filter(has_text=LINK_ERROR).last).to_be_visible(timeout=15_000)
        carol.reload()
        expect(channel_item(carol, "#general")).to_be_visible(timeout=20_000)
    log("permalinks: deep jump after sign-in, thread reply, uniform error")

    # 2. Forwarding.
    rnd = create_channel(a, "random", private=False)
    join_via_browse(b, rnd)
    join_via_browse(carol, rnd)
    for p in (a, b):
        goto_channel(p, "#general")
    news = f"launch moved to friday {n}"
    send(a, news)
    news_id = msgid_of(main_msg(b, news))
    note = f"heads up {n}"
    forward(b, main_msg(b, news), rnd, note, shot=lambda: c.shot(b, "forward-dialog"))
    card = main_msg(carol, note).get_by_test_id("quote-card")
    expect(card.get_by_test_id("quote-text")).to_have_text(news, timeout=15_000)
    expect(card.get_by_test_id("quote-author")).to_have_text("alice")
    expect(card.get_by_test_id("quote-conv")).to_have_text("#general")
    expect(card.get_by_test_id("quote-time")).not_to_be_empty()
    wire = stored(carol_api, rnd, note)
    assert wire["tags"].get("+dsc/quote") == news_id and news not in wire["text"], wire
    c.shot(carol, "quote-card")
    card.click()
    expect(tid(carol, "conversation-title")).to_have_text("#general")
    expect(main_msg(carol, news)).to_have_attribute("data-highlighted", "true")

    # A bare forward hides the placeholder body.
    forward(b, main_msg(b, news), rnd)
    goto_channel(carol, rnd)
    bare = carol.locator('[data-testid="message"][data-forward="true"]').last
    expect(carol.locator('[data-testid="message"][data-forward="true"]')).to_have_count(2)
    expect(bare.get_by_test_id("quote-card")).to_contain_text(news, timeout=15_000)
    expect(bare).not_to_contain_text("Forwarded a message")

    # Private sources forwarded into #general.
    goto_channel(carol, "#general")
    leaks = []
    carol.on("websocket", lambda ws: ws.on("framereceived", lambda f: leaks.append(str(f))))
    reload_app(carol)
    goto_channel(carol, "#general")
    seen = []

    def keep(resp):
        if "/api/" in resp.url:
            seen.append(resp)
    carol.on("response", keep)

    dm_secret, chan_secret = f"dmsecret{n}", f"chansecret{n}"
    open_new_dm(a, "bob")
    send(a, f"between us {dm_secret}")
    msgid_of(main_msg(a, dm_secret))
    forward(a, main_msg(a, dm_secret), "#general", f"from a dm {n}")
    priv = create_channel(a, f"vault{n}", private=True)
    send(a, f"inside the vault {chan_secret}")
    msgid_of(main_msg(a, chan_secret))
    forward(a, main_msg(a, chan_secret), "#general", f"from the vault {n}")
    goto_channel(a, "#general")
    expect(main_msg(a, f"from a dm {n}").get_by_test_id("quote-card")).to_contain_text(dm_secret, timeout=15_000)
    expect(main_msg(a, f"from the vault {n}").get_by_test_id("quote-card")).to_contain_text(chan_secret, timeout=15_000)
    goto_channel(b, "#general")
    expect(main_msg(b, f"from a dm {n}").get_by_test_id("quote-card")).to_contain_text(dm_secret, timeout=15_000)
    expect(main_msg(b, f"from the vault {n}").get_by_test_id("quote-unavailable")).to_be_visible(timeout=15_000)

    def carol_sees_nothing():
        for t in (f"from a dm {n}", f"from the vault {n}"):
            m = main_msg(carol, t)
            expect(m.get_by_test_id("quote-unavailable")).to_have_text("Private message unavailable", timeout=15_000)
            expect(m.get_by_test_id("quote-card")).to_have_count(0)
        html = carol.content()
        assert dm_secret not in html and chan_secret not in html and priv not in html

    carol_sees_nothing()
    c.shot(carol, "quote-unavailable")
    bodies = []
    for r in list(seen):
        try:
            bodies.append(r.text())
        except Exception:  # noqa: BLE001
            pass
    carol.remove_listener("response", keep)
    assert bodies and any("from a dm" in f for f in leaks), "traffic was captured"
    ids = []
    for t in (f"from a dm {n}", f"from the vault {n}"):
        m = stored(carol_api, "#general", t)
        assert set(m["quoted"]) == {"msgid", "unavailable"} and m["quoted"]["unavailable"] is True, m
        ids.append(m["msgid"])
    for path in (f"/v1/messages?conv={enc('#general')}", f"/v1/quotes?msgids={','.join(ids)}",
                 f"/v1/channels/{enc('#general')}/tags?msgids={','.join(ids)}",
                 f"/v1/messages/{ids[0]}/context", f"/v1/search?q={enc('from')}"):
        status, raw = carol_api.raw("GET", path)
        assert status == 200, (path, status)
        bodies.append(raw.decode())
    for blob in bodies + leaks:
        assert dm_secret not in blob and chan_secret not in blob and priv not in blob, blob[:300]
    reload_app(carol)
    goto_channel(carol, "#general")
    carol_sees_nothing()
    log("forward: jump works; private sources hidden from the third user")

    # 3. Bookmarks (alice created #random, so she is its operator).
    goto_channel(a, rnd)
    goto_channel(b, rnd)
    expect(tid(b, "bookmarks-bar")).to_be_visible(timeout=15_000)
    add_bookmark(b, "javascript:alert(1)", "bad")
    expect(tid(b, "bookmark-error")).to_be_visible()
    tid(b, "bookmark-cancel").click()
    assert bob_api.raw("POST", "/v1/bookmarks", {"conv": rnd, "title": "x", "url": "javascript:alert(1)"})[0] == 400
    assert carol_api.raw("GET", f"/v1/bookmarks?conv={enc(priv)}")[0] == 404
    add_bookmark(b, "https://example.com/runbook", "Runbook")
    expect(tid(b, "bookmark-dialog")).to_be_hidden()
    add_bookmark(a, "https://example.org/roadmap", "Roadmap")
    expect(tid(a, "bookmark-dialog")).to_be_hidden()
    reload_app(b)
    goto_channel(b, rnd)
    mark = lambda p, t: tid(p, "bookmark").filter(has_text=t)  # noqa: E731
    ln = mark(b, "Runbook").get_by_test_id("bookmark-link")
    expect(ln).to_have_attribute("href", "https://example.com/runbook", timeout=15_000)
    expect(ln).to_have_attribute("rel", "noopener noreferrer")
    expect(ln).to_have_attribute("target", "_blank")
    expect(mark(b, "Roadmap").get_by_test_id("bookmark-remove")).to_have_count(0)
    expect(main_msg(b, note)).to_be_visible(timeout=15_000)
    c.shot(b, "bookmarks")
    add_bookmark(b, "https://example.net/temp", "Temporary")
    mark(b, "Temporary").get_by_test_id("bookmark-remove").click()
    expect(mark(b, "Temporary")).to_have_count(0)
    # The operator removes Bob's bookmark.
    add_bookmark(b, "https://example.net/spam", "Off topic")
    expect(mark(b, "Off topic")).to_be_visible()
    goto_channel(a, "#general")
    goto_channel(a, rnd)
    expect(mark(a, "Off topic")).to_be_visible(timeout=30_000)
    mark(a, "Off topic").get_by_test_id("bookmark-remove").click()
    expect(mark(a, "Off topic")).to_have_count(0)
    wait_for(lambda: [x["title"] for x in bob_api("GET", f"/v1/bookmarks?conv={enc(rnd)}")["bookmarks"]] == ["Runbook", "Roadmap"], "bookmark list")
    log("bookmarks: persisted, removed by adder and by operator")

    # 4. has: search.
    send(a, f"plain words {n}")
    send(a, f"read https://example.com/spec {n}")
    send(a, f"pin this {n}")
    send(a, f"cheer this {n}")
    drop_file(a, f"notes-{n}.txt", "text/plain", "hello\n")
    expect(main_list(b).get_by_test_id("file-card")).to_be_visible(timeout=15_000)
    more_menu(a, main_msg(a, f"pin this {n}"), "msg-menu-pin")
    tool(main_msg(b, f"cheer this {n}"), "msg-react")
    b.locator('[data-testid="reaction-option"][data-emoji="🎉"]').click()
    file_id = wait_for(lambda: next((m["msgid"] for m in bob_api("GET", f"/v1/messages?conv={enc(rnd)}")["messages"] if m.get("file")), None), "file")
    want = {
        "file": file_id,
        "link": stored(bob_api, rnd, f"read https://example.com/spec {n}")["msgid"],
        "pin": stored(bob_api, rnd, f"pin this {n}")["msgid"],
        "reaction": stored(bob_api, rnd, f"cheer this {n}")["msgid"],
    }
    for kind, mid in want.items():
        q = f"has:{kind} in:{rnd}"
        wait_for(lambda: [h["message"]["msgid"] for h in bob_api("GET", f"/v1/search?q={enc(q)}")["results"]] == [mid], q)
        search(b, q)
        res = tid(b, "search-result")
        expect(res).to_have_count(1)
        expect(res).to_have_attribute("data-msgid", mid)
    c.shot(b, "search-has")
    tid(b, "search-input").fill("")
    tid(b, "search-input").blur()
    tid(b, "search-input").focus()
    expect(b.locator('[data-testid="search-hint"][data-token="has:pin"]')).to_be_visible()
    c.shot(b, "search-hints")
    b.keyboard.press("Escape")
    goto_channel(b, rnd)
    log("search: each has: filter returns exactly its hit")

    # 5. Mobile.
    b.set_viewport_size(MOBILE)
    goto_channel(b, rnd)
    expect(tid(b, "bookmarks-bar")).to_be_visible(timeout=15_000)
    expect(main_msg(b, f"cheer this {n}")).to_be_visible(timeout=15_000)
    c.mobile(b, "bookmarks")
    main_msg(b, f"cheer this {n}").get_by_test_id("message-text").click()
    expect(tid(b, "sheet-copy-link")).to_be_visible()
    tid(b, "sheet-forward").click()
    expect(tid(b, "forward-dialog")).to_be_visible()
    c.mobile(b, "forward-dialog")
    tid(b, "forward-cancel").click()
    b.evaluate("(u) => { location.hash = new URL(u).hash; }", link)
    expect(main_msg(b, old)).to_have_attribute("data-highlighted", "true", timeout=15_000)
    expect(main_msg(b, old)).to_be_in_viewport()
    c.mobile(b, "permalink")
    home(b)
    tid(b, "bnav-search").click()
    search(b, f"has:link in:{rnd}")
    expect(tid(b, "search-result")).to_have_count(1)
    c.mobile(b, "search-has")
    b.set_viewport_size(DESKTOP)
    carol.set_viewport_size(MOBILE)
    goto_channel(carol, "#general")
    box = main_msg(carol, f"from the vault {n}").get_by_test_id("quote-unavailable")
    expect(box).to_be_visible(timeout=15_000)
    box.scroll_into_view_if_needed()
    c.mobile(carol, "quote-unavailable")
    log("mobile layouts checked")


if __name__ == "__main__":
    sys.exit(run("slice16", __doc__, flow, users=("alice", "bob", "carol"), extra=("dave",)))
