#!/usr/bin/env python3
"""Slice 17 e2e: moderation, bans, operators, channel settings, archive.

    IRCD_BIN=... TOIGHT_SIDECAR_BIN=... python3 tools/e2e/slice17_e2e.py --shots dir

1. An operator removes an offline member: the org store drops the membership
   and the sidecar answers 404. With org mode off the same KICK is 441.
2. Operator toggle, non-op 482, ban (474), ban list, unban, rejoin.
3. Topic and description; archive hides the composer, refuses a raw PRIVMSG
   with 404, keeps history searchable; unarchive restores posting.
4. Mobile layouts.
"""

import base64
import os
import socket
import sqlite3
import sys
import time

from parity_e2e import Api, goto_channel, home, reload_app, run, wait_for
from playwright.sync_api import expect
from features_e2e import DESKTOP, MOBILE, find_result, main_list, main_msg, more_menu, tool
from shell_e2e import channel_item, create_channel, join_via_browse, log, send, tid
from slice16_e2e import enc, msgid_of, stored


class Raw:
    """A plaintext IRC client that stays connected."""

    def __init__(self, port, nick, password=None):
        self.nick = nick
        self.s = socket.create_connection(("127.0.0.1", port), timeout=15)
        self.f = self.s.makefile("rb")
        self.n = 0
        if password:
            self.out("CAP LS 302")
        self.out(f"NICK {nick}")
        self.out(f"USER {nick} 0 * :{nick}")
        if password:
            self.until(" LS ")
            self.out("CAP REQ :sasl")
            self.until(" ACK ")
            self.out("AUTHENTICATE PLAIN")
            self.until("AUTHENTICATE +")
            self.out("AUTHENTICATE " + base64.b64encode(f"{nick}\0{nick}\0{password}".encode()).decode())
            self.until(" 903 ")
            self.out("CAP END")
        self.until(" 001 ")

    def out(self, line):
        self.s.sendall((line + "\r\n").encode())

    def until(self, needle):
        got, end = [], time.time() + 15
        while time.time() < end:
            raw = self.f.readline()
            if not raw:
                break
            line = raw.decode("utf-8", "replace").rstrip("\r\n")
            if line.startswith("PING "):
                self.out("PONG " + line[5:])
                continue
            got.append(line)
            if needle in line:
                return got
        raise AssertionError(f"{self.nick}: no {needle!r} in {got[-10:]}")

    def ask(self, line):
        """Send `line`; return everything received up to a following PONG."""
        self.n += 1
        self.out(line)
        self.out(f"PING :sync{self.n}x")
        return self.until(f"sync{self.n}x")

    def expect(self, line, code):
        got = self.ask(line)
        assert any(f" {code} {self.nick} " in g for g in got), f"{line}: wanted {code}, got {got}"

    def quit(self):
        self.out("QUIT :bye")
        self.s.close()


def org(c, sql, *args):
    db = sqlite3.connect(f"file:{os.path.join(c.stack.tmp, 'data', 'org.sqlite3')}?mode=ro", uri=True)
    try:
        return [r[0] for r in db.execute(sql, args)]
    finally:
        db.close()


def roles(c, chan, account):
    return set(org(c, "SELECT role FROM org_channel_account WHERE channel=? AND account=?", chan, account))


def member(page, nick):
    return page.locator(f'[data-testid="member-item"][data-nick="{nick}"]')


def members(page):
    if tid(page, "member-panel").is_hidden():
        tid(page, "member-count").click()
    expect(tid(page, "member-panel")).to_be_visible()


def moderate(page, nick, item=None):
    members(page)
    page.locator(f'[data-testid="member-menu"][data-nick="{nick}"]').click()
    expect(tid(page, "moderate-menu")).to_have_attribute("data-nick", nick)
    if item:
        tid(page, item).click()


def confirm(page, reason=""):
    expect(tid(page, "moderate-dialog")).to_be_visible()
    if reason:
        tid(page, "moderate-reason").fill(reason)
    tid(page, "moderate-confirm").click()
    expect(tid(page, "moderate-dialog")).to_be_hidden()


