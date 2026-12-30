//! End to end: real TCP HTTP against the service, fed by an event log file,
//! across a stop/restart.

use std::io::Write;
use std::net::SocketAddr;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::time::Duration;

use toight_sidecar::{start, Config};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const ACCOUNTS: &str = "\
[server]
name = \"ignored.example\"

[[accounts]]
name = \"alice\"
password = \"alice-pass\"

[[accounts]]
name = \"bob\"
password = \"bob-pass\"

[[accounts]]
name = \"carol\"
password = \"carol-pass\"
";

fn record(msgid: &str, command: &str, nick: &str, target: &str, text: &str, tags: Value) -> Value {
    let target_account = if target.starts_with('#') {
        Value::Null
    } else {
        Value::from(target)
    };
    json!({
        "v": 1,
        "ts": "2026-12-28T15:04:05.123Z",
        "msgid": msgid,
        "command": command,
        "prefix": format!("{nick}!{nick}@dsc.local"),
        "account": nick,
        "target": target,
        "target_account": target_account,
        "text": text,
        "tags": tags,
    })
}

fn append(log: &Path, records: &[Value]) {
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(log)
        .unwrap();
    for r in records {
        let mut line = r.to_string();
        line.push('\n');
        f.write_all(line.as_bytes()).unwrap();
    }
}

/// Minimal HTTP/1.1 client: one request per connection.
async fn http(
    addr: SocketAddr,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (u16, Value) {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let body = body.map(|b| b.to_string()).unwrap_or_default();
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    if !body.is_empty() {
        req.push_str("Content-Type: application/json\r\n");
    }
    if let Some(t) = token {
        req.push_str(&format!("Authorization: Bearer {t}\r\n"));
    }
    req.push_str("\r\n");
    req.push_str(&body);
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("response has a header block");
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let mut payload = raw[split + 4..].to_vec();
    let status: u16 = head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .expect("status code");
    if head
        .to_ascii_lowercase()
        .contains("transfer-encoding: chunked")
    {
        payload = dechunk(&payload);
    }
    let value = if payload.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&payload).unwrap_or(Value::Null)
    };
    (status, value)
}

fn dechunk(mut data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let Some(eol) = data.windows(2).position(|w| w == b"\r\n") else {
            return out;
        };
        let size_txt = String::from_utf8_lossy(&data[..eol]).to_string();
        let size = usize::from_str_radix(size_txt.split(';').next().unwrap().trim(), 16).unwrap();
        if size == 0 {
            return out;
        }
        let start = eol + 2;
        out.extend_from_slice(&data[start..start + size]);
        data = &data[start + size + 2..];
    }
}

async fn login(addr: SocketAddr, account: &str, password: &str) -> String {
    let (status, body) = http(
        addr,
        "POST",
        "/v1/session",
        None,
        Some(json!({"account": account, "password": password})),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["account"], account.to_ascii_lowercase());
    assert!(body["expires_in"].as_u64().unwrap() > 0);
    body["token"].as_str().unwrap().to_string()
}

