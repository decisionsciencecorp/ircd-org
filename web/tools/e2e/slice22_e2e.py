#!/usr/bin/env python3
"""Slice 22 e2e: rename a channel and keep its history and settings.

    IRCD_BIN=... TOIGHT_SIDECAR_BIN=... python3 tools/e2e/slice22_e2e.py --shots dir

1. Setup: Alice creates a channel (operator), Bob joins it. Alice posts;
   Bob adds a bookmark, mutes the channel, and leaves a half-typed draft.
2. A non-operator cannot rename: Bob's Channel settings has no Rename
   button, `/rename` answers in plain words, and a raw RENAME from a
   member's IRC session (carol) is refused (482).
3. Alice renames it from Channel settings. Both browsers follow live:
   the open conversation, the title, the sidebar, "alice renamed #old to
   #new", and Bob's draft stay in place. The sidecar moves the channel
   (members, history, search with `in:#old`, GET /v1/channels/renames).
4. After a reload Bob still has the history, the bookmark, the mute, and
   the draft under the new name.
5. Old links: a conversation link and a message link with the old name
   open the renamed channel.
6. `/rename` to a name already in use is refused in plain words.
7. Desktop (1280x800) and mobile (390x844) screenshots.
"""

import sys

from parity_e2e import Api, goto_channel, home, reload_app, run, wait_for
from playwright.sync_api import expect
from features_e2e import DESKTOP, MOBILE, main_list, main_msg
from shell_e2e import channel_item, create_channel, join_via_browse, log, send, tid
from slice16_e2e import add_bookmark, copy_link, enc, msgid_of, stored
from slice17_e2e import Raw, settings

LIVE = 20_000


def mute_open(page, chan):
    """Mute the open channel from the header (bell, or the ⋯ menu)."""
    if tid(page, "mute-button").is_visible():
        tid(page, "mute-button").click()
        expect(tid(page, "mute-menu")).to_be_visible()
    else:
        tid(page, "header-more").click()
        expect(tid(page, "header-menu")).to_be_visible()
    tid(page, "conv-menu-mute").click()
    expect(channel_item(page, chan)).to_have_attribute("data-muted", "true", timeout=10_000)


def slash(page, line):
    box = tid(page, "composer-input")
    box.fill(line)
    box.press("Enter")


def channels(api):
    return api("GET", "/v1/channels")["channels"]