def settings(page):
    tid(page, "header-more").click()
    tid(page, "header-menu-settings").click()
    expect(tid(page, "settings-dialog")).to_be_visible()


def detail(api, chan):
    return next((d for d in api("GET", "/v1/channels/details")["channels"] if d["name"] == chan), {})


def archived_item(page, chan):
    return page.locator(f'[data-testid="browse-archived-item"][data-channel="{chan}"]')


def open_archived(page, chan, shot=None):
    home(page)
    expect(channel_item(page, chan)).to_have_count(0)
    tid(page, "browse-channels").click()
    item = archived_item(page, chan)
    expect(item).to_be_visible(timeout=15_000)
    expect(page.locator(f'[data-testid="browse-item"][data-channel="{chan}"]')).to_have_count(0)
    if shot:
        shot()
    item.get_by_test_id("browse-archived-open").click()
    expect(tid(page, "browse-dialog")).to_be_hidden()
    expect(tid(page, "conversation-title")).to_have_text(chan)


def org_off(c):
    port = c.stack.free_port()
    cfg = os.path.join(c.stack.tmp, "plain.toml")
    with open(cfg, "w") as f:
        f.write(f'[server]\nname = "plain.chat.local"\n[[listen]]\nbind = "127.0.0.1:{port}"\ntls = false\n')
    proc = c.stack.spawn("ircd-plain", [c.stack.ircd_bin, "--config", cfg])
    c.stack.wait_port(port, "ircd-plain", proc)
    one, two = Raw(port, "one"), Raw(port, "two")
    one.expect("JOIN #plain", 366)
    two.expect("JOIN #plain", 366)
    two.quit()
    one.until(" QUIT ")
    one.expect("KICK #plain two", 441)
    got = one.ask("MODE #plain +A")
    assert not any("MODE #plain +A" in g for g in got), got
    one.quit()
    proc.terminate()