/// Poll `path` as `token` until `pred` holds on the body.
async fn eventually(
    addr: SocketAddr,
    path: &str,
    token: &str,
    pred: impl Fn(u16, &Value) -> bool,
) -> Value {
    for _ in 0..250 {
        let (status, body) = http(addr, "GET", path, Some(token), None).await;
        if pred(status, &body) {
            return body;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("condition on {path} never held");
}

fn ids(messages: &Value) -> Vec<String> {
    messages
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["msgid"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn history_survives_restart_and_stays_private() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\nsession_ttl_secs = 600\n",
        log.display(),
        dir.path().join("history").join("h.sqlite3").display(),
        accounts.display(),
    ))
    .unwrap();

    // The service starts before the log exists.
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let (status, body) = http(addr, "GET", "/health", None, None).await;
    assert_eq!((status, body), (200, json!({"ok": true})));

    append(
        &log,
        &[
            record("dse-1-1", "JOIN", "alice", "#lab", "", json!({})),
            record("dse-1-2", "JOIN", "bob", "#lab", "", json!({})),
            record(
                "dsc1",
                "PRIVMSG",
                "alice",
                "#lab",
                "build is green",
                json!({}),
            ),
            record(
                "dse-1-3",
                "PRIVMSG",
                "alice",
                "bob",
                "secret plan",
                json!({}),
            ),
            record(
                "dse-1-4",
                "PRIVMSG",
                "bob",
                "alice",
                "replying in thread",
                json!({"+draft/reply": "dse-1-3"}),
            ),
            record(
                "dse-1-5",
                "TAGMSG",
                "alice",
                "bob",
                "",
                json!({"+draft/react": "👍", "+draft/reply": "dse-1-4"}),
            ),
            record(
                "dse-1-6",
                "TAGMSG",
                "bob",
                "#lab",
                "",
                json!({"+draft/react": "🎉", "+draft/reply": "dsc1"}),
            ),
            record(
                "dse-1-7",
                "TAGMSG",
                "bob",
                "alice",
                "",
                json!({"+typing": "active"}),
            ),
        ],
    );

    let alice = login(addr, "alice", "alice-pass").await;
    let bob = login(addr, "BOB", "bob-pass").await;
    let carol = login(addr, "carol", "carol-pass").await;
    let (status, _) = http(
        addr,
        "POST",
        "/v1/session",
        None,
        Some(json!({"account": "alice", "password": "wrong"})),
    )
    .await;
    assert_eq!(status, 401);

    eventually(addr, "/v1/dms/bob/messages", &alice, |s, b| {
        s == 200 && b["messages"].as_array().map(Vec::len) == Some(2)
    })
    .await;
    let tags_path = "/v1/channels/%23lab/tags?msgids=dsc1";
    eventually(addr, tags_path, &bob, |s, b| {
        s == 200 && b["messages"][0]["reactions"][0]["reaction"] == "🎉"
    })
    .await;

    // Stop. While stopped, ircd keeps writing; carol joins, bob leaves.
    running.stop().await.unwrap();
    append(
        &log,
        &[
            record(
                "dse-2-1",
                "PRIVMSG",
                "bob",
                "alice",
                "while you were out",
                json!({}),
            ),
            record("dse-2-2", "JOIN", "carol", "#lab", "", json!({})),
            record("dse-2-3", "PART", "bob", "#lab", "", json!({})),
        ],
    );
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();

    // Sessions are memory-only: old tokens are gone after a restart.
    let (status, _) = http(addr, "GET", "/v1/dms", Some(&alice), None).await;
    assert_eq!(status, 401);
    let alice = login(addr, "alice", "alice-pass").await;
    let bob = login(addr, "bob", "bob-pass").await;
    let carol_new = login(addr, "carol", "carol-pass").await;
    assert_ne!(carol, carol_new);
    let carol = carol_new;

    // DM history, including what arrived while the sidecar was down.
    let page = eventually(addr, "/v1/dms/bob/messages", &alice, |s, b| {
        s == 200 && b["messages"].as_array().map(Vec::len) == Some(3)
    })
    .await;
    assert_eq!(
        ids(&page["messages"]),
        ["dse-1-3", "dse-1-4", "dse-2-1"],
        "file order, no duplicates after restart"
    );
    assert_eq!(page["messages"][0]["text"], "secret plan");
    assert_eq!(page["messages"][0]["reply_count"], 1);
    assert_eq!(page["messages"][1]["reply_to"], "dse-1-3");
    assert_eq!(page["messages"][1]["reactions"][0]["reaction"], "👍");
    assert_eq!(page["messages"][1]["reactions"][0]["accounts"][0], "alice");

    let (status, list) = http(addr, "GET", "/v1/dms", Some(&bob), None).await;
    assert_eq!(status, 200);
    assert_eq!(list["conversations"][0]["peer"], "alice");
    assert_eq!(list["conversations"][0]["latest"]["msgid"], "dse-2-1");

    // Thread survives.
    let (status, thread) = http(addr, "GET", "/v1/threads/dse-1-3", Some(&bob), None).await;
    assert_eq!(status, 200);
    assert_eq!(thread["parent"]["msgid"], "dse-1-3");
    assert_eq!(ids(&thread["replies"]), ["dse-1-4"]);

    // Typing was never stored.
    let all = serde_json::to_string(&page).unwrap();
    assert!(!all.contains("dse-1-7") && !all.contains("+typing"));

    // carol cannot read the alice/bob DM or its thread.
    let (status, body) = http(addr, "GET", "/v1/dms/bob/messages", Some(&carol), None).await;
    assert_eq!(status, 200);
    assert!(body["messages"].as_array().unwrap().is_empty());
    let (_, body) = http(addr, "GET", "/v1/dms", Some(&carol), None).await;
    assert!(body["conversations"].as_array().unwrap().is_empty());
    let (status, body) = http(addr, "GET", "/v1/threads/dse-1-3", Some(&carol), None).await;
    assert_eq!(status, 404);
    assert!(!body.to_string().contains("secret"));
    let (status, _) = http(
        addr,
        "GET",
        "/v1/dms/alice/messages?before=dse-1-4",
        Some(&carol),
        None,
    )
    .await;
    assert_eq!(status, 404);

    // Channel tags: carol joined while the sidecar was down; bob parted.
    let (status, tags) = http(addr, "GET", tags_path, Some(&carol), None).await;
    assert_eq!(status, 200);
    assert_eq!(tags["messages"][0]["reactions"][0]["accounts"][0], "bob");
    let (status, _) = http(addr, "GET", tags_path, Some(&bob), None).await;
    assert_eq!(status, 403, "PART revokes bob's channel access");
    let (status, _) = http(addr, "GET", "/v1/threads/dsc1", Some(&bob), None).await;
    assert_eq!(status, 404);
    let (status, _) = http(addr, "GET", tags_path, Some(&alice), None).await;
    assert_eq!(status, 200, "alice's membership survives restart");

    // carol parts too, live.
    append(
        &log,
        &[record("dse-3-1", "PART", "carol", "#lab", "", json!({}))],
    );
    eventually(addr, tags_path, &carol, |s, _| s == 403).await;

    // No token, bad token, revoked token: 401 everywhere.
    for path in [
        "/v1/dms",
        "/v1/dms/bob/messages",
        tags_path,
        "/v1/threads/dse-1-3",
    ] {
        assert_eq!(http(addr, "GET", path, None, None).await.0, 401, "{path}");
        assert_eq!(
            http(addr, "GET", path, Some("not-a-token"), None).await.0,
            401,
            "{path}"
        );
    }
    assert_eq!(
        http(addr, "DELETE", "/v1/session", Some(&alice), None)
            .await
            .0,
        204
    );
    assert_eq!(
        http(addr, "GET", "/v1/dms", Some(&alice), None).await.0,
        401
    );
    assert_eq!(http(addr, "DELETE", "/v1/session", None, None).await.0, 401);

    running.stop().await.unwrap();

    // The sidecar database is private.
    use std::os::unix::fs::PermissionsExt;
    let db = dir.path().join("history").join("h.sqlite3");
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&db), 0o600);
    assert_eq!(mode(db.parent().unwrap()), 0o700);
}