def flow(c):
    a, b, n = c.a, c.b, c.nonce
    alice_api, bob_api = c.api["A"], c.api["B"]
    old = create_channel(a, f"plan{n}", private=False)
    new = f"#launch{n}"
    wait_for(lambda: next((d for d in alice_api("GET", "/v1/channels/details")["channels"] if d["name"] == old), {}).get("is_op"),
             "alice is operator")
    join_via_browse(b, old)

    # 1. History, a bookmark, a mute, and a draft under the old name.
    first = f"the {n} rollout starts monday"
    send(a, first)
    first_id = msgid_of(main_msg(a, first))
    stored(bob_api, old, first)
    expect(main_msg(b, first)).to_be_visible(timeout=LIVE)
    link = copy_link(a, main_msg(a, first))
    assert link.endswith(f"/#/c/{enc(old)}/m/{first_id}"), link
    mark_title = f"Rollout doc {n}"
    add_bookmark(b, f"https://example.com/rollout-{n}", mark_title)
    expect(tid(b, "bookmark").filter(has_text=mark_title)).to_be_visible(timeout=LIVE)
    mute_open(b, old)
    draft = f"half-typed thought {n}"
    tid(b, "composer-input").fill(draft)
    wait_for(lambda: any(d["text"] == draft for d in bob_api("GET", "/v1/drafts")["drafts"]), "draft synced")
    log("setup: history, bookmark, mute, draft under the old name")

    # 2. A non-operator cannot rename.
    settings(b)
    expect(tid(b, "settings-rename")).to_be_hidden()
    tid(b, "settings-close").click()
    tid(b, "composer-input").fill("")
    slash(b, f"/rename {new}")
    expect(tid(b, "composer-error")).to_contain_text("Only channel operators can rename")
    tid(b, "composer-input").fill(draft)
    raw = Raw(c.stack.irc_port, "carol", c.stack.accounts["carol"])
    raw.expect(f"JOIN {old}", 366)
    raw.expect(f"RENAME {old} #carolwashere{n}", 482)
    raw.quit()
    log("non-operator: no button, /rename refused, raw RENAME 482")

    # 3. Alice renames it from Channel settings; both follow live.
    settings(a)
    expect(tid(a, "settings-rename")).to_be_visible()
    tid(a, "settings-rename").click()
    expect(tid(a, "chan-rename-step")).to_be_visible()
    expect(tid(a, "chan-rename-input")).to_have_value(old)
    tid(a, "chan-rename-input").fill("#general")
    tid(a, "chan-rename-confirm").click()
    expect(tid(a, "chan-rename-error")).to_contain_text("already taken")
    tid(a, "chan-rename-input").fill(new)
    expect(tid(a, "chan-rename-error")).to_be_hidden()
    c.shot(a, "chan-rename-step")
    tid(a, "chan-rename-confirm").click()
    expect(tid(a, "settings-dialog")).to_be_hidden()
    for page, line in ((a, f"You renamed {old} to {new}"), (b, f"alice renamed {old} to {new}")):
        expect(tid(page, "conversation-title")).to_have_text(new, timeout=LIVE)
        expect(main_list(page)).to_contain_text(line, timeout=LIVE)
        expect(main_msg(page, first)).to_be_visible()
        expect(channel_item(page, new)).to_be_visible()
        expect(channel_item(page, old)).to_have_count(0)
    expect(tid(b, "composer-input")).to_have_value(draft)
    expect(channel_item(b, new)).to_have_attribute("data-muted", "true")
    for page in (a, b):
        expect(tid(page, "bookmark").filter(has_text=mark_title)).to_be_visible(timeout=2_000)
    c.shot(a, "renamed")
    c.shot(b, "renamed-member")

    wait_for(lambda: new in channels(bob_api) and old not in channels(bob_api), "sidecar moved membership", 30)
    renames = bob_api("GET", "/v1/channels/renames")["renames"]
    assert any(r["old"] == old and r["channel"] == new and r["renamed_by"] == "alice" for r in renames), renames
    hist = bob_api("GET", f"/v1/messages?conv={enc(old)}")["messages"]
    assert any(m["text"] == first for m in hist), "history through the old name"
    found = bob_api("GET", f"/v1/search?q={enc(f'rollout in:{old}')}")["results"]
    assert any((r.get("message") or {}).get("msgid") == first_id for r in found), found
    wait_for(lambda: any(d["text"] == draft and d["conv"] == new for d in bob_api("GET", "/v1/drafts")["drafts"]), "draft moved")
    log("rename: both browsers follow; sidecar moved members, history, search, draft")

    # 4. After a reload Bob still has everything under the new name.
    reload_app(b)
    expect(channel_item(b, new)).to_be_visible(timeout=LIVE)
    expect(channel_item(b, new)).to_have_attribute("data-muted", "true", timeout=LIVE)
    expect(channel_item(b, old)).to_have_count(0)
    goto_channel(b, new)
    expect(main_msg(b, first)).to_be_visible(timeout=LIVE)
    expect(tid(b, "bookmark").filter(has_text=mark_title)).to_be_visible(timeout=LIVE)
    expect(tid(b, "composer-input")).to_have_value(draft, timeout=LIVE)
    c.shot(b, "after-reload")
    log("reload: history, bookmark, mute, draft kept")

    # 5. Old links open the renamed channel.
    goto_channel(b, "#general")
    b.goto(f"{c.base}/#/c/{enc(old)}")
    expect(tid(b, "app-shell")).to_be_visible(timeout=LIVE)
    expect(tid(b, "conversation-title")).to_have_text(new, timeout=LIVE)
    goto_channel(b, "#general")
    b.goto(link)
    expect(tid(b, "conversation-title")).to_have_text(new, timeout=LIVE)
    expect(main_msg(b, first)).to_have_attribute("data-highlighted", "true", timeout=LIVE)
    c.shot(b, "old-permalink")
    log("old conversation and message links open the renamed channel")

    # 6. /rename to a taken name.
    goto_channel(a, new)
    slash(a, "/rename #general")
    expect(tid(a, "composer-error")).to_contain_text("already taken")
    tid(a, "composer-input").fill("")

    # 7. Mobile.
    for page in (a, b):
        page.set_viewport_size(MOBILE)
    goto_channel(b, new)
    goto_channel(a, new)
    slash(a, f"/rename #tmp{n}")
    expect(main_list(b)).to_contain_text(f"alice renamed {new} to #tmp{n}", timeout=LIVE)
    c.mobile(b, "renamed-member")
    slash(a, f"/rename {new}")
    expect(tid(a, "conversation-title")).to_have_text(new, timeout=LIVE)
    goto_channel(a, new)
    settings(a)
    tid(a, "settings-rename").click()
    expect(tid(a, "chan-rename-step")).to_be_visible()
    c.mobile(a, "chan-rename-step")
    tid(a, "chan-rename-cancel").click()
    expect(tid(a, "settings-main")).to_be_visible()
    tid(a, "settings-close").click()
    for page in (a, b):
        home(page)
        page.set_viewport_size(DESKTOP)
    log("mobile layouts checked")


if __name__ == "__main__":
    sys.exit(run("slice22", __doc__, flow, extra=("carol",)))
