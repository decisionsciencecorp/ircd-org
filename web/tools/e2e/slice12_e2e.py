#!/usr/bin/env python3
"""Slice 12 e2e: typing, formatting, custom emoji, slash commands.

Local mode starts the same org-mode stack as features_e2e.py:

    IRCD_BIN=/path/to/ircd TOIGHT_SIDECAR_BIN=/path/to/toight-sidecar \\
        python3 tools/e2e/slice12_e2e.py --shots e2e-shots

Checks:
  1. Alice types in a channel and in a thread; Bob sees the typing line,
     then it clears after send.
  2. Alice sends bold, italic, strike, inline code, a fence, a quote, a
     list, and `<img src=x onerror=alert(1)>`. Styled nodes exist. The XSS
     string is literal text.
  3. Alice uploads a custom emoji, uses `:name:` in a message and as a
     reaction; Bob sees both after a reload (the client loads the list
     once at sign-in).
  4. Alice runs `/topic` and `/away` via the slash palette. `/bogus`
     errors and does not post. `/status lunch` sets a custom status.
  5. Desktop ~1280 + mobile ~390 screenshots.

Prints "[e2e] PASS" and exits 0 on success. Needs Playwright Chromium.
"""

from __future__ import annotations

import argparse
import os
import secrets
import signal
import struct
import sys
import time
import traceback
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from playwright.sync_api import expect, sync_playwright  # noqa: E402

from features_e2e import (  # noqa: E402
    DESKTOP,
    MOBILE,
    FeatureStack,
    FeatureWatch,
    main_list,
    main_msg,
    thread_msg,
    tool,
)
from shell_e2e import (  # noqa: E402
    assert_no_horizontal_overflow,
    create_channel,
    join_via_browse,
    log,
    send,
    shot,
    sign_in_ok,
    tid,
)

XSS = '<img src=x onerror=alert(1)>'


class Ctx:
    remote = False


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


def tiny_png(path):
    """Write a 16x16 solid PNG (stdlib only)."""

    def chunk(tag, data):
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    w = h = 16
    raw = b"".join(b"\x00" + (b"\x2e\x8b\xd6" * w) for _ in range(h))
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def type_line(page, testid, text):
    box = tid(page, testid)
    box.click()
    box.fill(text)
    box.dispatch_event("input")


def wait_until_typing(sender, watcher, input_testid, status_testid, timeout=15):
    """Keep the sender's composer non-idle until the watcher paints the typing line.

    +typing is queued behind other IRC traffic, and the client pauses after 3s
    idle, so a single keystroke can be applied and cleared before Playwright
    samples the status line.
    """
    box = tid(sender, input_testid)
    box.click()
    end = time.time() + timeout
    n = 0
    last = None
    while time.time() < end:
        n += 1
        box.fill(f"still typing {n}")
        box.dispatch_event("input")
        try:
            expect(tid(watcher, status_testid)).to_contain_text("alice is typing", timeout=1500)
            return
        except Exception as exc:  # noqa: BLE001
            last = exc
    raise AssertionError(f"watcher never saw alice typing on {status_testid}: {last}")


def send_multiline(page, text):
    box = tid(page, "composer-input")
    box.click()
    box.fill(text)
    tid(page, "composer-send").click()
    expect(box).to_have_value("")


def pick_slash(page, name, args=""):
    box = tid(page, "composer-input")
    box.click()
    box.fill("/")
    expect(page.locator('[data-testid="slash-option"]').first).to_be_visible()
    page.locator(f'[data-testid="slash-option"][data-command="{name}"]').click()
    if args:
        box.press_sequentially(args, delay=10)
    box.press("Enter")