/// Test-only secret bytes (41). Never a real key.
const TEST_SECRET: &[u8] = b"test-only-session-secret-0123456789abcdef";

/// Independent reference for the daemon's ticket rule:
/// hex(HMAC-SHA256(secret, account 0x00 exp)), checked against a vector
/// computed with Python's `hmac` module.
fn ticket_sig(account: &str, exp: &str) -> String {
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, TEST_SECRET);
    let mut msg = account.as_bytes().to_vec();
    msg.push(0);
    msg.extend_from_slice(exp.as_bytes());
    ring::hmac::sign(&key, &msg)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn check_ticket(ticket: &str, account: &str) {
    let parts: Vec<&str> = ticket.split('.').collect();
    assert_eq!(parts.len(), 4, "{ticket}");
    assert_eq!(parts[0], "dsc-t1");
    assert_eq!(parts[1], account);
    assert!(!parts[2].starts_with('0') && parts[2].parse::<u64>().is_ok());
    assert_eq!(parts[3], ticket_sig(account, parts[2]));
}

#[test]
fn reference_signature_matches_python() {
    assert_eq!(
        ticket_sig("alice", "1800000000"),
        "c74df920122d88d4af0f4927b9553ca531c6e7ef8f9e503b625a04d0702d3ba1"
    );
}

fn session_config(dir: &Path, extra: &str) -> Config {
    let log = dir.join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\nsession_ttl_secs = 600\n{extra}",
        log.display(),
        dir.join("history").join("h.sqlite3").display(),
        accounts.display(),
    ))
    .unwrap()
}

fn write_secret(dir: &Path) -> std::path::PathBuf {
    let key = dir.join("session.key");
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&key)
        .unwrap();
    f.write_all(TEST_SECRET).unwrap();
    key
}

