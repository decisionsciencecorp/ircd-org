#!/usr/bin/env bash
# End-to-end check against a real dsc-ircd binary.
#
#   IRCD_BIN=/path/to/ircd [SIDECAR_BIN=target/debug/toight-sidecar] tools/ircd_e2e.sh
#
# Writes a temporary ircd config with event_log enabled and three lab accounts
# (alice, bob, carol), starts ircd and the sidecar, drives two IRC clients with
# python3 (SASL PLAIN, message-tags, JOIN, channel message, DM, reply,
# reaction), restarts the sidecar, and checks the HTTP API. Everything lives in
# a temp dir that is removed on exit (set KEEP_TMP=1 to keep it).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
: "${IRCD_BIN:?set IRCD_BIN to a dsc-ircd binary}"
SIDECAR_BIN="${SIDECAR_BIN:-$here/target/debug/toight-sidecar}"
[[ -x "$IRCD_BIN" ]] || { echo "IRCD_BIN not executable: $IRCD_BIN" >&2; exit 2; }
[[ -x "$SIDECAR_BIN" ]] || {
    echo "sidecar binary not found: $SIDECAR_BIN (build it with: cargo build)" >&2
    exit 2
}
command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 2; }

umask 077
tmp="$(mktemp -d)"
ircd_pid=""
cleanup() {
    status=$?
    if [[ -n "$ircd_pid" ]] && kill -0 "$ircd_pid" 2>/dev/null; then
        kill "$ircd_pid" 2>/dev/null || true
        wait "$ircd_pid" 2>/dev/null || true
    fi
    if [[ $status -ne 0 ]]; then
        echo "---- ircd log (tail)" >&2
        tail -n 40 "$tmp/ircd.log" >&2 2>/dev/null || true
        echo "---- sidecar log (tail)" >&2
        tail -n 40 "$tmp/sidecar.log" >&2 2>/dev/null || true
    fi
    if [[ "${KEEP_TMP:-0}" == "1" ]]; then
        echo "kept $tmp" >&2
    else
        rm -rf "$tmp"
    fi
    exit $status
}
trap cleanup EXIT

free_port() {
    python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
}
irc_port="$(free_port)"
http_port="$(free_port)"

mkdir -p "$tmp/ircd-data" "$tmp/history"
cat >"$tmp/ircd.toml" <<EOF
[server]
name = "e2e.dsc.local"

[[listen]]
bind = "127.0.0.1:$irc_port"
tls = false

[history]
enabled = true
path = "$tmp/ircd-data/history.sqlite3"

[event_log]
enabled = true
path = "$tmp/ircd-data/events.ndjson"

[[accounts]]
name = "alice"
password = "alice-lab-pass"

[[accounts]]
name = "bob"
password = "bob-lab-pass"

[[accounts]]
name = "carol"
password = "carol-lab-pass"

[limits]
flood_lines_per_window = 500
flood_window_secs = 10
EOF
chmod 600 "$tmp/ircd.toml"

# The sidecar reads the same [[accounts]] from the ircd config.
cat >"$tmp/sidecar.toml" <<EOF
bind = "127.0.0.1:$http_port"
event_log = "$tmp/ircd-data/events.ndjson"
db = "$tmp/history/toight-sidecar.sqlite3"
accounts_file = "$tmp/ircd.toml"
poll_ms = 50
session_ttl_secs = 600
EOF

"$IRCD_BIN" --config "$tmp/ircd.toml" >"$tmp/ircd.log" 2>&1 &
ircd_pid=$!

python3 -I - "$irc_port" "$http_port" "$SIDECAR_BIN" "$tmp/sidecar.toml" "$tmp/sidecar.log" <<'PY'
import base64
import json
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

irc_port, http_port = int(sys.argv[1]), int(sys.argv[2])
sidecar_bin, sidecar_cfg, sidecar_log = sys.argv[3], sys.argv[4], sys.argv[5]
base = f"http://127.0.0.1:{http_port}"