def run_flow(pw, args, stack):
    c = Ctx()
    c.base = stack.url
    c.shots = args.shots
    if c.shots:
        os.makedirs(c.shots, exist_ok=True)
    nonce = secrets.token_hex(3)
    watch = FeatureWatch()
    browser = pw.chromium.launch(headless=not args.headed)
    pages = {}
    dialogs = []
    try:
        for key, account in (("A", "alice"), ("B", "bob")):
            ctx = browser.new_context(ignore_https_errors=True, viewport=DESKTOP)
            page = ctx.new_page()
            watch.attach(page, key)
            page.on("dialog", lambda d: (dialogs.append(d.message), d.dismiss()))
            sign_in_ok(page, c.base, account, stack.accounts[account], None)
            pages[key] = page
        a, b = pages["A"], pages["B"]
        expect(tid(a, "api-notice")).to_be_hidden()

        chan = create_channel(a, f"s12{nonce}", private=False)
        join_via_browse(b, chan)
        log(f"both in {chan}")

        # 1. Typing in the channel, then in a thread.
        wait_until_typing(a, b, "composer-input", "typing-status")
        send(a, f"typed hello {nonce}")
        expect(main_msg(b, f"typed hello {nonce}")).to_be_visible()
        expect(tid(b, "typing-status")).to_have_text("", timeout=10_000)
        log("channel typing shown then cleared")

        root = f"thread root {nonce}"
        send(a, root)
        expect(main_msg(b, root)).to_be_visible()
        tool(main_msg(a, root), "msg-reply")
        tool(main_msg(b, root), "msg-reply")
        expect(tid(a, "thread-panel")).to_be_visible()
        expect(tid(b, "thread-panel")).to_be_visible()
        wait_until_typing(a, b, "thread-input", "thread-typing")
        tid(a, "thread-input").fill(f"thread reply {nonce}")
        tid(a, "thread-input").press("Enter")
        expect(thread_msg(b, f"thread reply {nonce}")).to_be_visible()
        expect(tid(b, "thread-typing")).to_have_text("", timeout=10_000)
        tid(a, "thread-close").click()
        tid(b, "thread-close").click()
        log("thread typing shown then cleared")

        # 2. Formatting + XSS literal.
        fmt = (
            f"*bold{nonce}* _italic{nonce}_ ~strike{nonce}~ `code{nonce}`\n"
            f"```\nfence{nonce}\n```\n"
            f"> quote{nonce}\n"
            f"- item{nonce}\n"
            f"{XSS}"
        )
        send_multiline(a, fmt)
        msg_b = main_msg(b, f"bold{nonce}")
        expect(msg_b).to_be_visible(timeout=15_000)
        expect(msg_b.get_by_test_id("message-bold")).to_have_text(f"bold{nonce}")
        expect(msg_b.get_by_test_id("message-italic")).to_have_text(f"italic{nonce}")
        expect(msg_b.get_by_test_id("message-strike")).to_have_text(f"strike{nonce}")
        expect(msg_b.get_by_test_id("message-code")).to_have_text(f"code{nonce}")
        expect(msg_b.get_by_test_id("message-pre")).to_contain_text(f"fence{nonce}")
        expect(msg_b.get_by_test_id("message-quote")).to_contain_text(f"quote{nonce}")
        expect(msg_b.get_by_test_id("message-list")).to_contain_text(f"item{nonce}")
        expect(msg_b.get_by_test_id("message-text")).to_contain_text(XSS)
        if msg_b.locator("img[src='x']").count():
            raise AssertionError("XSS payload rendered as an <img>")
        if dialogs:
            raise AssertionError(f"XSS dialog fired: {dialogs}")
        shot(a, c.shots, "slice12-format-1280x800.png")
        shot(b, c.shots, "slice12-format-bob-1280x800.png")
        log("formatting rendered; XSS stayed literal")

        # 3. Custom emoji upload, shortcode message, reaction.
        emoji = f"e12{nonce}"
        png_path = os.path.join(stack.tmp, f"{emoji}.png")
        tiny_png(png_path)
        tid(a, "composer-emoji").click()
        expect(tid(a, "emoji-picker")).to_be_visible()
        a.locator('[data-testid="emoji-tab"][data-tab="custom"]').click()
        tid(a, "emoji-upload-name").fill(emoji)
        tid(a, "emoji-upload-file").set_input_files(png_path)
        tid(a, "emoji-upload-submit").click()
        expect(tid(a, "emoji-upload-status")).to_contain_text(f"Added :{emoji}:", timeout=15_000)
        a.keyboard.press("Escape")
        expect(tid(a, "emoji-picker")).to_be_hidden()

        # Bob loaded the emoji list at sign-in; reload so he sees the new one.
        sign_in_ok(b, c.base, "bob", stack.accounts["bob"], None)
        if tid(b, "conversation-title").inner_text() != chan:
            join_via_browse(b, chan)

        emoji_msg = f"look :{emoji}: {nonce}"
        send(a, emoji_msg)

        def emoji_row(page):
            return main_list(page).locator('[data-testid="message"]').filter(
                has=page.locator(f'img.custom-emoji[alt=":{emoji}:"]')
            )

        expect(emoji_row(a)).to_be_visible(timeout=15_000)
        expect(emoji_row(b)).to_be_visible(timeout=20_000)

        tool(emoji_row(a), "msg-react")
        expect(tid(a, "reaction-picker")).to_be_visible()
        a.locator('[data-testid="emoji-tab"][data-tab="custom"]').click()
        a.locator(f'[data-testid="emoji-option"][data-emoji=":{emoji}:"]').click()
        chip = emoji_row(b).locator(f'[data-testid="reaction-chip"][data-emoji=":{emoji}:"]')
        expect(chip).to_be_visible(timeout=15_000)
        shot(a, c.shots, "slice12-emoji-1280x800.png")
        shot(b, c.shots, "slice12-emoji-bob-1280x800.png")
        log("custom emoji message and reaction visible to Bob")

        # 4. Slash palette: /topic, /away, /bogus, stubs.
        topic = f"slice12 topic {nonce}"
        pick_slash(a, "topic", topic)
        expect(tid(a, "composer-input")).to_have_value("")
        expect(tid(a, "conversation-topic")).to_contain_text(topic, timeout=10_000)
        expect(tid(b, "conversation-topic")).to_contain_text(topic, timeout=10_000)

        away_msg = f"out {nonce}"
        pick_slash(a, "away", away_msg)
        expect(tid(a, "self-presence")).to_have_attribute("data-away", "true", timeout=10_000)
        expect(tid(a, "self-status")).to_contain_text(away_msg)

        box = tid(a, "composer-input")
        box.fill("/bogus hello everyone")
        box.press("Enter")
        expect(tid(a, "composer-error")).to_be_visible()
        expect(tid(a, "composer-error")).to_contain_text("Unknown command /bogus")
        expect(box).to_have_value("/bogus hello everyone")
        if main_msg(a, "hello everyone").count() or main_msg(b, "/bogus").count():
            raise AssertionError("/bogus leaked into the channel as a message")
        box.fill("")

        # /status (slice 18) sets a custom status through the sidecar.
        box.fill("/status lunch")
        box.press("Enter")
        expect(box).to_have_value("")
        expect(tid(a, "composer-error")).to_be_hidden()
        expect(a.locator('[data-testid="status-badge"][data-where="self"]')).to_have_attribute(
            "data-text", "lunch", timeout=10_000
        )
        if main_msg(a, "/status lunch").count() or main_msg(b, "/status").count():
            raise AssertionError("/status leaked into the channel as a message")
        log("slash palette: topic, away, /bogus, /status")

        # Palette shot, then mobile.
        tid(a, "composer-input").fill("/")
        expect(a.locator('[data-testid="slash-option"]').first).to_be_visible()
        shot(a, c.shots, "slice12-slash-1280x800.png")
        tid(a, "composer-input").fill("")
        a.keyboard.press("Escape")

        a.set_viewport_size(MOBILE)
        if not tid(a, "conv-back").is_visible():
            if tid(a, "bnav-home").is_visible():
                tid(a, "bnav-home").click()
            a.locator(f'[data-testid="channel-item"][data-channel="{chan}"]').click()
        wait_sheet_settled(a)
        assert_no_horizontal_overflow(a, "slice12 390")
        shot(a, c.shots, "slice12-format-390x844.png")
        tid(a, "composer-input").fill("/")
        expect(a.locator('[data-testid="slash-option"]').first).to_be_visible()
        shot(a, c.shots, "slice12-slash-390x844.png")
        tid(a, "composer-input").fill("")
        a.set_viewport_size(DESKTOP)

        if dialogs:
            raise AssertionError(f"unexpected dialogs: {dialogs}")
        watch.check()
        log("PASS")
    except Exception:
        if c.shots:
            for key, page in pages.items():
                try:
                    page.screenshot(path=os.path.join(c.shots, f"FAIL-slice12-{key}.png"))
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