#[tokio::test(flavor = "multi_thread")]
async fn tickets_revoke_and_persistent_sessions_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let key = write_secret(dir.path());
    let cfg = session_config(
        dir.path(),
        &format!(
            "persist_sessions = true\nsession_secret_file = \"{}\"\nirc_ticket_ttl_secs = 120\n",
            key.display()
        ),
    );
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();

    // Password login returns the bearer token and a short-lived ticket.
    let (status, body) = http(
        addr,
        "POST",
        "/v1/session",
        None,
        Some(json!({"account": "alice", "password": "alice-pass", "remember": true})),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let alice = body["token"].as_str().unwrap().to_string();
    check_ticket(body["irc_ticket"].as_str().unwrap(), "alice");
    assert!(body["irc_ticket_expires_in"].as_u64().unwrap() <= 120);
    assert!(body["expires_in"].as_u64().unwrap() > 600, "Stay signed in lasts longer");
    let bob = login(addr, "bob", "bob-pass").await;

    let (status, t) = http(addr, "POST", "/v1/session/irc-ticket", Some(&alice), None).await;
    assert_eq!(status, 200, "{t}");
    assert_eq!(t["account"], "alice");
    check_ticket(t["ticket"].as_str().unwrap(), "alice");

    // bob signs out: revoked at once, before any restart.
    assert_eq!(http(addr, "DELETE", "/v1/session", Some(&bob), None).await.0, 204);
    assert_eq!(http(addr, "GET", "/v1/dms", Some(&bob), None).await.0, 401);
    assert_eq!(
        http(addr, "POST", "/v1/session/irc-ticket", Some(&bob), None).await.0,
        401
    );
    running.stop().await.unwrap();

    // The database holds token hashes only.
    let db = dir.path().join("history").join("h.sqlite3");
    {
        let conn = rusqlite::Connection::open(&db).unwrap();
        let hashes: Vec<String> = conn
            .prepare("SELECT token_hash FROM sessions")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(hashes.len(), 1, "bob's revoked session is gone");
        assert_ne!(hashes[0], alice);
        assert_eq!(hashes[0], toight_sidecar::auth::token_hash(&alice));
    }
    let raw = std::fs::read(&db).unwrap();
    let needle = alice.as_bytes();
    assert!(
        !raw.windows(needle.len()).any(|w| w == needle),
        "raw token never written to the database file"
    );

    // Restart: alice's session survives and still mints tickets; bob's stays revoked.
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    assert_eq!(http(addr, "GET", "/v1/dms", Some(&alice), None).await.0, 200);
    let (status, t) = http(addr, "POST", "/v1/session/irc-ticket", Some(&alice), None).await;
    assert_eq!(status, 200);
    check_ticket(t["ticket"].as_str().unwrap(), "alice");
    assert_eq!(http(addr, "GET", "/v1/dms", Some(&bob), None).await.0, 401);

    // Sign out after the restart revokes the persisted session too.
    assert_eq!(http(addr, "DELETE", "/v1/session", Some(&alice), None).await.0, 204);
    assert_eq!(
        http(addr, "POST", "/v1/session/irc-ticket", Some(&alice), None).await.0,
        401
    );
    running.stop().await.unwrap();
    let running = start(&cfg).await.unwrap();
    assert_eq!(
        http(running.addr(), "GET", "/v1/dms", Some(&alice), None).await.0,
        401,
        "a revoked session does not come back after a restart"
    );
    running.stop().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_secret_login_is_password_only_and_memory_only() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = session_config(dir.path(), "");
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let (status, body) = http(
        addr,
        "POST",
        "/v1/session",
        None,
        Some(json!({"account": "carol", "password": "carol-pass"})),
    )
    .await;
    assert_eq!(status, 200);
    assert!(body.get("irc_ticket").is_none(), "{body}");
    let carol = body["token"].as_str().unwrap().to_string();
    assert_eq!(http(addr, "GET", "/v1/dms", Some(&carol), None).await.0, 200);
    let (status, body) = http(addr, "POST", "/v1/session/irc-ticket", Some(&carol), None).await;
    assert_eq!(status, 404);
    assert_eq!(body["error"], "session tickets are not configured");
    running.stop().await.unwrap();

    // persist_sessions is off: nothing stored, and a restart signs out.
    let conn = rusqlite::Connection::open(dir.path().join("history").join("h.sqlite3")).unwrap();
    let n: i64 = conn
        .query_row("SELECT count(*) FROM sessions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 0);
    drop(conn);
    let running = start(&cfg).await.unwrap();
    assert_eq!(
        http(running.addr(), "GET", "/v1/dms", Some(&carol), None).await.0,
        401
    );
    running.stop().await.unwrap();
}