def wait_port(port, what, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        try:
            socket.create_connection(("127.0.0.1", port), timeout=1).close()
            return
        except OSError:
            time.sleep(0.1)
    sys.exit(f"{what} did not open port {port}")


def tags_of(line):
    if not line.startswith("@"):
        return {}
    block = line[1:].split(" ", 1)[0]
    out = {}
    for part in block.split(";"):
        k, _, v = part.partition("=")
        out[k] = v
    return out


class Irc:
    def __init__(self, nick, password):
        self.nick = nick
        self.sock = socket.create_connection(("127.0.0.1", irc_port), timeout=10)
        self.buf = b""
        self.send("CAP LS 302")
        self.send(f"NICK {nick}")
        self.send(f"USER {nick} 0 * :{nick}")
        self.send("CAP REQ :sasl message-tags server-time")
        self.wait(lambda l: " ACK " in l, "CAP ACK")
        self.send("AUTHENTICATE PLAIN")
        self.wait(lambda l: l.startswith("AUTHENTICATE +"), "AUTHENTICATE +")
        token = base64.b64encode(f"\0{nick}\0{password}".encode()).decode()
        self.send(f"AUTHENTICATE {token}")
        self.wait(lambda l: " 903 " in l, "SASL success")
        self.send("CAP END")
        self.wait(lambda l: " 001 " in l, "welcome")

    def send(self, line):
        self.sock.sendall((line + "\r\n").encode())

    def wait(self, pred, what, timeout=10):
        end = time.time() + timeout
        while time.time() < end:
            while b"\r\n" in self.buf:
                raw, self.buf = self.buf.split(b"\r\n", 1)
                line = raw.decode("utf-8", "replace")
                if line.startswith("PING "):
                    self.send("PONG " + line[5:])
                    continue
                if pred(line):
                    return line
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                continue
            if not chunk:
                break
            self.buf += chunk
        sys.exit(f"{self.nick}: timed out waiting for {what}")

    def msgid_of(self, needle, what):
        line = self.wait(lambda l: needle in l, what)
        mid = tags_of(line).get("msgid")
        if not mid:
            sys.exit(f"{self.nick}: no msgid on {what}: {line!r}")
        return mid


def call(method, path, token=None, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(base + path, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            raw = resp.read()
            return resp.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw) if raw else None
        except ValueError:
            return e.code, None


def login(account, password):
    status, body = call("POST", "/v1/session", body={"account": account, "password": password})
    assert status == 200, (status, body)
    return body["token"]


def eventually(pred, what, timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        got = pred()
        if got:
            return got
        time.sleep(0.1)
    sys.exit(f"timed out: {what}")


def start_sidecar():
    log = open(sidecar_log, "ab")
    proc = subprocess.Popen([sidecar_bin, "--config", sidecar_cfg], stdout=log, stderr=log)
    wait_port(http_port, "sidecar")
    eventually(lambda: call("GET", "/health")[0] == 200, "sidecar health")
    return proc


def stop_sidecar(proc):
    proc.terminate()
    proc.wait(timeout=10)


wait_port(irc_port, "ircd")
sidecar = start_sidecar()
PASS = {"alice": "alice-lab-pass", "bob": "bob-lab-pass", "carol": "carol-lab-pass"}

alice = Irc("alice", PASS["alice"])
bob = Irc("bob", PASS["bob"])
alice.send("JOIN #lab")
alice.wait(lambda l: " 366 " in l, "alice JOIN")
bob.send("JOIN #lab")
bob.wait(lambda l: " 366 " in l, "bob JOIN")

alice.send("PRIVMSG #lab :build is green")
chan_id = bob.msgid_of("build is green", "channel message")
alice.send("PRIVMSG bob :secret plan")
dm_id = bob.msgid_of("secret plan", "DM")
bob.send(f"@+draft/reply={dm_id} PRIVMSG alice :replying in thread")
reply_id = alice.msgid_of("replying in thread", "reply")
alice.send(f"@+draft/react=\U0001F44D;+draft/reply={reply_id} TAGMSG bob")
bob.wait(lambda l: "TAGMSG bob" in l, "DM reaction")
bob.send(f"@+draft/react=\U0001F389;+draft/reply={chan_id} TAGMSG #lab")
alice.wait(lambda l: "TAGMSG #lab" in l, "channel reaction")
bob.send("@+typing=active TAGMSG alice")
alice.wait(lambda l: "+typing" in l, "typing")
print(f"irc: channel={chan_id} dm={dm_id} reply={reply_id}")


def check_history(tag):
    ta = login("alice", PASS["alice"])
    tb = login("bob", PASS["bob"])
    tc = login("carol", PASS["carol"])

    def dm_ready():
        s, b = call("GET", "/v1/dms/bob/messages", ta)
        if s != 200 or len(b["messages"]) < 2:
            return None
        if not b["messages"][1]["reactions"]:
            return None
        return b

    page = eventually(dm_ready, f"{tag}: DM history")
    msgs = page["messages"]
    assert [m["msgid"] for m in msgs] == [dm_id, reply_id], msgs
    assert msgs[0]["text"] == "secret plan" and msgs[0]["reply_count"] == 1, msgs
    assert msgs[1]["reply_to"] == dm_id, msgs
    assert msgs[1]["reactions"][0]["reaction"] == "\U0001F44D", msgs
    assert "+typing" not in json.dumps(page)

    s, dms = call("GET", "/v1/dms", tb)
    assert s == 200 and dms["conversations"][0]["peer"].lower() == "alice", dms

    s, thread = call("GET", f"/v1/threads/{dm_id}", tb)
    assert s == 200 and [r["msgid"] for r in thread["replies"]] == [reply_id], thread

    def tags_ready():
        s, b = call("GET", f"/v1/channels/%23lab/tags?msgids={chan_id}", ta)
        if s == 200 and b["messages"] and b["messages"][0]["reactions"]:
            return b
        return None

    tags = eventually(tags_ready, f"{tag}: channel tags")
    assert tags["messages"][0]["reactions"][0]["reaction"] == "\U0001F389", tags

    # carol sees nothing of alice/bob.
    s, b = call("GET", "/v1/dms/bob/messages", tc)
    assert s == 200 and b["messages"] == [], b
    s, b = call("GET", "/v1/dms/alice/messages", tc)
    assert s == 200 and b["messages"] == [], b
    assert call("GET", f"/v1/threads/{dm_id}", tc)[0] in (403, 404)
    assert call("GET", f"/v1/channels/%23lab/tags?msgids={chan_id}", tc)[0] == 403

    # No token: 401.
    for path in ["/v1/dms", "/v1/dms/bob/messages", f"/v1/threads/{dm_id}",
                 f"/v1/channels/%23lab/tags?msgids={chan_id}"]:
        assert call("GET", path)[0] == 401, path
        assert call("GET", path, "bogus")[0] == 401, path
    print(f"{tag}: ok")
    return ta, tb


check_history("before restart")
stop_sidecar(sidecar)
sidecar = start_sidecar()
_, tb = check_history("after restart")

# PART revokes bob's channel access.
bob.send("PART #lab")
bob.wait(lambda l: " PART " in l, "bob PART")
eventually(
    lambda: call("GET", f"/v1/channels/%23lab/tags?msgids={chan_id}", tb)[0] == 403,
    "PART revokes channel access",
)
print("part: ok")

alice.send("QUIT :bye")
bob.send("QUIT :bye")
stop_sidecar(sidecar)
print("ircd e2e: PASS")
PY