def flow(c):
    a, b, n = c.a, c.b, c.nonce
    alice_api, bob_api = c.api["A"], c.api["B"]
    c.users["C"] = ("carol", c.stack.accounts["carol"])
    carol_api = Api(c, "C")

    def carol():
        return Raw(c.stack.irc_port, "carol", c.stack.accounts["carol"])

    chan = create_channel(a, "launch", private=False)
    wait_for(lambda: detail(alice_api, chan).get("is_op"), "alice is operator")
    join_via_browse(b, chan)
    word = f"quokka{n}"
    plan = f"the {word} plan is final"
    send(a, plan)
    plan_id = msgid_of(main_msg(a, plan))
    hello = f"carol was here {n}"
    c.stack.seed_as("carol", chan, [hello])
    stored(carol_api, chan, hello)
    hist = f"/v1/messages?conv={enc(chan)}"
    find = f"/v1/search?q={enc(f'{word} in:{chan}')}"
    assert len(carol_api("GET", find)["results"]) == 1

    # 1. Kick an offline member.
    members(a)
    expect(tid(a, "member-offline-head")).to_be_visible()
    expect(member(a, "carol")).to_have_attribute("data-offline", "true")
    expect(member(a, "alice")).to_have_attribute("data-op", "true")
    expect(a.locator('[data-testid="member-menu"][data-nick="alice"]')).to_have_count(0)
    assert "member" in roles(c, chan, "carol")
    moderate(a, "carol")
    expect(tid(a, "member-op")).to_have_count(0)
    c.shot(a, "moderate-menu")
    tid(a, "member-kick").click()
    tid(a, "moderate-reason").fill("moved teams")
    c.shot(a, "kick-dialog")
    confirm(a)
    expect(member(a, "carol")).to_have_count(0)
    expect(main_list(a)).to_contain_text("carol was removed by alice (moved teams)")
    wait_for(lambda: not roles(c, chan, "carol"), "membership gone from org store")
    wait_for(lambda: carol_api.raw("GET", hist)[0] == 404, "history 404")
    assert carol_api.raw("GET", find)[0] == 404
    assert carol_api("GET", f"/v1/search?q={word}")["results"] == []
    org_off(c)
    log("offline kick: membership gone, history and search 404; org-off kick is 441")

    # 2. Operators and bans.
    members(b)
    expect(member(b, "alice")).to_be_visible()
    expect(tid(b, "member-menu")).to_have_count(0)
    tool(main_msg(b, plan), "msg-more")
    expect(tid(b, "message-menu")).to_be_visible()
    expect(tid(b, "msg-menu-moderate")).to_have_count(0)
    b.keyboard.press("Escape")
    settings(b)
    expect(tid(b, "settings-admin")).to_be_hidden()
    expect(tid(b, "settings-description")).not_to_be_editable()
    tid(b, "settings-close").click()
    assert bob_api.raw("PUT", f"/v1/channels/{enc(chan)}/meta", {"description": "nope"})[0] == 403

    raw = carol()
    raw.expect(f"JOIN {chan}", 366)
    for line in (f"KICK {chan} bob", f"MODE {chan} +o bob", f"MODE {chan} +b bob!*@*", f"MODE {chan} +A"):
        raw.expect(line, 482)

    reply = f"looks good to me {n}"
    send(b, reply)
    msgid_of(main_msg(a, reply))
    more_menu(a, main_msg(a, reply), "msg-menu-moderate")
    expect(tid(a, "member-op")).to_have_text("Make operator")
    tid(a, "member-op").click()
    expect(member(a, "bob")).to_have_attribute("data-op", "true")
    expect(b.locator('[data-testid="member-menu"][data-nick="alice"]')).to_be_visible()
    wait_for(lambda: "op" in roles(c, chan, "bob"), "op stored")
    wait_for(lambda: detail(bob_api, chan).get("is_op"), "sidecar sees op")
    c.shot(a, "operators")
    moderate(a, "bob")
    expect(tid(a, "member-op")).to_have_text("Remove operator")
    tid(a, "member-op").click()
    expect(member(a, "bob")).to_have_attribute("data-op", "false")
    expect(tid(b, "member-menu")).to_have_count(0)
    wait_for(lambda: roles(c, chan, "bob") == {"member"}, "op removed")
    wait_for(lambda: detail(bob_api, chan).get("is_op") is False, "sidecar sees deop")

    moderate(a, "carol", "member-ban")
    expect(tid(a, "moderate-also-kick")).to_be_checked()
    confirm(a, "spam")
    raw.until(f" KICK {chan} carol ")
    raw.expect(f"JOIN {chan}", 474)
    assert org(c, "SELECT mask FROM org_channel_ban WHERE channel=?", chan) == ["carol!*@*"]

    moderate(a, "bob", "member-ban")
    confirm(a)
    expect(main_list(b)).to_contain_text("You were removed")
    tid(b, "browse-channels").click()
    b.locator(f'[data-testid="browse-item"][data-channel="{chan}"]').get_by_test_id("browse-join").click()
    expect(tid(b, "toast").filter(has_text="You are banned").last).to_be_visible()
    if tid(b, "browse-dialog").is_visible():
        b.keyboard.press("Escape")

    settings(a)
    tid(a, "settings-bans").click()
    expect(tid(a, "ban-item")).to_have_count(2)
    c.shot(a, "bans")
    for who in ("carol", "bob"):
        a.locator(f'[data-testid="ban-remove"][data-mask="{who}!*@*"]').click()
        expect(a.locator(f'[data-testid="ban-item"][data-mask="{who}!*@*"]')).to_have_count(0)
    expect(tid(a, "bans-empty")).to_be_visible()
    tid(a, "bans-close").click()
    tid(a, "settings-close").click()
    raw.expect(f"JOIN {chan}", 366)
    join_via_browse(b, chan)
    expect(member(a, "bob")).to_have_attribute("data-offline", "false")
    log("operators toggle; non-op 482; ban 474; unban and rejoin")

    # 3. Settings and archive.
    desc = "Planning for the spring launch"
    settings(a)
    tid(a, "settings-topic").fill("Ship in March")
    tid(a, "settings-description").fill(desc)
    c.shot(a, "settings")
    tid(a, "settings-save").click()
    expect(tid(a, "settings-dialog")).to_be_hidden()
    expect(tid(a, "channel-description")).to_have_text(desc)
    expect(tid(b, "conversation-topic")).to_contain_text("Ship in March")
    assert detail(bob_api, chan)["description"] == desc
    expect(tid(b, "channel-description")).to_have_text(desc, timeout=25_000)

    settings(a)
    tid(a, "settings-archive").click()
    expect(tid(a, "archive-step")).to_be_visible()
    c.shot(a, "archive-confirm")
    tid(a, "archive-cancel").click()
    tid(a, "settings-archive").click()
    tid(a, "archive-confirm").click()
    for p in (a, b):
        expect(tid(p, "archived-text")).to_contain_text("This channel is archived")
        expect(tid(p, "composer")).to_be_hidden()
        expect(channel_item(p, chan)).to_have_count(0)
    expect(tid(a, "archived-unarchive")).to_be_visible()
    expect(tid(b, "archived-unarchive")).to_be_hidden()
    expect(main_msg(a, plan).get_by_test_id("msg-react")).to_have_count(0)
    raw.expect(f"PRIVMSG {chan} :blocked{n}", 404)
    wait_for(lambda: org(c, "SELECT archived FROM org_channel WHERE name=?", chan) == [1], "archived stored")
    wait_for(lambda: detail(bob_api, chan).get("archived"), "sidecar sees archive")
    assert alice_api.raw("PUT", f"/v1/pins/{plan_id}")[0] == 403
    c.shot(a, "archived")

    reload_app(b)
    expect(channel_item(b, "#general")).to_be_visible(timeout=20_000)
    open_archived(b, chan, shot=lambda: c.shot(b, "browse-archived"))
    expect(tid(b, "archived-banner")).to_be_visible()
    expect(tid(b, "composer")).to_be_hidden()
    expect(main_msg(b, plan)).to_be_visible()
    find_result(b, word, plan).click()
    expect(tid(b, "conversation-title")).to_have_text(chan)
    expect(main_msg(b, plan)).to_be_visible()
    expect(tid(b, "archived-banner")).to_be_visible()
    if tid(b, "jump-latest").is_visible():
        tid(b, "jump-latest").click()

    # 4. Mobile, while archived.
    a.set_viewport_size(MOBILE)
    open_archived(a, chan, shot=lambda: c.mobile(a, "browse-archived"))
    expect(tid(a, "archived-unarchive")).to_be_visible()
    expect(main_msg(a, plan)).to_be_visible()
    c.mobile(a, "archived")
    tid(a, "archived-unarchive").click()
    expect(tid(a, "composer")).to_be_visible()
    expect(tid(b, "composer")).to_be_visible()
    expect(tid(b, "archived-banner")).to_be_hidden()
    expect(channel_item(b, chan)).to_be_visible()
    send(b, f"back again {n}")
    expect(main_msg(a, f"back again {n}")).to_be_visible()
    raw.out(f"PRIVMSG {chan} :carol is back {n}")
    expect(main_msg(a, f"carol is back {n}")).to_be_visible()
    wait_for(lambda: detail(bob_api, chan).get("archived") is False, "sidecar sees unarchive")
    log("archive: composer hidden, raw PRIVMSG 404, history searchable, unarchive restores")

    raw.quit()
    members(a)
    expect(member(a, "carol")).to_have_attribute("data-offline", "true", timeout=25_000)
    moderate(a, "bob")
    c.mobile(a, "moderate-menu")
    tid(a, "member-ban").click()
    c.mobile(a, "ban-dialog")
    tid(a, "moderate-cancel").click()
    tid(a, "members-back").click()
    main_msg(a, reply).get_by_test_id("message-text").click()
    tid(a, "sheet-moderate").click()
    expect(tid(a, "moderate-menu")).to_be_visible()
    a.keyboard.press("Escape")
    expect(tid(a, "moderate-menu")).to_be_hidden()
    settings(a)
    expect(tid(a, "settings-description")).to_have_value(desc)
    c.mobile(a, "settings")
    tid(a, "settings-close").click()
    a.set_viewport_size(DESKTOP)
    goto_channel(a, chan)
    log("mobile layouts checked")


if __name__ == "__main__":
    sys.exit(run("slice17", __doc__, flow))
