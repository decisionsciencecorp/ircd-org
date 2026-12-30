#!/usr/bin/env python3
"""Slice 20 e2e: long and multi-paragraph messages stay one message.

    IRCD_BIN=... TOIGHT_SIDECAR_BIN=... python3 tools/e2e/slice20_e2e.py --shots dir

Needs an org-mode ircd that offers `batch` and `draft/multiline` (the
harness starts one). Checks:

1. A multi-paragraph message (blank lines kept) and a 3000-character
   message each arrive as ONE message for both users, are stored as one
   sidecar row, and survive a reload for both.
2. The same in a DM, a thread reply, and an edit.
3. Search finds a word from a later paragraph; the result is that message.
4. Over the limit (16,384 bytes): refused, the text stays in the composer
   with how much is over; the editor refuses too. Nothing is sent.
5. Desktop and mobile screenshots.
"""

import sys
from urllib.parse import quote

from parity_e2e import goto_channel, home, reload_app, reply_in_thread, run, wait_for
from playwright.sync_api import expect
from features_e2e import (
    DESKTOP,
    MOBILE,
    dm_item,
    main_list,
    main_msg,
    more_menu,
    open_dm_item,
    open_new_dm,
    search,
    thread_msg,
    tool,
)
from shell_e2e import log, send, tid

POLL = 20_000
LIMIT = 16384


def enc(s):
    return quote(s, safe="")


def text_of(msg):
    """The rendered message text, line breaks included (textContent)."""
    return msg.get_by_test_id("message-text").evaluate("el => el.textContent")


def one(locator, text, what):
    """Exactly one message matching `locator`, whose text is `text`."""
    expect(locator).to_have_count(1, timeout=POLL)
    expect(locator).to_have_attribute("data-pending", "false", timeout=POLL)
    got = wait_for(lambda: text_of(locator) if text_of(locator).startswith(text) else None, what)
    assert got.startswith(text), (what, got[:200])
    return locator


def send_text(page, text, box="composer-input", button="composer-send"):
    """Fill the composer (real newlines) and send with the Send button."""
    input_ = tid(page, box)
    input_.click()
    input_.fill(text)
    tid(page, button).click()
    expect(input_).to_have_value("")


def rows(api, conv):
    return api("GET", f"/v1/messages?conv={enc(conv)}&limit=100")["messages"]


def stored_once(api, conv, text, parts=()):
    """One sidecar row with exactly `text`, and none for a piece of it."""
    def find():
        ms = rows(api, conv)
        hit = [m for m in ms if m["text"] == text]
        return (hit, ms) if hit else None

    hit, ms = wait_for(find, f"stored {text[:40]!r}", timeout_s=20)
    assert len(hit) == 1, hit
    for part in parts:
        assert not any(m["text"] == part for m in ms), f"{part!r} was stored as its own message"
    return hit[0]


def paragraphs(tag, n):
    return (
        f"Release notes {tag} {n}",
        f"First paragraph p1{tag}{n} explains what changed and why it matters.",
        f"Second paragraph p2{tag}{n} lists what to do next.",
    )


