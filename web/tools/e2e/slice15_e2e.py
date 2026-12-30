#!/usr/bin/env python3
"""Slice 15 e2e: Unreads / Catch Up, Threads view, quick switcher, sections.

    IRCD_BIN=... TOIGHT_SIDECAR_BIN=... python3 tools/e2e/slice15_e2e.py --shots dir

1. Alice posts in two channels; Bob marks one read in Unreads, then all.
2. A thread shows in Bob's Threads view; his inline reply and Alice's answer are live.
3. Ctrl+K jumps to a channel and a DM; Alt+Shift+Down finds an unread; Ctrl+/ lists shortcuts.
4. A custom section survives reload and keeps unread rows when collapsed.
5. Mobile Catch Up, Threads, switcher, and sections.
"""

import sys

from parity_e2e import goto_channel, home, reload_app, reply_in_thread, run, wait_for
from playwright.sync_api import expect
from features_e2e import DESKTOP, MOBILE, main_msg, thread_msg, tool
from shell_e2e import channel_item, create_channel, join_via_browse, log, send, tid


def group(page, conv):
    return page.locator(f'[data-testid="unreads-group"][data-conv="{conv}"]')


def section(page, name):
    return page.locator(f'[data-testid="custom-section"][data-section="{name}"]')


def flow(c):
    a, b, n = c.a, c.b, c.nonce
    bob = c.api["B"]

    def server_unread():
        return {e["conv"]: e["unread"] for e in bob("GET", "/v1/unread")["conversations"] if e["unread"]}

    one = create_channel(a, f"alpha{n}", private=False)
    join_via_browse(b, one)
    two = create_channel(a, f"beta{n}", private=False)
    join_via_browse(b, two)

    def post_both(tag):
        goto_channel(b, "#general")
        b.wait_for_timeout(1500)
        bob("POST", "/v1/read/all")
        for ch in (one, two):
            goto_channel(a, ch)
            send(a, f"{tag} in {ch[1:]} {n}")
            expect(channel_item(b, ch)).to_have_attribute("data-unread", "true", timeout=15_000)
        wait_for(lambda: set(server_unread()) >= {one, two}, "server unreads")

    # 1. Unreads.
    post_both("news")
    tid(b, "nav-unreads").click()
    expect(tid(b, "unreads-view")).to_have_attribute("data-mode", "list")
    expect(group(b, one)).to_contain_text(f"news in {one[1:]}")
    expect(group(b, two)).to_contain_text(f"news in {two[1:]}")
    send(a, f"live while open {n}")
    expect(group(b, two)).to_contain_text(f"live while open {n}", timeout=15_000)
    c.shot(b, "unreads")
    group(b, one).get_by_test_id("unreads-collapse").click()
    expect(group(b, one)).to_have_attribute("data-collapsed", "true")
    group(b, one).get_by_test_id("unreads-collapse").click()
    group(b, one).get_by_test_id("unreads-mark-read").click()
    expect(group(b, one)).to_have_count(0)
    expect(channel_item(b, one)).to_have_attribute("data-unread", "false")
    wait_for(lambda: one not in server_unread() and server_unread().get(two) == 2, "one channel read")
    tid(b, "unreads-mark-all").click()
    expect(tid(b, "unreads-empty")).to_be_visible()
    expect(channel_item(b, two)).to_have_attribute("data-unread", "false")
    wait_for(lambda: not server_unread(), "all read")
    log("unreads: marked one then all")

    # 2. Threads.
    goto_channel(a, one)
    goto_channel(b, one)
    root = f"thread root {n}"
    send(a, root)
    expect(main_msg(b, root)).to_be_visible()
    tool(main_msg(b, root), "msg-reply")
    reply_in_thread(b, f"bob first {n}")
    expect(thread_msg(b, f"bob first {n}")).to_be_visible()
    tid(b, "thread-close").click()
    main_msg(a, root).get_by_test_id("thread-link").click()
    reply_in_thread(a, f"alice answer {n}")
    wait_for(lambda: any(t["unread_count"] == 1 for t in bob("GET", "/v1/threads")["threads"]), "unread thread")
    tid(b, "nav-threads").click()
    item = tid(b, "threads-item").filter(has_text=root)
    expect(item).to_contain_text(f"alice answer {n}")
    expect(item.get_by_test_id("threads-unread")).to_be_visible()
    wait_for(lambda: bob("GET", "/v1/threads")["threads"][0]["unread_count"] == 0, "thread read when viewed")
    item.get_by_test_id("threads-reply-input").fill(f"inline reply {n}")
    item.get_by_test_id("threads-reply-send").click()
    expect(item).to_contain_text(f"inline reply {n}")
    expect(thread_msg(a, f"inline reply {n}")).to_be_visible(timeout=15_000)
    reply_in_thread(a, f"live answer {n}")
    expect(item).to_contain_text(f"live answer {n}", timeout=15_000)
    expect(item.get_by_test_id("threads-count")).to_have_attribute("data-count", "4")
    b.wait_for_timeout(5000)  # the delayed refetch must keep the same picture
    expect(item.get_by_test_id("threads-count")).to_have_attribute("data-count", "4")
    expect(item).to_contain_text(f"inline reply {n}")
    wait_for(lambda: bob("GET", "/v1/threads")["threads"][0]["unread_count"] == 0, "live reply read")
    c.shot(b, "threads")
    tid(a, "thread-close").click()
    log("threads: inline reply and live answer")

    # 3. Quick switcher and shortcuts.
    b.keyboard.press("Control+k")
    expect(tid(b, "switcher")).to_be_visible()
    tid(b, "switcher-input").fill(f"beta{n}")
    sel = b.locator('[data-testid="switcher-item"][aria-selected="true"]')
    expect(sel).to_have_attribute("data-conv", two)
    c.shot(b, "switcher")
    b.keyboard.press("Enter")
    expect(tid(b, "switcher")).to_be_hidden()
    expect(tid(b, "conversation-title")).to_have_text(two)
    tid(b, "composer-input").focus()
    b.keyboard.press("Control+k")
    expect(tid(b, "switcher")).to_be_visible()
    b.keyboard.press("Escape")
    expect(tid(b, "switcher")).to_be_hidden()
    expect(tid(b, "composer-input")).to_be_focused()
    b.keyboard.press("Control+k")
    tid(b, "switcher-input").fill("alice")
    expect(sel).to_have_attribute("data-conv", "@alice")
    b.keyboard.press("Enter")
    expect(tid(b, "conversation-title")).to_have_text("alice")
    send(b, f"hello from switcher {n}")
    send(a, f"jump here {n}")
    expect(channel_item(b, one)).to_have_attribute("data-unread", "true", timeout=15_000)
    b.keyboard.press("Alt+Shift+ArrowDown")
    expect(tid(b, "conversation-title")).to_have_text(one)
    b.keyboard.press("Control+/")
    expect(tid(b, "shortcuts-dialog")).to_be_visible()
    c.shot(b, "shortcuts")
    tid(b, "shortcuts-close").click()
    expect(tid(b, "shortcuts-dialog")).to_be_hidden()
    log("switcher and shortcuts work")

    # 4. Custom sections.
    tid(b, "section-create").click()
    tid(b, "section-name-input").fill("Projects")
    tid(b, "section-save").click()
    expect(section(b, "Projects")).to_be_visible()
    tid(b, "header-more").click()
    tid(b, "conv-menu-move").click()
    b.locator('[data-testid="move-target"][data-section="Projects"]').click()
    expect(channel_item(section(b, "Projects"), one)).to_be_visible()
    expect(channel_item(b, one)).to_have_count(1)
    wait_for(lambda: bob("GET", "/v1/sidebar/sections")["sections"][0]["convs"] == [one], "section saved")
    assert c.api["A"]("GET", "/v1/sidebar/sections")["sections"] == []
    reload_app(b)
    expect(channel_item(section(b, "Projects"), one)).to_be_visible(timeout=15_000)
    goto_channel(b, "#general")
    section(b, "Projects").get_by_test_id("section-toggle").click()
    expect(section(b, "Projects")).to_have_attribute("data-collapsed", "true")
    expect(channel_item(b, one)).to_have_count(0)
    send(a, f"peek out {n}")
    expect(channel_item(section(b, "Projects"), one)).to_have_attribute("data-unread", "true", timeout=15_000)
    c.shot(b, "sections")
    section(b, "Projects").get_by_test_id("section-toggle").click()
    section(b, "Projects").get_by_test_id("section-menu-button").click()
    tid(b, "section-rename").click()
    tid(b, "section-name-input").fill("Launch")
    tid(b, "section-save").click()
    expect(channel_item(section(b, "Launch"), one)).to_be_visible()
    log("custom section persisted and collapsed correctly")

    # 5. Mobile.
    post_both("mobile")
    b.set_viewport_size(MOBILE)
    home(b)
    expect(section(b, "Launch")).to_be_visible()
    c.mobile(b, "sections")
    tid(b, "nav-unreads").click()
    expect(tid(b, "unreads-view")).to_have_attribute("data-mode", "catchup")
    expect(tid(b, "catchup-progress")).to_have_text("1 of 2")
    expect(tid(b, "unreads-group")).to_have_count(1)
    c.mobile(b, "catchup")
    tid(b, "catchup-next").click()
    expect(tid(b, "catchup-progress")).to_have_text("2 of 2")
    tid(b, "unreads-mark-read").click()
    expect(tid(b, "catchup-done")).to_be_visible()
    wait_for(lambda: len(server_unread()) == 1, "one kept unread")
    home(b)
    tid(b, "nav-threads").click()
    expect(tid(b, "threads-item").filter(has_text=root)).to_be_visible()
    c.mobile(b, "threads")
    home(b)
    tid(b, "switcher-open").click()
    tid(b, "switcher-input").fill(f"alpha{n}")
    expect(sel).to_have_attribute("data-conv", one)
    c.mobile(b, "switcher")
    sel.click()
    expect(tid(b, "conversation-title")).to_have_text(one)
    expect(tid(b, "composer-input")).to_be_visible()
    b.set_viewport_size(DESKTOP)

    section(b, "Launch").get_by_test_id("section-menu-button").click()
    tid(b, "section-delete").click()
    tid(b, "confirm-ok").click()
    expect(section(b, "Launch")).to_have_count(0)
    expect(channel_item(b, one)).to_be_visible()
    log("mobile catch up, threads, switcher; section deleted")


if __name__ == "__main__":
    sys.exit(run("slice15", __doc__, flow))