def flow(c):
    a, b, n = c.a, c.b, c.nonce
    alice_api, bob_api = c.api["A"], c.api["B"]
    goto_channel(a, "#general")
    goto_channel(b, "#general")
    send(a, f"warm up {n}")
    expect(main_msg(b, f"warm up {n}")).to_be_visible(timeout=POLL)

    # 1a. Multi-paragraph message: one message, blank lines kept.
    p = paragraphs("ch", n)
    multi = "\n\n".join(p)
    send_text(a, multi)
    for page in (a, b):
        one(main_msg(page, f"p1ch{n}"), multi, "multi-paragraph")
        expect(main_msg(page, f"p2ch{n}")).to_have_count(1)
    stored_once(bob_api, "#general", multi, parts=p)
    c.shot(b, "multi-paragraph")
    log("multi-paragraph message arrived as one, blank lines kept")

    # 1b. A 3000-character message: one message, not split.
    words = " ".join(f"long{n}w{i:04d}" for i in range(400))
    long_text = f"start{n} {words}"[: 3000 - len(f" end{n}")] + f" end{n}"
    long_text = long_text.replace("  ", " ")
    assert len(long_text) >= 2990, len(long_text)
    send_text(a, long_text)
    for page in (a, b):
        msg = main_msg(page, f"start{n}")
        one(msg, long_text, "3000-character message")
        expect(main_msg(page, f"end{n}")).to_have_count(1)
    stored_once(bob_api, "#general", long_text)
    main_msg(b, f"start{n}").scroll_into_view_if_needed()
    c.shot(b, "long-message")
    log(f"{len(long_text)}-character message arrived as one")

    # 1c. Both survive a reload, for both users.
    reload_app(a)
    reload_app(b)
    for page in (a, b):
        goto_channel(page, "#general")
        one(main_msg(page, f"p1ch{n}"), multi, "multi-paragraph after reload")
        one(main_msg(page, f"start{n}"), long_text, "long message after reload")
    log("reload keeps both as single messages")

    # 2a. Thread reply with paragraphs.
    root = f"thread root {n}"
    send(a, root)
    expect(main_msg(b, root)).to_be_visible(timeout=POLL)
    tool(main_msg(b, root), "msg-reply")
    expect(tid(b, "thread-panel")).to_be_visible()
    tp = paragraphs("th", n)
    reply = "\n\n".join(tp)
    tid(b, "thread-input").fill(reply)
    tid(b, "thread-input").press("Enter")
    expect(tid(b, "thread-input")).to_have_value("")
    one(thread_msg(b, f"p1th{n}"), reply, "thread reply (bob)")
    tool(main_msg(a, root), "msg-reply")
    expect(tid(a, "thread-panel")).to_be_visible()
    one(thread_msg(a, f"p1th{n}"), reply, "thread reply (alice)")
    expect(main_list(a).locator('[data-testid="message"]').filter(has_text=f"p1th{n}")).to_have_count(0)
    stored_once(alice_api, "#general", reply, parts=tp)
    c.shot(a, "thread-reply")
    reply_in_thread(a, f"thanks {n}")
    tid(a, "thread-close").click()
    tid(b, "thread-close").click()
    log("thread reply with paragraphs is one reply")

    # 2b. Edit a message into paragraphs.
    typo = f"edit me {n}"
    send(a, typo)
    expect(main_msg(b, typo)).to_be_visible(timeout=POLL)
    ep = (f"Edited {n}", f"Now with a second paragraph e2{n}.", f"And a third e3{n}.")
    edited = "\n\n".join(ep)
    more_menu(a, main_msg(a, typo), "msg-menu-edit")
    expect(tid(a, "message-editor")).to_be_visible()
    tid(a, "edit-input").fill(edited)
    c.shot(a, "edit")
    tid(a, "edit-save").click()
    expect(tid(a, "message-editor")).to_have_count(0)
    for page in (a, b):
        msg = main_msg(page, f"e2{n}")
        one(msg, edited, "edited message")
        expect(msg).to_have_attribute("data-edited", "true")
        expect(msg.get_by_test_id("message-edited")).to_be_visible()
    wait_for(lambda: any(m["text"] == edited and m.get("edited") for m in rows(bob_api, "#general")), "edit stored")
    log("edit into paragraphs applied for both")

    # 2c. DM with paragraphs.
    open_new_dm(a, "bob")
    dp = paragraphs("dm", n)
    dm = "\n\n".join(dp)
    send_text(a, dm)
    one(main_msg(a, f"p1dm{n}"), dm, "dm (alice)")
    expect(dm_item(b, "alice")).to_be_attached(timeout=POLL)
    open_dm_item(b, "alice")
    one(main_msg(b, f"p1dm{n}"), dm, "dm (bob)")
    stored_once(bob_api, "@alice", dm, parts=dp)
    c.shot(b, "dm")
    log("DM with paragraphs is one message")

    # 3. Search finds a later paragraph; the result is the whole message.
    q = f"p2ch{n}"
    hit = wait_for(
        lambda: [r["message"] for r in bob_api("GET", f"/v1/search?q={enc(q)}")["results"]],
        f"search {q}",
        timeout_s=20,
    )
    assert len(hit) == 1 and hit[0]["text"] == multi, hit
    goto_channel(b, "#general")
    search(b, q)
    res = tid(b, "search-result")
    expect(res).to_have_count(1, timeout=POLL)
    expect(res).to_have_attribute("data-msgid", hit[0]["msgid"])
    expect(res).to_contain_text(f"p1ch{n}")
    expect(res).to_contain_text(f"p2ch{n}")
    c.shot(b, "search")
    b.keyboard.press("Escape")
    goto_channel(b, "#general")
    log("search finds the second paragraph in the one message")

    # 4. Over the limit: refused, kept, and the error says how much.
    goto_channel(a, "#general")
    over = 500
    unit = f"overlimit{n} "
    big = (unit * ((LIMIT + over) // len(unit) + 2))[: LIMIT + over - 1] + "!"
    assert len(big.encode()) == LIMIT + over
    box = tid(a, "composer-input")
    box.click()
    box.fill(big)
    tid(a, "composer-send").click()
    err = tid(a, "composer-error")
    expect(err).to_be_visible()
    expect(err).to_have_text(f"This message is {over} characters over the limit of 16,384. Shorten it to send it.")
    expect(box).to_have_value(big)
    box.press("Enter")
    expect(box).to_have_value(big)
    c.shot(a, "over-limit")
    a.wait_for_timeout(1500)
    expect(main_msg(b, f"overlimit{n}")).to_have_count(0)
    expect(main_msg(a, f"overlimit{n}")).to_have_count(0)
    assert not any(f"overlimit{n}" in m["text"] for m in rows(bob_api, "#general"))
    # Shortening it clears the error and sends one message.
    fits = big[: 4000 - 1] + "."
    box.fill(fits)
    expect(err).to_be_hidden()
    tid(a, "composer-send").click()
    expect(box).to_have_value("")
    one(main_msg(b, f"overlimit{n}"), fits, "shortened message")
    log("over-limit message refused and kept; shortened one sent")

    # The editor refuses too and stays open.
    more_menu(a, main_msg(a, f"warm up {n}"), "msg-menu-edit")
    tid(a, "edit-input").fill(big)
    tid(a, "edit-save").click()
    expect(tid(a, "edit-error")).to_contain_text(f"{over} characters over the limit")
    expect(tid(a, "message-editor")).to_be_visible()
    tid(a, "edit-cancel").click()
    expect(main_msg(b, f"warm up {n}")).to_have_attribute("data-edited", "false")
    log("over-limit edit refused")

    # 5. Mobile.
    b.set_viewport_size(MOBILE)
    goto_channel(b, "#general")
    msg = main_msg(b, f"p1ch{n}")
    one(msg, multi, "multi-paragraph on mobile")
    msg.scroll_into_view_if_needed()
    c.mobile(b, "multi-paragraph")
    main_msg(b, f"start{n}").scroll_into_view_if_needed()
    c.mobile(b, "long-message")
    home(b)
    b.set_viewport_size(DESKTOP)
    goto_channel(b, "#general")

    a.set_viewport_size(MOBILE)
    goto_channel(a, "#general")
    box = tid(a, "composer-input")
    box.click()
    box.fill(big)
    tid(a, "composer-send").click()
    expect(tid(a, "composer-error")).to_be_visible()
    expect(box).to_have_value(big)
    c.mobile(a, "over-limit")
    box.fill("")
    a.set_viewport_size(DESKTOP)
    goto_channel(a, "#general")
    log("mobile layouts checked")


if __name__ == "__main__":
    sys.exit(run("slice20", __doc__, flow))
