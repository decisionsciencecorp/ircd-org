//! End to end for slices 5-9 over real TCP HTTP: unread markers, activity,
//! search, files, edits and deletes, pins, saves, and persistence across a
//! restart. Plus group-DM metadata, Web Push against a fake push service
//! on loopback, scheduled send against a fake IRC server on loopback, and
//! broadcast mentions (`@channel`, `@here`) with user groups, mutes and
//! do-not-disturb preferences, and the threads index, unread feed, and
//! read-all markers, custom sidebar sections, forwarded-message
//! quotes resolved per caller, channel descriptions with archived
//! (read-only) channels, and user profiles with avatars and custom status,
//! and incoming webhooks posted by a bot account through the same fake IRC
//! server as scheduled send.

use std::io::Write;
use std::net::SocketAddr;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ring::agreement::{EphemeralPrivateKey, ECDH_P256};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{json, Value};
use toight_sidecar::push::{b64url, b64url_decode, decrypt, now_ms};
use toight_sidecar::{clock, start, Config};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

const ACCOUNTS: &str = "\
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

/// Upload cap for this test, small so the 413 case is cheap.
const CAP: usize = 4096;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR fake image body";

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

/// Percent-encode a query value.
fn enc(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

struct Resp {
    status: u16,
    head: String,
    body: Vec<u8>,
}

impl Resp {
    fn json(&self) -> Value {
        if self.body.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&self.body).unwrap_or(Value::Null)
        }
    }

    fn header(&self, name: &str) -> Option<String> {
        self.head.split("\r\n").skip(1).find_map(|line| {
            let (k, v) = line.split_once(':')?;
            k.trim()
                .eq_ignore_ascii_case(name)
                .then(|| v.trim().to_string())
        })
    }
}

/// Minimal HTTP/1.1 client: one request per connection, any body.
async fn request(
    addr: SocketAddr,
    method: &str,
    path: &str,
    token: Option<&str>,
    content_type: Option<&str>,
    body: &[u8],
) -> Resp {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    if let Some(ct) = content_type {
        head.push_str(&format!("Content-Type: {ct}\r\n"));
    }
    if let Some(t) = token {
        head.push_str(&format!("Authorization: Bearer {t}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await.unwrap();
    // The server may answer (413) and close before reading everything.
    let _ = stream.write_all(body).await;
    let mut raw = Vec::new();
    if let Err(e) = stream.read_to_end(&mut raw).await {
        assert!(!raw.is_empty(), "no response: {e}");
    }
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
    Resp {
        status,
        head,
        body: payload,
    }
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

async fn get(addr: SocketAddr, path: &str, token: &str) -> (u16, Value) {
    let r = request(addr, "GET", path, Some(token), None, b"").await;
    (r.status, r.json())
}

async fn send(
    addr: SocketAddr,
    method: &str,
    path: &str,
    token: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let bytes = body.map(|b| b.to_string()).unwrap_or_default();
    let ct = (!bytes.is_empty()).then_some("application/json");
    let r = request(addr, method, path, Some(token), ct, bytes.as_bytes()).await;
    (r.status, r.json())
}

async fn login(addr: SocketAddr, account: &str) -> String {
    let body = json!({"account": account, "password": format!("{account}-pass")}).to_string();
    let r = request(
        addr,
        "POST",
        "/v1/session",
        None,
        Some("application/json"),
        body.as_bytes(),
    )
    .await;
    assert_eq!(r.status, 200);
    r.json()["token"].as_str().unwrap().to_string()
}

/// Poll `path` as `token` until `pred` holds on the body.
async fn eventually(
    addr: SocketAddr,
    path: &str,
    token: &str,
    pred: impl Fn(&Value) -> bool,
) -> Value {
    for _ in 0..250 {
        let (status, body) = get(addr, path, token).await;
        if status == 200 && pred(&body) {
            return body;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("condition on {path} never held");
}

fn conv<'a>(unread: &'a Value, name: &str) -> &'a Value {
    unread["conversations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["conv"] == name)
        .unwrap_or_else(|| panic!("{name} not in {unread}"))
}

fn hit_ids(search: &Value) -> Vec<String> {
    search["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["message"]["msgid"].as_str().unwrap().to_string())
        .collect()
}

async fn search(addr: SocketAddr, token: &str, q: &str) -> (u16, Value) {
    get(addr, &format!("/v1/search?q={}", enc(q)), token).await
}

#[tokio::test(flavor = "multi_thread")]
async fn toight_features_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\nmax_upload_bytes = {CAP}\n",
        log.display(),
        db.display(),
        accounts.display(),
    ))
    .unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();

    append(
        &log,
        &[
            record("j1", "JOIN", "alice", "#lab", "", json!({})),
            record("j2", "JOIN", "bob", "#lab", "", json!({})),
            record(
                "c1",
                "PRIVMSG",
                "alice",
                "#lab",
                "deploy the build today",
                json!({}),
            ),
            record(
                "c2",
                "PRIVMSG",
                "bob",
                "#lab",
                "@alice can you review?",
                json!({}),
            ),
            record(
                "c3",
                "PRIVMSG",
                "bob",
                "#lab",
                "on it",
                json!({"+draft/reply": "c1"}),
            ),
            record(
                "r1",
                "TAGMSG",
                "bob",
                "#lab",
                "",
                json!({"+draft/react": "🎉", "+draft/reply": "c1"}),
            ),
            record(
                "d1",
                "PRIVMSG",
                "bob",
                "alice",
                "secret launch codes",
                json!({}),
            ),
        ],
    );
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    let carol = login(addr, "carol").await;

    // ---- Activity: mention, reply, reaction.
    let feed = eventually(addr, "/v1/activity", &alice, |b| {
        b["items"].as_array().map(Vec::len) == Some(3)
    })
    .await;
    let kinds: Vec<(String, String, String)> = feed["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| {
            (
                i["kind"].as_str().unwrap().to_string(),
                i["actor"].as_str().unwrap().to_string(),
                i["msgid"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    assert_eq!(
        kinds,
        [
            ("reaction".into(), "bob".into(), "c1".into()),
            ("reply".into(), "bob".into(), "c3".into()),
            ("mention".into(), "bob".into(), "c2".into()),
        ]
    );
    assert_eq!(feed["items"][0]["reaction"], "🎉");
    assert_eq!(feed["items"][2]["conv"], "#lab");
    assert_eq!(feed["unread"], 3);
    let (s, _) = send(addr, "POST", "/v1/activity/read", &alice, None).await;
    assert_eq!(s, 204);
    let (_, feed) = get(addr, "/v1/activity", &alice).await;
    assert_eq!(feed["unread"], 0);
    let (_, feed) = get(addr, "/v1/activity", &carol).await;
    assert!(feed["items"].as_array().unwrap().is_empty());

    // ---- Directory.
    let (_, people) = get(addr, "/v1/people", &carol).await;
    assert_eq!(
        people,
        json!({"people": ["alice", "bob", "carol"], "dnd_active": false, "paused": []})
    );
    let (_, chans) = get(addr, "/v1/channels", &bob).await;
    assert_eq!(chans, json!({"channels": ["#lab"]}));

    // ---- Search.
    eventually(addr, "/v1/search?q=secret", &alice, |b| {
        hit_ids(b) == ["d1"]
    })
    .await;
    let (s, b) = search(addr, &alice, "build").await;
    assert_eq!(s, 200);
    assert_eq!(hit_ids(&b), ["c1"]);
    assert_eq!(b["results"][0]["conv"], "#lab");
    let (_, b) = search(addr, &alice, "secret").await;
    assert_eq!(b["results"][0]["conv"], "@bob");
    let (_, b) = search(addr, &alice, "from:@bob in:#lab").await;
    assert_eq!(hit_ids(&b), ["c3", "c2"]);
    let (_, b) = search(addr, &alice, "\"launch codes\" in:@bob on:2026-12-28").await;
    assert_eq!(hit_ids(&b), ["d1"]);
    let (_, b) = search(addr, &alice, "build before:2026-12-28").await;
    assert!(hit_ids(&b).is_empty());
    let (_, b) = search(addr, &alice, "build after:2026-12-27").await;
    assert_eq!(hit_ids(&b), ["c1"]);
    let (_, b) = search(addr, &alice, "NEAR( \"unbalanced OR *").await;
    assert!(
        b["results"].is_array(),
        "FTS syntax in the query cannot error"
    );
    for q in ["secret", "launch", "build", "in:@alice"] {
        let (s, b) = search(addr, &carol, q).await;
        assert_eq!(s, 200);
        assert!(hit_ids(&b).is_empty(), "carol sees nothing for {q}: {b}");
    }
    assert_eq!(search(addr, &alice, "on:2026-02-30").await.0, 400);
    assert_eq!(get(addr, "/v1/search?q=", &alice).await.0, 400);
    assert_eq!(search(addr, &carol, "x in:#lab").await.0, 404);

    // ---- Jump to a search hit.
    let (s, ctx) = get(addr, "/v1/messages/c2/context?limit=1", &alice).await;
    assert_eq!(s, 200);
    assert_eq!(ctx["conv"], "#lab");
    let around: Vec<&str> = ctx["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["msgid"].as_str().unwrap())
        .collect();
    assert_eq!(around, ["c1", "c2", "c3"]);
    assert_eq!(get(addr, "/v1/messages/d1/context", &carol).await.0, 404);

    // ---- Files.
    let up = request(
        addr,
        "POST",
        "/v1/files?conv=%23lab&name=..%2Fplan.png",
        Some(&alice),
        Some("application/octet-stream"),
        PNG,
    )
    .await;
    assert_eq!(up.status, 201);
    let file = up.json();
    assert_eq!(file["name"], "plan.png");
    assert_eq!(file["mime"], "image/png");
    assert_eq!(file["uploader"], "alice");
    let file_id = file["id"].as_str().unwrap().to_string();
    let url = file["url"].as_str().unwrap().to_string();
    let fetched = request(addr, "GET", &url, Some(&bob), None, b"").await;
    assert_eq!(fetched.status, 200);
    assert_eq!(fetched.body, PNG);
    assert_eq!(
        fetched.header("x-content-type-options").as_deref(),
        Some("nosniff")
    );
    assert_eq!(
        fetched.header("content-security-policy").as_deref(),
        Some("sandbox")
    );
    assert!(fetched
        .header("content-disposition")
        .unwrap()
        .starts_with("inline"));
    assert_eq!(get(addr, &url, &carol).await.0, 404);
    let carol_up = request(
        addr,
        "POST",
        "/v1/files?conv=%23lab",
        Some(&carol),
        None,
        PNG,
    )
    .await;
    assert_eq!(carol_up.status, 404);
    let too_big = request(
        addr,
        "POST",
        "/v1/files?conv=%23lab&name=big.bin",
        Some(&alice),
        Some("application/octet-stream"),
        &vec![0u8; CAP + 1],
    )
    .await;
    assert_eq!(too_big.status, 413);
    let (s, list) = get(addr, "/v1/files?conv=%23lab", &bob).await;
    assert_eq!(s, 200);
    assert_eq!(list["files"].as_array().unwrap().len(), 1);
    append(
        &log,
        &[record(
            "f1",
            "PRIVMSG",
            "alice",
            "#lab",
            &url,
            json!({"+dsc/file": file_id.as_str()}),
        )],
    );
    eventually(addr, "/v1/messages?conv=%23lab", &bob, |b| {
        b["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["msgid"] == "f1" && m["file"]["id"] == file_id.as_str())
    })
    .await;

    // ---- Edit and delete: authors only.
    append(
        &log,
        &[
            record(
                "e1",
                "PRIVMSG",
                "bob",
                "#lab",
                "hijacked",
                json!({"+dsc/edit": "c1"}),
            ),
            record(
                "e2",
                "PRIVMSG",
                "alice",
                "#lab",
                "deploy the build tomorrow",
                json!({"+dsc/edit": "c1"}),
            ),
            record(
                "x1",
                "TAGMSG",
                "alice",
                "bob",
                "",
                json!({"+dsc/delete": "d1"}),
            ),
            record(
                "x2",
                "TAGMSG",
                "bob",
                "#lab",
                "",
                json!({"+dsc/delete": "c1"}),
            ),
            record(
                "x3",
                "TAGMSG",
                "bob",
                "alice",
                "",
                json!({"+dsc/delete": "d1"}),
            ),
        ],
    );
    let tags = eventually(addr, "/v1/channels/%23lab/tags?msgids=c1", &bob, |b| {
        b["messages"][0]["edited"] == true
    })
    .await;
    assert_eq!(tags["messages"][0]["text"], "deploy the build tomorrow");
    assert_eq!(
        tags["messages"][0]["deleted"], false,
        "bob cannot delete alice's message"
    );
    eventually(addr, "/v1/messages?conv=%40alice", &bob, |b| {
        b["messages"][0]["deleted"] == true
    })
    .await;
    let (_, b) = get(addr, "/v1/messages?conv=%40bob", &alice).await;
    assert_eq!(b["messages"][0]["text"], "");
    assert!(hit_ids(&search(addr, &alice, "secret").await.1).is_empty());
    assert_eq!(hit_ids(&search(addr, &alice, "tomorrow").await.1), ["c1"]);
    assert!(hit_ids(&search(addr, &alice, "hijacked").await.1).is_empty());
    let (_, b) = get(addr, "/v1/messages?conv=%23lab", &alice).await;
    let lab_ids: Vec<&str> = b["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["msgid"].as_str().unwrap())
        .collect();
    assert_eq!(lab_ids, ["c1", "c2", "c3", "f1"], "edits are not messages");
    assert!(!b.to_string().contains("hijacked"));

    // ---- Pins and saves.
    assert_eq!(send(addr, "PUT", "/v1/pins/c1", &bob, None).await.0, 200);
    assert_eq!(send(addr, "PUT", "/v1/pins/c1", &carol, None).await.0, 404);
    let (s, pins) = get(addr, "/v1/pins?conv=%23lab", &alice).await;
    assert_eq!(s, 200);
    assert_eq!(pins["pins"][0]["message"]["msgid"], "c1");
    assert_eq!(pins["pins"][0]["pinned_by"], "bob");
    let (s, saved) = send(
        addr,
        "PUT",
        "/v1/saves/c2",
        &alice,
        Some(json!({"done": false})),
    )
    .await;
    assert_eq!(s, 200);
    assert_eq!(saved["done"], false);
    assert_eq!(send(addr, "PUT", "/v1/saves/d1", &carol, None).await.0, 404);

    // ---- Unread, read, mark unread.
    append(
        &log,
        &[
            record("c4", "PRIVMSG", "bob", "#lab", "@alice ping", json!({})),
            record("d2", "PRIVMSG", "bob", "alice", "you there?", json!({})),
        ],
    );
    let unread = eventually(addr, "/v1/unread", &alice, |b| {
        b["conversations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["conv"] == "@bob" && c["unread"] == 1)
    })
    .await;
    // alice's own f1 moved her marker past c2 and c3.
    assert_eq!(
        conv(&unread, "#lab"),
        &json!({"conv": "#lab", "unread": 1, "mentions": 1, "last_read": "f1", "muted": false, "mute_mentions": false})
    );
    let at_c4 = json!({"conv": "#lab", "msgid": "c4"});
    let (s, r) = send(addr, "POST", "/v1/read", &alice, Some(at_c4.clone())).await;
    assert_eq!(s, 200);
    assert_eq!(
        (r["unread"].as_i64(), r["mentions"].as_i64()),
        (Some(0), Some(0))
    );
    let (_, r) = send(
        addr,
        "POST",
        "/v1/read",
        &alice,
        Some(json!({"conv": "@bob"})),
    )
    .await;
    assert_eq!(r["unread"], 0);
    let (s, r) = send(addr, "POST", "/v1/unread", &alice, Some(at_c4)).await;
    assert_eq!(s, 200);
    assert_eq!(r["unread"], 1);
    assert_eq!(r["last_read"], "f1");
    let (s, _) = send(
        addr,
        "POST",
        "/v1/read",
        &carol,
        Some(json!({"conv": "#lab"})),
    )
    .await;
    assert_eq!(s, 404);
    let (_, carol_unread) = get(addr, "/v1/unread", &carol).await;
    assert!(carol_unread["conversations"].as_array().unwrap().is_empty());

    // ---- Restart: everything above persists.
    running.stop().await.unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    let carol = login(addr, "carol").await;

    let (_, unread) = get(addr, "/v1/unread", &alice).await;
    assert_eq!(conv(&unread, "#lab")["unread"], 1);
    assert_eq!(conv(&unread, "#lab")["mentions"], 1);
    assert_eq!(conv(&unread, "@bob")["unread"], 0);
    let (_, feed) = get(addr, "/v1/activity", &alice).await;
    assert_eq!(feed["items"][0]["msgid"], "c4");
    assert_eq!(feed["unread"], 1);
    assert_eq!(hit_ids(&search(addr, &alice, "tomorrow").await.1), ["c1"]);
    assert!(hit_ids(&search(addr, &alice, "secret").await.1).is_empty());
    let fetched = request(addr, "GET", &url, Some(&bob), None, b"").await;
    assert_eq!(fetched.body, PNG);
    assert_eq!(get(addr, &url, &carol).await.0, 404);
    let (_, tags) = get(addr, "/v1/channels/%23lab/tags?msgids=c1,f1", &bob).await;
    assert_eq!(tags["messages"][0]["edited"], true);
    assert_eq!(tags["messages"][0]["pinned"], true);
    assert_eq!(tags["messages"][1]["file"]["id"], file_id.as_str());
    let (_, pins) = get(addr, "/v1/pins?conv=%23lab", &bob).await;
    assert_eq!(pins["pins"].as_array().unwrap().len(), 1);
    let (_, saves) = get(addr, "/v1/saves", &alice).await;
    assert_eq!(saves["saves"][0]["message"]["msgid"], "c2");
    assert_eq!(saves["saves"][0]["conv"], "#lab");

    // A delete of a pinned message clears the pin.
    append(
        &log,
        &[record(
            "x4",
            "TAGMSG",
            "alice",
            "#lab",
            "",
            json!({"+dsc/delete": "c1"}),
        )],
    );
    eventually(addr, "/v1/pins?conv=%23lab", &bob, |b| {
        b["pins"].as_array().map(Vec::is_empty) == Some(true)
    })
    .await;

    // The uploader deletes the file; it is gone for everyone.
    assert_eq!(send(addr, "DELETE", &url, &bob, None).await.0, 403);
    assert_eq!(send(addr, "DELETE", &url, &alice, None).await.0, 204);
    assert_eq!(get(addr, &url, &bob).await.0, 404);

    running.stop().await.unwrap();

    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    let files = dir.path().join("history").join("files");
    assert_eq!(mode(&files), 0o700);
    assert_eq!(std::fs::read_dir(&files).unwrap().count(), 0);
}

// ---------------------------------------------------------------- Custom emoji

const EMOJI_BOUNDARY: &str = "e2eEmojiBoundary";

fn emoji_form(name: &str, image: &[u8]) -> Vec<u8> {
    let b = EMOJI_BOUNDARY;
    let mut out = format!(
        "--{b}\r\nContent-Disposition: form-data; name=\"name\"\r\n\r\n{name}\r\n\
         --{b}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"e.png\"\r\n\
         Content-Type: image/png\r\n\r\n"
    )
    .into_bytes();
    out.extend_from_slice(image);
    out.extend_from_slice(format!("\r\n--{b}--\r\n").as_bytes());
    out
}

async fn post_emoji(addr: SocketAddr, token: &str, name: &str, image: &[u8]) -> (u16, Value) {
    let ct = format!("multipart/form-data; boundary={EMOJI_BOUNDARY}");
    let r = request(
        addr,
        "POST",
        "/v1/emoji",
        Some(token),
        Some(&ct),
        &emoji_form(name, image),
    )
    .await;
    (r.status, r.json())
}

#[tokio::test(flavor = "multi_thread")]
async fn custom_emoji_over_http_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let emoji_dir = dir.path().join("emoji-store");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\nemoji_dir = \"{}\"\n",
        log.display(),
        db.display(),
        accounts.display(),
        emoji_dir.display(),
    ))
    .unwrap();
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;

    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    assert_eq!(mode(&emoji_dir), 0o700, "emoji dir is never world-readable");
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;

    let (s, e) = post_emoji(addr, &alice, "shipit", PNG).await;
    assert_eq!(s, 201, "{e}");
    assert_eq!(e["url"], "/v1/emoji/shipit/image");
    // Magic bytes decide, not the declared type: SVG and HTML are refused.
    let (s, _) = post_emoji(addr, &bob, "svg", b"<svg onload=\"alert(1)\"/>").await;
    assert_eq!(s, 415);
    let (s, _) = post_emoji(addr, &bob, "page", b"<!doctype html>").await;
    assert_eq!(s, 415);
    let (s, _) = post_emoji(addr, &bob, "shipit", PNG).await;
    assert_eq!(s, 409);
    let (s, _) = post_emoji(addr, &bob, "Ship It", PNG).await;
    assert_eq!(s, 400);
    let mut big = PNG.to_vec();
    big.resize(256 * 1024 + 1, 0);
    let (s, _) = post_emoji(addr, &bob, "big", &big).await;
    assert_eq!(s, 413);
    let r = request(
        addr,
        "POST",
        "/v1/emoji",
        Some(&bob),
        Some("image/png"),
        PNG,
    )
    .await;
    assert_eq!(r.status, 415);

    let stored: Vec<_> = std::fs::read_dir(&emoji_dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    assert_eq!(stored.len(), 1);
    assert_eq!(mode(&stored[0]), 0o600);
    let stored_name = stored[0].file_name().unwrap().to_str().unwrap().to_string();
    assert_ne!(stored_name, "shipit", "stored under a random id");
    assert_eq!(stored_name.len(), 32);

    running.stop().await.unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    assert_eq!(mode(&emoji_dir), 0o700);

    let (s, list) = get(addr, "/v1/emoji", &bob).await;
    assert_eq!(s, 200);
    assert_eq!(list["emoji"][0]["name"], "shipit");
    assert_eq!(list["emoji"][0]["uploader"], "alice");
    let img = request(addr, "GET", "/v1/emoji/shipit/image", Some(&bob), None, b"").await;
    assert_eq!(img.status, 200);
    assert_eq!(img.body, PNG);
    assert_eq!(
        img.header("x-content-type-options").as_deref(),
        Some("nosniff")
    );
    assert_eq!(img.header("content-type").as_deref(), Some("image/png"));
    let anon = request(addr, "GET", "/v1/emoji/shipit/image", None, None, b"").await;
    assert_eq!(anon.status, 401);

    assert_eq!(
        send(addr, "DELETE", "/v1/emoji/shipit", &bob, None).await.0,
        403
    );
    assert_eq!(
        send(addr, "DELETE", "/v1/emoji/shipit", &alice, None)
            .await
            .0,
        204
    );
    assert_eq!(get(addr, "/v1/emoji/shipit/image", &bob).await.0, 404);
    assert_eq!(std::fs::read_dir(&emoji_dir).unwrap().count(), 0);

    running.stop().await.unwrap();
}

// ---------------------------------------------------------------- Drafts and sent

fn msgids(rows: &Value) -> Vec<String> {
    rows.as_array()
        .unwrap()
        .iter()
        .map(|r| r["message"]["msgid"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn drafts_and_sent_over_http_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\n",
        log.display(),
        db.display(),
        accounts.display(),
    ))
    .unwrap();
    append(
        &log,
        &[
            record("j1", "JOIN", "alice", "#lab", "", json!({})),
            record("j2", "JOIN", "bob", "#lab", "", json!({})),
            record("c1", "PRIVMSG", "alice", "#lab", "morning", json!({})),
            record("c2", "PRIVMSG", "bob", "#lab", "hi alice", json!({})),
            record("d1", "PRIVMSG", "alice", "bob", "psst", json!({})),
            record("d2", "PRIVMSG", "carol", "bob", "carol here", json!({})),
        ],
    );

    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    let carol = login(addr, "carol").await;
    eventually(addr, "/v1/sent", &carol, |b| {
        b["sent"].as_array().map(Vec::len) == Some(1)
    })
    .await;

    let (s, d) = send(
        addr,
        "PUT",
        "/v1/drafts",
        &alice,
        Some(json!({"conv": "#lab", "text": "unfinished"})),
    )
    .await;
    assert_eq!(s, 200, "{d}");
    assert_eq!(d["conv"], "#lab");
    let (s, _) = send(
        addr,
        "PUT",
        "/v1/drafts",
        &alice,
        Some(json!({"conv": "@bob", "reply_to": "d1", "text": "thread note"})),
    )
    .await;
    assert_eq!(s, 200);
    // Bob writes his own draft in the same channel; carol tries to read.
    let (s, _) = send(
        addr,
        "PUT",
        "/v1/drafts",
        &bob,
        Some(json!({"conv": "#lab", "text": "bob draft"})),
    )
    .await;
    assert_eq!(s, 200);
    assert_eq!(
        send(
            addr,
            "PUT",
            "/v1/drafts",
            &carol,
            Some(json!({"text": "x"}))
        )
        .await
        .0,
        400
    );
    assert_eq!(get(addr, "/v1/drafts", "not-a-token").await.0, 401);

    running.stop().await.unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    let carol = login(addr, "carol").await;

    let (s, drafts) = get(addr, "/v1/drafts", &alice).await;
    assert_eq!(s, 200);
    let texts: Vec<_> = drafts["drafts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["text"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(texts.len(), 2, "{drafts}");
    assert!(texts.contains(&"unfinished".to_string()));
    assert!(texts.contains(&"thread note".to_string()));
    assert!(!drafts.to_string().contains("bob draft"));
    let (_, bobs) = get(addr, "/v1/drafts", &bob).await;
    assert_eq!(bobs["drafts"].as_array().unwrap().len(), 1);
    assert_eq!(bobs["drafts"][0]["text"], "bob draft");
    let (_, carols) = get(addr, "/v1/drafts", &carol).await;
    assert!(carols["drafts"].as_array().unwrap().is_empty());

    // Empty text deletes; bob's DELETE never touches alice's draft.
    assert_eq!(
        send(
            addr,
            "DELETE",
            "/v1/drafts?conv=%40alice&reply_to=d1",
            &bob,
            None
        )
        .await
        .0,
        204
    );
    let (s, _) = send(
        addr,
        "PUT",
        "/v1/drafts",
        &alice,
        Some(json!({"conv": "#lab", "text": ""})),
    )
    .await;
    assert_eq!(s, 204);
    let (_, drafts) = get(addr, "/v1/drafts", &alice).await;
    assert_eq!(drafts["drafts"].as_array().unwrap().len(), 1);
    assert_eq!(drafts["drafts"][0]["reply_to"], "d1");
    assert_eq!(
        send(
            addr,
            "DELETE",
            "/v1/drafts?conv=%40bob&reply_to=d1",
            &alice,
            None
        )
        .await
        .0,
        204
    );
    let (_, drafts) = get(addr, "/v1/drafts", &alice).await;
    assert!(drafts["drafts"].as_array().unwrap().is_empty());

    // Sent: own rows only, in visible conversations.
    let (s, sent) = get(addr, "/v1/sent", &alice).await;
    assert_eq!(s, 200);
    assert_eq!(msgids(&sent["sent"]), ["d1", "c1"]);
    assert_eq!(sent["sent"][0]["conv"], "@bob");
    let (_, sent) = get(addr, "/v1/sent", &carol).await;
    assert_eq!(msgids(&sent["sent"]), ["d2"]);
    let (_, sent) = get(addr, "/v1/sent", &bob).await;
    assert_eq!(msgids(&sent["sent"]), ["c2"]);
    append(
        &log,
        &[record("p1", "PART", "alice", "#lab", "", json!({}))],
    );
    eventually(addr, "/v1/sent", &alice, |b| {
        b["sent"].as_array().map(Vec::len) == Some(1)
    })
    .await;

    running.stop().await.unwrap();
}

// ---------------------------------------------------------------- Group DMs

#[tokio::test(flavor = "multi_thread")]
async fn group_dms_over_http_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\n",
        log.display(),
        db.display(),
        accounts.display(),
    ))
    .unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    let carol = login(addr, "carol").await;

    // Create: the caller is added; members must be 2-8 other known accounts.
    let (s, gdm) = send(
        addr,
        "POST",
        "/v1/group-dms",
        &alice,
        Some(json!({"members": ["bob", "Carol"]})),
    )
    .await;
    assert_eq!(s, 201, "{gdm}");
    let conv = gdm["conv"].as_str().unwrap().to_string();
    assert!(conv.starts_with("#gdm-"), "{conv}");
    assert_eq!(conv, conv.to_ascii_lowercase());
    assert_eq!(gdm["members"], json!(["alice", "bob", "carol"]));
    assert_eq!(gdm["display_name"], Value::Null);
    for bad in [
        json!({"members": ["bob"]}),
        json!({"members": ["bob", "bob"]}),
        json!({"members": ["bob", "mallory"]}),
        json!({"members": ["bob", "alice"]}),
        json!({}),
    ] {
        let (s, _) = send(addr, "POST", "/v1/group-dms", &alice, Some(bad.clone())).await;
        assert_eq!(s, 400, "{bad}");
    }

    // Same unnamed member set: reused, not duplicated.
    let (s, again) = send(
        addr,
        "POST",
        "/v1/group-dms",
        &alice,
        Some(json!({"members": ["carol", "bob"]})),
    )
    .await;
    assert_eq!(s, 200);
    assert_eq!(again["conv"], conv.as_str());

    // The client creates the channel and everyone joins over IRC.
    append(
        &log,
        &[
            record("gj0", "JOIN", "alice", "#general", "", json!({})),
            record("gj1", "JOIN", "alice", &conv, "", json!({})),
            record("gj2", "JOIN", "bob", &conv, "", json!({})),
            record("gm1", "PRIVMSG", "bob", &conv, "hi both", json!({})),
        ],
    );
    let path = format!("/v1/group-dms/{}", enc(&conv));
    eventually(addr, &path, &bob, |b| b["last_ts"].is_string()).await;
    assert_eq!(get(addr, &path, &carol).await.0, 404, "not joined yet");

    // Hidden from the v1 channel list, which stays a list of strings.
    let (_, chans) = get(addr, "/v1/channels", &alice).await;
    assert_eq!(chans, json!({"channels": ["#general"]}));
    let (_, list) = get(addr, "/v1/group-dms", &bob).await;
    assert_eq!(list["group_dms"][0]["conv"], conv.as_str());

    // Rename, then clear back to the default.
    let (s, b) = send(
        addr,
        "PATCH",
        &path,
        &bob,
        Some(json!({"display_name": "Launch crew"})),
    )
    .await;
    assert_eq!(s, 200, "{b}");
    assert_eq!(b["display_name"], "Launch crew");
    let (s, _) = send(
        addr,
        "PATCH",
        &path,
        &bob,
        Some(json!({"display_name": "x".repeat(81)})),
    )
    .await;
    assert_eq!(s, 400);
    assert_eq!(
        send(
            addr,
            "PATCH",
            &path,
            &carol,
            Some(json!({"display_name": "mine"}))
        )
        .await
        .0,
        404
    );

    running.stop().await.unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    let (_, b) = get(addr, &path, &alice).await;
    assert_eq!(b["display_name"], "Launch crew", "kept across a restart");
    let (s, b) = send(
        addr,
        "PATCH",
        &path,
        &alice,
        Some(json!({"display_name": ""})),
    )
    .await;
    assert_eq!(s, 200);
    assert_eq!(b["display_name"], Value::Null);

    // PART revokes.
    append(&log, &[record("gp1", "PART", "bob", &conv, "", json!({}))]);
    for _ in 0..250 {
        if get(addr, &path, &bob).await.0 == 404 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(get(addr, &path, &bob).await.0, 404);
    let (_, list) = get(addr, "/v1/group-dms", &bob).await;
    assert!(list["group_dms"].as_array().unwrap().is_empty());
    running.stop().await.unwrap();
}

// ---------------------------------------------------------------- Web Push

/// One request the fake push service received.
struct Pushed {
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Pushed {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

type Inbox = Arc<Mutex<Vec<Pushed>>>;

/// A push service on loopback: records every request; paths under `/gone/`
/// answer 410 (the browser unsubscribed), everything else 201.
async fn fake_push_service() -> (SocketAddr, Inbox) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let inbox: Inbox = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&inbox);
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let sink = Arc::clone(&sink);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                let head_end = loop {
                    let n = stream.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i;
                    }
                };
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let mut lines = head.split("\r\n");
                let path = lines
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("")
                    .to_string();
                let headers: Vec<(String, String)> = lines
                    .filter_map(|l| l.split_once(':'))
                    .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
                    .collect();
                let len: usize = headers
                    .iter()
                    .find(|(k, _)| k == "content-length")
                    .and_then(|(_, v)| v.parse().ok())
                    .unwrap_or(0);
                let mut body = buf[head_end + 4..].to_vec();
                while body.len() < len {
                    let n = stream.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    body.extend_from_slice(&chunk[..n]);
                }
                let status = if path.starts_with("/gone/") {
                    "410 Gone"
                } else {
                    "201 Created"
                };
                sink.lock().unwrap().push(Pushed {
                    path,
                    headers,
                    body,
                });
                let reply =
                    format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                let _ = stream.write_all(reply.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    (addr, inbox)
}

/// Wait until a push to `path` arrived; return its index in the inbox.
async fn pushed_to(inbox: &Inbox, path: &str) -> usize {
    for _ in 0..250 {
        if let Some(i) = inbox.lock().unwrap().iter().position(|p| p.path == path) {
            return i;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("no push to {path}");
}

/// A browser's subscription: its private key, and base64url p256dh and auth.
fn browser_keys() -> (EphemeralPrivateKey, String, Vec<u8>) {
    let rng = SystemRandom::new();
    let private = EphemeralPrivateKey::generate(&ECDH_P256, &rng).unwrap();
    let public = b64url(private.compute_public_key().unwrap().as_ref());
    let mut auth = vec![0u8; 16];
    rng.fill(&mut auth).unwrap();
    (private, public, auth)
}

fn fresh(mut v: Value) -> Value {
    v["ts"] = Value::from(clock::format_ts(now_ms()));
    v
}

/// Check the VAPID header of `p` and return the decrypted JSON payload.
fn open_push(
    p: &Pushed,
    vapid_key: &[u8],
    push_addr: SocketAddr,
    browser: EphemeralPrivateKey,
    auth: &[u8],
) -> Value {
    assert_eq!(p.header("content-encoding"), Some("aes128gcm"));
    assert_eq!(p.header("content-type"), Some("application/octet-stream"));
    assert!(p.header("ttl").unwrap().parse::<u64>().unwrap() > 0);
    let vapid = p.header("authorization").unwrap();
    let (jwt, k) = vapid
        .strip_prefix("vapid t=")
        .and_then(|r| r.split_once(", k="))
        .expect("vapid t=..., k=...");
    assert_eq!(b64url_decode(k).unwrap(), vapid_key);
    let (input, sig) = jwt.rsplit_once('.').unwrap();
    ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_FIXED, vapid_key)
        .verify(input.as_bytes(), &b64url_decode(sig).unwrap())
        .expect("VAPID signature");
    let claims: Value =
        serde_json::from_slice(&b64url_decode(input.split('.').nth(1).unwrap()).unwrap()).unwrap();
    assert_eq!(claims["aud"], format!("http://{push_addr}"));
    assert_eq!(claims["sub"], "mailto:ops@example.test");
    assert!(claims["exp"].as_i64().unwrap() > now_ms() / 1000);
    let plain = decrypt(browser, auth, &p.body).expect("decrypts for the subscriber");
    serde_json::from_slice(&plain).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn web_push_for_dms_and_mentions() {
    let (push_addr, inbox) = fake_push_service().await;
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let key = dir.path().join("push-keys").join("vapid.pem");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\n\n[push]\nvapid_key_file = \"{}\"\nsubject = \"mailto:ops@example.test\"\n\
         allow_insecure_endpoints = true\n",
        log.display(),
        db.display(),
        accounts.display(),
        key.display(),
    ))
    .unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&key), 0o600, "the generated VAPID key is private");

    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    let (status, k) = get(addr, "/v1/push/vapid-public-key", &alice).await;
    assert_eq!(status, 200);
    let vapid_key = b64url_decode(k["public_key"].as_str().unwrap()).unwrap();
    assert_eq!(vapid_key.len(), 65);

    append(
        &log,
        &[
            record("j1", "JOIN", "alice", "#lab", "", json!({})),
            record("j2", "JOIN", "bob", "#lab", "", json!({})),
        ],
    );

    // Alice's laptop, and an old browser the push service has forgotten.
    let (laptop, laptop_key, laptop_auth) = browser_keys();
    let (status, laptop_sub) = send(
        addr,
        "POST",
        "/v1/push/subscribe",
        &alice,
        Some(json!({
            "endpoint": format!("http://{push_addr}/ok/laptop"),
            "p256dh": laptop_key,
            "auth": b64url(&laptop_auth),
            "label": "laptop",
        })),
    )
    .await;
    assert_eq!(status, 201, "{laptop_sub}");
    let (_, old_key, old_auth) = browser_keys();
    let (status, _) = send(
        addr,
        "POST",
        "/v1/push/subscribe",
        &alice,
        Some(json!({
            "endpoint": format!("http://{push_addr}/gone/old"),
            "p256dh": old_key,
            "auth": b64url(&old_auth),
        })),
    )
    .await;
    assert_eq!(status, 201);
    let (_, subs) = get(addr, "/v1/push/subscriptions", &alice).await;
    assert_eq!(subs["subscriptions"].as_array().unwrap().len(), 2);
    let (_, subs) = get(addr, "/v1/push/subscriptions", &bob).await;
    assert!(subs["subscriptions"].as_array().unwrap().is_empty());

    // An old DM (a replay) does not push; a new one does.
    let mut old_dm = record("pd0", "PRIVMSG", "bob", "alice", "old news", json!({}));
    old_dm["ts"] = Value::from("2020-01-01T00:00:00.000Z");
    append(
        &log,
        &[
            old_dm,
            fresh(record(
                "pd1",
                "PRIVMSG",
                "bob",
                "alice",
                "secret launch codes",
                json!({}),
            )),
        ],
    );
    let at = pushed_to(&inbox, "/ok/laptop").await;
    // The 410 removes the forgotten browser.
    eventually(addr, "/v1/push/subscriptions", &alice, |b| {
        b["subscriptions"].as_array().map(Vec::len) == Some(1)
    })
    .await;
    let dm = {
        let got = inbox.lock().unwrap();
        assert!(
            !got[at].body.windows(6).any(|w| w == b"secret"),
            "encrypted on the wire"
        );
        open_push(&got[at], &vapid_key, push_addr, laptop, &laptop_auth)
    };
    assert_eq!(dm["kind"], "dm");
    assert_eq!(dm["conv"], "@bob");
    assert_eq!(dm["from"], "bob");
    assert_eq!(dm["msgid"], "pd1");
    assert!(
        dm.get("body").is_none(),
        "no message text without push_preview"
    );

    // The laptop's key pair is spent (the test decrypts once per key), so
    // alice swaps it for her phone.
    let laptop_path = format!("/v1/push/subscribe/{}", laptop_sub["id"].as_str().unwrap());
    assert_eq!(send(addr, "DELETE", &laptop_path, &bob, None).await.0, 404);
    assert_eq!(
        send(addr, "DELETE", &laptop_path, &alice, None).await.0,
        204
    );
    assert_eq!(
        send(addr, "DELETE", &laptop_path, &alice, None).await.0,
        404
    );
    let (phone, phone_key, phone_auth) = browser_keys();
    let (status, _) = send(
        addr,
        "POST",
        "/v1/push/subscribe",
        &alice,
        Some(json!({
            "endpoint": format!("http://{push_addr}/ok/phone"),
            "p256dh": phone_key,
            "auth": b64url(&phone_auth),
            "label": "phone",
        })),
    )
    .await;
    assert_eq!(status, 201);

    // A plain channel message does not push; an @mention does.
    append(
        &log,
        &[
            fresh(record(
                "pm0",
                "PRIVMSG",
                "bob",
                "#lab",
                "nothing to see",
                json!({}),
            )),
            fresh(record(
                "pm1",
                "PRIVMSG",
                "bob",
                "#lab",
                "@alice please review",
                json!({}),
            )),
        ],
    );
    let at = pushed_to(&inbox, "/ok/phone").await;
    let mention = {
        let got = inbox.lock().unwrap();
        open_push(&got[at], &vapid_key, push_addr, phone, &phone_auth)
    };
    assert_eq!(mention["kind"], "mention");
    assert_eq!(mention["conv"], "#lab");
    assert_eq!(mention["msgid"], "pm1");

    // Exactly three pushes: the DM to the laptop and the forgotten browser,
    // and the mention to the phone.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let paths: Vec<String> = inbox
        .lock()
        .unwrap()
        .iter()
        .map(|p| p.path.clone())
        .collect();
    assert_eq!(paths.len(), 3, "{paths:?}");
    assert!(paths.contains(&"/gone/old".to_string()));

    running.stop().await.unwrap();
}

/// Subscribe a fresh browser for `token` at `http://{push_addr}/ok/{name}`:
/// its private key, auth secret, and subscription id.
async fn browser_sub(
    addr: SocketAddr,
    token: &str,
    push_addr: SocketAddr,
    name: &str,
) -> (EphemeralPrivateKey, Vec<u8>, String) {
    let (key, public, auth) = browser_keys();
    let (status, sub) = send(
        addr,
        "POST",
        "/v1/push/subscribe",
        token,
        Some(json!({
            "endpoint": format!("http://{push_addr}/ok/{name}"),
            "p256dh": public,
            "auth": b64url(&auth),
            "label": name,
        })),
    )
    .await;
    assert_eq!(status, 201, "{sub}");
    (key, auth, sub["id"].as_str().unwrap().to_string())
}

/// How many pushes went to `path` so far.
fn pushes_to(inbox: &Inbox, path: &str) -> usize {
    inbox
        .lock()
        .unwrap()
        .iter()
        .filter(|p| p.path == path)
        .count()
}

#[tokio::test(flavor = "multi_thread")]
async fn alert_rules_for_group_dms_threads_and_keywords() {
    let (push_addr, inbox) = fake_push_service().await;
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let key = dir.path().join("push-keys").join("vapid.pem");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\n\n[push]\nvapid_key_file = \"{}\"\nsubject = \"mailto:ops@example.test\"\n\
         allow_insecure_endpoints = true\n",
        log.display(),
        db.display(),
        accounts.display(),
        key.display(),
    ))
    .unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    let (_, k) = get(addr, "/v1/push/vapid-public-key", &alice).await;
    let vapid_key = b64url_decode(k["public_key"].as_str().unwrap()).unwrap();
    let gdm = "#gdm-0000000000e2";
    let gdm_path = "/v1/notify-levels/%23gdm-0000000000e2";
    let mut joins = Vec::new();
    for who in ["alice", "bob", "carol"] {
        joins.push(record(
            &format!("jl-{who}"),
            "JOIN",
            who,
            "#lab",
            "",
            json!({}),
        ));
        joins.push(record(
            &format!("jg-{who}"),
            "JOIN",
            who,
            gdm,
            "",
            json!({}),
        ));
    }
    append(&log, &joins);

    // alice watches a phrase; the defaults are otherwise unchanged.
    let (s, p) = send(
        addr,
        "PUT",
        "/v1/preferences/notifications",
        &alice,
        Some(json!({"keywords": ["Release Train"]})),
    )
    .await;
    assert_eq!(s, 200, "{p}");
    assert_eq!(
        (
            p["notify_level"].as_str(),
            p["notify_threads"].as_bool(),
            p["keywords"].clone()
        ),
        (Some("mentions"), Some(true), json!(["Release Train"]))
    );

    // 1. A top-level group DM message alerts (group DMs default to `all`);
    //    a plain #lab message does not (alice's level there is `mentions`).
    let (b1, b1_auth, b1_id) = browser_sub(addr, &alice, push_addr, "b1").await;
    append(
        &log,
        &[
            fresh(record("lab0", "PRIVMSG", "bob", "#lab", "plain", json!({}))),
            fresh(record("g1", "PRIVMSG", "bob", gdm, "lunch?", json!({}))),
        ],
    );
    let at = pushed_to(&inbox, "/ok/b1").await;
    let p = {
        let got = inbox.lock().unwrap();
        open_push(&got[at], &vapid_key, push_addr, b1, &b1_auth)
    };
    assert_eq!(
        (p["kind"].as_str(), p["conv"].as_str()),
        (Some("message"), Some(gdm))
    );
    assert_eq!(p["msgid"], "g1");
    assert!(p.get("root").is_none());
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(pushes_to(&inbox, "/ok/b1"), 1, "lab0 stayed quiet");
    let path = format!("/v1/push/subscribe/{b1_id}");
    assert_eq!(send(addr, "DELETE", &path, &alice, None).await.0, 204);

    // 2. A reply in a thread alice does not follow is quiet, even with her
    //    keyword in it; the same phrase in a top-level message alerts.
    let (b2, b2_auth, b2_id) = browser_sub(addr, &alice, push_addr, "b2").await;
    append(
        &log,
        &[
            fresh(record("t1", "PRIVMSG", "carol", "#lab", "plan?", json!({}))),
            fresh(record(
                "t1a",
                "PRIVMSG",
                "bob",
                "#lab",
                "release train first",
                json!({"+draft/reply": "t1"}),
            )),
            fresh(record(
                "k1",
                "PRIVMSG",
                "carol",
                "#lab",
                "The release  train is late",
                json!({}),
            )),
        ],
    );
    let at = pushed_to(&inbox, "/ok/b2").await;
    let p = {
        let got = inbox.lock().unwrap();
        open_push(&got[at], &vapid_key, push_addr, b2, &b2_auth)
    };
    assert_eq!(
        (p["kind"].as_str(), p["msgid"].as_str()),
        (Some("mention"), Some("k1"))
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(pushes_to(&inbox, "/ok/b2"), 1, "t1a stayed quiet");
    let (_, feed) = get(addr, "/v1/activity", &alice).await;
    let top = &feed["items"][0];
    assert_eq!(
        (top["kind"].as_str(), top["msgid"].as_str()),
        (Some("keyword"), Some("k1"))
    );
    let (_, u) = get(addr, "/v1/unread", &alice).await;
    assert_eq!(
        conv(&u, "#lab")["mentions"],
        1,
        "keywords count as mentions"
    );
    let path = format!("/v1/push/subscribe/{b2_id}");
    assert_eq!(send(addr, "DELETE", &path, &alice, None).await.0, 204);

    // 3. alice follows t1: earlier replies are read, and the next reply
    //    alerts as `reply` with its root.
    let (_, t) = get(addr, "/v1/threads/t1", &alice).await;
    assert_eq!(t["following"], false);
    let (s, t) = send(addr, "PUT", "/v1/threads/t1/follow", &alice, None).await;
    assert_eq!(s, 200, "{t}");
    assert_eq!(
        (t["following"].as_bool(), t["unread_count"].as_i64()),
        (Some(true), Some(0))
    );
    let (_, f) = get(addr, "/v1/threads/following", &alice).await;
    assert!(f["roots"].as_array().unwrap().contains(&json!("t1")), "{f}");
    let (b3, b3_auth, _) = browser_sub(addr, &alice, push_addr, "b3").await;
    append(
        &log,
        &[fresh(record(
            "t1b",
            "PRIVMSG",
            "bob",
            "#lab",
            "step two",
            json!({"+draft/reply": "t1"}),
        ))],
    );
    let at = pushed_to(&inbox, "/ok/b3").await;
    let p = {
        let got = inbox.lock().unwrap();
        open_push(&got[at], &vapid_key, push_addr, b3, &b3_auth)
    };
    assert_eq!(
        (p["kind"].as_str(), p["msgid"].as_str(), p["root"].as_str()),
        (Some("reply"), Some("t1b"), Some("t1"))
    );

    // 4. Unfollow, and turn the group DM down to mentions: neither a reply
    //    nor a group DM message alerts any more.
    let (s, t) = send(addr, "DELETE", "/v1/threads/t1/follow", &alice, None).await;
    assert_eq!((s, t["following"].as_bool()), (200, Some(false)));
    let (s, l) = send(
        addr,
        "PUT",
        gdm_path,
        &alice,
        Some(json!({"level": "mentions"})),
    )
    .await;
    assert_eq!(s, 200, "{l}");
    assert_eq!(l, json!({"conv": gdm, "level": "mentions"}));
    append(
        &log,
        &[
            fresh(record(
                "t1c",
                "PRIVMSG",
                "bob",
                "#lab",
                "step three",
                json!({"+draft/reply": "t1"}),
            )),
            fresh(record("g2", "PRIVMSG", "bob", gdm, "coffee?", json!({}))),
        ],
    );
    eventually(addr, "/v1/threads/t1", &bob, |b| {
        b["replies"].as_array().is_some_and(|r| r.len() == 3)
    })
    .await;
    eventually(
        addr,
        &format!("/v1/messages?conv={}", enc(gdm)),
        &bob,
        |b| b.to_string().contains("coffee?"),
    )
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        pushes_to(&inbox, "/ok/b3"),
        1,
        "an unfollowed reply and a turned-down group DM are quiet"
    );

    running.stop().await.unwrap();

    // Follow choices, levels, and keywords survive a restart.
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let (_, t) = get(addr, "/v1/threads/t1", &alice).await;
    assert_eq!(t["following"], false);
    let (_, f) = get(addr, "/v1/threads/following", &alice).await;
    assert_eq!(f["unfollowed"], json!(["t1"]));
    let (_, l) = get(addr, "/v1/notify-levels", &alice).await;
    assert_eq!(l, json!({"levels": [{"conv": gdm, "level": "mentions"}]}));
    let (_, p) = get(addr, "/v1/preferences/notifications", &alice).await;
    assert_eq!(p["keywords"], json!(["Release Train"]));
    // Clearing the override brings the group DM default (`all`) back.
    assert_eq!(send(addr, "DELETE", gdm_path, &alice, None).await.0, 204);
    let (_, l) = get(addr, "/v1/notify-levels", &alice).await;
    assert_eq!(l, json!({"levels": []}));
    running.stop().await.unwrap();
}

// ---------------------------------------------------------------- scheduled send

/// Lines a fake IRC server received, and how many connections it took.
#[derive(Clone, Default)]
struct IrcLog {
    lines: Arc<Mutex<Vec<String>>>,
    conns: Arc<Mutex<usize>>,
}

impl IrcLog {
    fn lines(&self) -> Vec<String> {
        self.lines.lock().unwrap().clone()
    }

    fn conns(&self) -> usize {
        *self.conns.lock().unwrap()
    }
}

/// A dsc-ircd stand-in on loopback (plaintext; the sidecar allows that only
/// with `irc_upstream_insecure` on a loopback address). Each PRIVMSG is
/// written to the event log, as the daemon would.
async fn fake_irc_server(log: std::path::PathBuf) -> (u16, IrcLog) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = IrcLog::default();
    let out = seen.clone();
    tokio::spawn(async move {
        let mut msg_seq = 0;
        while let Ok((sock, _)) = listener.accept().await {
            *seen.conns.lock().unwrap() += 1;
            let (r, mut w) = sock.into_split();
            let mut r = BufReader::new(r).lines();
            let mut nick = String::from("*");
            while let Ok(Some(line)) = r.next_line().await {
                seen.lines.lock().unwrap().push(line.clone());
                let body = line
                    .strip_prefix('@')
                    .map_or(line.as_str(), |l| l.split_once(' ').map_or("", |x| x.1));
                let (cmd, rest) = body.split_once(' ').unwrap_or((body, ""));
                let replies: Vec<String> = match cmd {
                    "CAP" if rest.starts_with("LS") => {
                        vec![":srv CAP * LS :sasl=PLAIN message-tags server-time".into()]
                    }
                    "CAP" if rest.starts_with("REQ") => {
                        vec![format!(":srv CAP {nick} ACK {}", &rest[4..])]
                    }
                    "CAP" => vec![
                        format!(":srv 001 {nick} :Welcome to DSC"),
                        format!(":srv 376 {nick} :End of MOTD"),
                    ],
                    "NICK" => {
                        nick = rest.to_string();
                        vec![]
                    }
                    "AUTHENTICATE" if rest == "PLAIN" => vec!["AUTHENTICATE +".into()],
                    "AUTHENTICATE" => {
                        vec![format!(":srv 903 {nick} :SASL authentication successful")]
                    }
                    "PING" => vec![format!(":srv PONG srv {rest}")],
                    "JOIN" => vec![format!(":{nick}!{nick}@dsc.local JOIN {rest}")],
                    "PRIVMSG" => {
                        let (target, text) = rest.split_once(" :").unwrap();
                        msg_seq += 1;
                        append(
                            &log,
                            &[record(
                                &format!("sch{msg_seq}"),
                                "PRIVMSG",
                                &nick,
                                target,
                                text,
                                json!({}),
                            )],
                        );
                        vec![]
                    }
                    "QUIT" => break,
                    _ => vec![],
                };
                for reply in replies {
                    if w.write_all(format!("{reply}\r\n").as_bytes())
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
    });
    (port, out)
}

fn b64_decode(s: &str) -> Vec<u8> {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let (mut acc, mut bits) = (0u32, 0);
    for c in s.bytes().filter(|&c| c != b'=') {
        acc = (acc << 6) | T.iter().position(|&t| t == c).unwrap() as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

async fn scheduled_row(addr: SocketAddr, token: &str, id: i64) -> Value {
    let (s, b) = get(addr, "/v1/scheduled", token).await;
    assert_eq!(s, 200, "{b}");
    b["scheduled"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == id)
        .cloned()
        .unwrap_or(Value::Null)
}

#[tokio::test(flavor = "multi_thread")]
async fn scheduled_send_over_http_and_irc() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    // Test-only bytes; never a real secret.
    let key = dir.path().join("session.key");
    std::fs::write(&key, b"test-only-session-secret-0123456789abcdef").unwrap();
    std::fs::set_permissions(&key, std::fs::Permissions::from_mode(0o600)).unwrap();
    let (irc_port, irc) = fake_irc_server(log.clone()).await;
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\nsession_secret_file = \"{}\"\n\
         irc_upstream = \"irc://127.0.0.1:{irc_port}\"\nirc_upstream_insecure = true\n",
        log.display(),
        db.display(),
        accounts.display(),
        key.display(),
    ))
    .unwrap();
    append(
        &log,
        &[
            record("j1", "JOIN", "alice", "#lab", "", json!({})),
            record("j2", "JOIN", "bob", "#lab", "", json!({})),
            record("c1", "PRIVMSG", "bob", "#lab", "standup at ten", json!({})),
        ],
    );

    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    eventually(addr, "/v1/sent", &bob, |b| {
        b["sent"].as_array().map(Vec::len) == Some(1)
    })
    .await;

    let in_an_hour = clock::format_ts(now_ms() + 3_600_000);
    let (s, row) = send(
        addr,
        "POST",
        "/v1/scheduled",
        &alice,
        Some(json!({"conv": "#lab", "reply_to": "c1", "text": "notes from the future", "send_at": in_an_hour})),
    )
    .await;
    assert_eq!(s, 201, "{row}");
    assert_eq!(row["status"], "pending");
    let id = row["id"].as_i64().unwrap();

    // Bob shares #lab but cannot see, edit, send, or cancel alice's row.
    let (_, b) = get(addr, "/v1/scheduled", &bob).await;
    assert!(b["scheduled"].as_array().unwrap().is_empty());
    let path = format!("/v1/scheduled/{id}");
    assert_eq!(
        send(addr, "PATCH", &path, &bob, Some(json!({"send_now": true})))
            .await
            .0,
        404
    );
    assert_eq!(
        send(addr, "PATCH", &path, &bob, Some(json!({"text": "bob"})))
            .await
            .0,
        404
    );
    assert_eq!(send(addr, "DELETE", &path, &bob, None).await.0, 404);
    assert_eq!(irc.conns(), 0, "nothing is due");

    // Send now: the worker signs in with a ticket and posts the reply.
    let (s, b) = send(
        addr,
        "PATCH",
        &path,
        &alice,
        Some(json!({"send_now": true})),
    )
    .await;
    assert_eq!(s, 200, "{b}");
    let sent = eventually(addr, "/v1/scheduled", &alice, |b| {
        b["scheduled"][0]["status"] == "sent"
    })
    .await;
    assert_eq!(sent["scheduled"][0]["text"], "notes from the future");
    assert!(sent["scheduled"][0]["error"].is_null());
    let lines = irc.lines();
    assert!(
        lines.contains(&"@+draft/reply=c1 PRIVMSG #lab :notes from the future".to_string()),
        "{lines:?}"
    );
    let payload = lines
        .iter()
        .find_map(|l| l.strip_prefix("AUTHENTICATE ").filter(|p| *p != "PLAIN"))
        .unwrap();
    let plain = String::from_utf8(b64_decode(payload)).unwrap();
    assert!(
        plain.starts_with("\0alice\0dsc-t1.alice."),
        "a ticket, not a password"
    );
    assert!(!plain.contains("alice-pass"));
    // The daemon logged it, so it shows up in alice's sent list.
    eventually(addr, "/v1/sent", &alice, |b| {
        b["sent"][0]["message"]["text"] == "notes from the future"
    })
    .await;

    // Cancel: never sent.
    let in_a_day = clock::format_ts(now_ms() + 86_400_000);
    let (s, row) = send(
        addr,
        "POST",
        "/v1/scheduled",
        &alice,
        Some(json!({"conv": "@bob", "text": "never mind", "send_at": in_a_day})),
    )
    .await;
    assert_eq!(s, 201, "{row}");
    let cancel_id = row["id"].as_i64().unwrap();
    let (s, b) = send(
        addr,
        "DELETE",
        &format!("/v1/scheduled/{cancel_id}"),
        &alice,
        None,
    )
    .await;
    assert_eq!((s, b["status"].as_str()), (200, Some("canceled")));
    let (s, _) = send(
        addr,
        "PATCH",
        &format!("/v1/scheduled/{cancel_id}"),
        &alice,
        Some(json!({"send_now": true})),
    )
    .await;
    assert_eq!(s, 409);
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(irc.conns(), 1, "the canceled row never reached IRC");

    // Rows survive a restart.
    running.stop().await.unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    assert_eq!(scheduled_row(addr, &alice, id).await["status"], "sent");
    assert_eq!(
        scheduled_row(addr, &alice, cancel_id).await["status"],
        "canceled"
    );
    running.stop().await.unwrap();
}

fn activity_items(feed: &Value) -> Vec<(String, String, String)> {
    feed["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| {
            (
                i["kind"].as_str().unwrap().to_string(),
                i["actor"].as_str().unwrap().to_string(),
                i["msgid"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn broadcast_mentions_and_user_groups() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\ngroup_admins = [\"alice\"]\nbroadcast_confirm_threshold = 3\n\n\
         [[groups]]\nhandle = \"oncall\"\nmembers = [\"bob\"]\ndescription = \"Pager\"\n",
        log.display(),
        db.display(),
        accounts.display(),
    ))
    .unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    let carol = login(addr, "carol").await;

    // Groups: everyone may list; only group_admins may change; config
    // groups are read-only over the API.
    let (s, b) = get(addr, "/v1/groups", &bob).await;
    assert_eq!(s, 200, "{b}");
    assert_eq!(b["can_manage"], false);
    assert_eq!(b["broadcast_confirm_threshold"], 3);
    assert_eq!(b["groups"][0]["handle"], "oncall");
    assert_eq!(b["groups"][0]["source"], "config");
    let body = json!({"members": ["bob", "carol"]});
    let (s, _) = send(
        addr,
        "PUT",
        "/v1/groups/reviewers",
        &bob,
        Some(body.clone()),
    )
    .await;
    assert_eq!(s, 403);
    let (s, g) = send(
        addr,
        "PUT",
        "/v1/groups/reviewers",
        &alice,
        Some(body.clone()),
    )
    .await;
    assert_eq!(s, 201, "{g}");
    let (s, _) = send(
        addr,
        "PUT",
        "/v1/groups/channel",
        &alice,
        Some(body.clone()),
    )
    .await;
    assert_eq!(s, 400, "reserved broadcast word");
    let (s, _) = send(addr, "DELETE", "/v1/groups/oncall", &alice, None).await;
    assert_eq!(s, 409, "config group");
    let (s, _) = send(addr, "DELETE", "/v1/groups/reviewers", &bob, None).await;
    assert_eq!(s, 403);

    // alice and bob are in #lab; carol is not.
    append(
        &log,
        &[
            record("j1", "JOIN", "alice", "#lab", "", json!({})),
            record("j2", "JOIN", "bob", "#lab", "", json!({})),
            record("j3", "JOIN", "carol", "#side", "", json!({})),
            record(
                "b1",
                "PRIVMSG",
                "alice",
                "#lab",
                "@channel build is red",
                json!({}),
            ),
            record("b2", "PRIVMSG", "alice", "#lab", "@here standup", json!({})),
            record(
                "b3",
                "PRIVMSG",
                "alice",
                "#lab",
                "@reviewers please look",
                json!({}),
            ),
            record(
                "b4",
                "PRIVMSG",
                "alice",
                "#lab",
                "mail ops@channel.example",
                json!({}),
            ),
            record(
                "b5",
                "NOTICE",
                "alice",
                "#lab",
                "@everyone notice",
                json!({}),
            ),
            // Last line: once bob sees it, everything above was ingested.
            record("b6", "PRIVMSG", "alice", "#lab", "thanks @bob", json!({})),
        ],
    );
    let feed = eventually(addr, "/v1/activity", &bob, |b| {
        b["items"][0]["msgid"] == "b6"
    })
    .await;
    let k = |kind: &str, msgid: &str| (kind.to_string(), "alice".to_string(), msgid.to_string());
    assert_eq!(
        activity_items(&feed),
        [
            k("mention", "b6"),
            k("mention", "b3"),
            k("here", "b2"),
            k("broadcast", "b1"),
        ]
    );
    assert_eq!(feed["items"][3]["conv"], "#lab");
    assert_eq!(feed["items"][3]["text"], "@channel build is red");
    assert_eq!(feed["unread"], 4);
    // carol is not in #lab: no broadcast, no group mention. The sender gets nothing.
    let (_, c) = get(addr, "/v1/activity", &carol).await;
    assert!(activity_items(&c).is_empty(), "{c}");
    let (_, a) = get(addr, "/v1/activity", &alice).await;
    assert!(activity_items(&a).is_empty(), "{a}");

    let (s, _) = send(addr, "DELETE", "/v1/groups/reviewers", &alice, None).await;
    assert_eq!(s, 204);
    running.stop().await.unwrap();
}

// ---------------------------------------------------------------- Mute and do-not-disturb

#[tokio::test(flavor = "multi_thread")]
async fn mutes_and_dnd_over_http_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\n",
        log.display(),
        db.display(),
        accounts.display(),
    ))
    .unwrap();
    append(
        &log,
        &[
            record("j1", "JOIN", "alice", "#lab", "", json!({})),
            record("j2", "JOIN", "bob", "#lab", "", json!({})),
            record("m2", "PRIVMSG", "bob", "#lab", "hello @alice", json!({})),
        ],
    );

    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    eventually(addr, "/v1/unread", &alice, |b| {
        b["conversations"]
            .as_array()
            .is_some_and(|c| c.iter().any(|r| r["conv"] == "#lab" && r["unread"] == 1))
    })
    .await;

    // alice mutes #lab; her unread row says so, bob's does not.
    let (s, m) = send(addr, "PUT", "/v1/mutes/%23lab", &alice, None).await;
    assert_eq!(s, 200, "{m}");
    assert_eq!(m["conv"], "#lab");
    assert_eq!(m["mute_mentions"], false);
    let (_, u) = get(addr, "/v1/unread", &alice).await;
    assert_eq!(conv(&u, "#lab")["muted"], true);
    assert_eq!(conv(&u, "#lab")["mute_mentions"], false);
    assert_eq!(conv(&u, "#lab")["mentions"], 1, "counts are still reported");
    let (_, u) = get(addr, "/v1/unread", &bob).await;
    assert_eq!(conv(&u, "#lab")["muted"], false);
    let (_, mutes) = get(addr, "/v1/mutes", &bob).await;
    assert_eq!(mutes, json!({"mutes": []}));
    // bob cannot unmute alice's channel.
    assert_eq!(
        send(addr, "DELETE", "/v1/mutes/%23lab", &bob, None).await.0,
        204
    );
    let (_, mutes) = get(addr, "/v1/mutes", &alice).await;
    assert_eq!(mutes["mutes"].as_array().unwrap().len(), 1);

    // Do-not-disturb for half an hour.
    let until = clock::format_ts(now_ms() + 30 * 60_000);
    let (s, p) = send(
        addr,
        "PUT",
        "/v1/preferences/notifications",
        &alice,
        Some(json!({"dnd_until": until, "quiet_start": "22:00", "quiet_end": "07:00", "quiet_tz": "+01:00"})),
    )
    .await;
    assert_eq!(s, 200, "{p}");
    assert_eq!(p["dnd_active"], true);
    let (_, people) = get(addr, "/v1/people", &alice).await;
    assert_eq!(people["dnd_active"], true);
    let (_, people) = get(addr, "/v1/people", &bob).await;
    assert_eq!(people["dnd_active"], false);
    assert_eq!(
        people["paused"],
        json!(["alice"]),
        "others see who is paused"
    );

    running.stop().await.unwrap();

    // Both survive a restart.
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let (_, u) = get(addr, "/v1/unread", &alice).await;
    assert_eq!(conv(&u, "#lab")["muted"], true);
    let (_, p) = get(addr, "/v1/preferences/notifications", &alice).await;
    assert_eq!(p["dnd_until"], until.as_str());
    assert_eq!(p["quiet_tz"], "+01:00");
    assert_eq!(p["dnd_active"], true);

    // Unmute and resume.
    assert_eq!(
        send(addr, "DELETE", "/v1/mutes/%23lab", &alice, None)
            .await
            .0,
        204
    );
    let (_, u) = get(addr, "/v1/unread", &alice).await;
    assert_eq!(conv(&u, "#lab")["muted"], false);
    let (_, p) = send(
        addr,
        "PUT",
        "/v1/preferences/notifications",
        &alice,
        Some(json!({"dnd_until": null, "quiet_start": null, "quiet_end": null})),
    )
    .await;
    assert_eq!(p["dnd_active"], false);
    running.stop().await.unwrap();
}

// ---------------------------------------------------------------- Threads index and unread feed

fn thread_row<'a>(threads: &'a Value, root: &str) -> &'a Value {
    threads["threads"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["root"]["msgid"] == root)
        .unwrap_or_else(|| panic!("{root} not in {threads}"))
}

#[tokio::test(flavor = "multi_thread")]
async fn thread_markers_and_read_all_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\n",
        log.display(),
        db.display(),
        accounts.display(),
    ))
    .unwrap();
    let reply = |id: &str, text: &str| {
        record(
            id,
            "PRIVMSG",
            "bob",
            "#lab",
            text,
            json!({"+draft/reply": "r1"}),
        )
    };
    append(
        &log,
        &[
            record("j1", "JOIN", "alice", "#lab", "", json!({})),
            record("j2", "JOIN", "bob", "#lab", "", json!({})),
            record("r1", "PRIVMSG", "alice", "#lab", "plan?", json!({})),
            reply("a1", "first"),
            reply("a2", "second"),
            record("c1", "PRIVMSG", "bob", "#lab", "hello", json!({})),
            record("d1", "PRIVMSG", "bob", "alice", "psst", json!({})),
        ],
    );

    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let feed = eventually(addr, "/v1/unreads/feed", &alice, |b| {
        b["conversations"].as_array().is_some_and(|c| c.len() == 2)
    })
    .await;
    assert_eq!(conv(&feed, "@bob")["messages"][0]["msgid"], "d1");
    assert_eq!(conv(&feed, "#lab")["messages"][0]["msgid"], "c1");
    assert_eq!(
        conv(&feed, "#lab")["unread"],
        1,
        "replies are not conversation unreads"
    );
    let (s, t) = get(addr, "/v1/threads", &alice).await;
    assert_eq!(s, 200, "{t}");
    let r1 = thread_row(&t, "r1");
    assert_eq!(r1["unread_count"], 2);
    assert_eq!(r1["participants"], json!(["alice", "bob"]));

    // read/all: conversations and followed threads.
    let (s, b) = send(addr, "POST", "/v1/read/all", &alice, None).await;
    assert_eq!(s, 200, "{b}");
    assert_eq!(b, json!({"conversations": 2, "threads": 1}));
    let (_, feed) = get(addr, "/v1/unreads/feed", &alice).await;
    assert_eq!(feed["conversations"], json!([]));

    // A new reply, then the per-thread read route.
    append(&log, &[reply("a3", "third")]);
    eventually(addr, "/v1/threads", &alice, |b| {
        thread_row(b, "r1")["unread_count"] == 1
    })
    .await;
    let (s, b) = send(addr, "POST", "/v1/threads/r1/read", &alice, None).await;
    assert_eq!(s, 200, "{b}");
    assert_eq!(b["unread_count"], 0);
    assert_eq!(b["last_read"], "a3");
    // carol cannot mark a thread in a channel she is not in; nobody can mark
    // an unknown root.
    let carol = login(addr, "carol").await;
    assert_eq!(
        send(addr, "POST", "/v1/threads/r1/read", &carol, None)
            .await
            .0,
        404
    );
    assert_eq!(
        send(addr, "POST", "/v1/threads/nope/read", &alice, None)
            .await
            .0,
        404
    );

    running.stop().await.unwrap();

    // Both markers survive a restart.
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let (_, t) = get(addr, "/v1/threads", &alice).await;
    let r1 = thread_row(&t, "r1");
    assert_eq!(r1["unread_count"], 0, "thread marker kept: {t}");
    assert_eq!(r1["last_read"], "a3");
    let (_, feed) = get(addr, "/v1/unreads/feed", &alice).await;
    assert_eq!(
        feed,
        json!({"conversations": [], "unread": 0, "mentions": 0})
    );
    let (_, u) = get(addr, "/v1/unread", &alice).await;
    assert_eq!(conv(&u, "#lab")["unread"], 0);
    assert_eq!(conv(&u, "@bob")["unread"], 0);

    // New traffic after the restart counts from the kept markers.
    append(
        &log,
        &[
            reply("a4", "fourth"),
            record("c2", "PRIVMSG", "bob", "#lab", "again", json!({})),
        ],
    );
    let feed = eventually(addr, "/v1/unreads/feed", &alice, |b| {
        b["conversations"].as_array().is_some_and(|c| c.len() == 1)
    })
    .await;
    assert_eq!(conv(&feed, "#lab")["messages"].as_array().unwrap().len(), 1);
    assert_eq!(conv(&feed, "#lab")["messages"][0]["msgid"], "c2");
    let t = eventually(addr, "/v1/threads", &alice, |b| {
        thread_row(b, "r1")["unread_count"] == 1
    })
    .await;
    assert_eq!(thread_row(&t, "r1")["last_read"], "a3");
    assert_eq!(thread_row(&t, "r1")["reply_count"], 4);
    running.stop().await.unwrap();
}

// ---------------------------------------------------------------- Custom sidebar sections

#[tokio::test(flavor = "multi_thread")]
async fn sidebar_sections_survive_restart_and_stay_per_account() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    append(
        &log,
        &[record("j1", "JOIN", "bob", "#secret", "", json!({}))],
    );
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\n",
        log.display(),
        db.display(),
        accounts.display(),
    ))
    .unwrap();
    let uri = "/v1/sidebar/sections";

    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    assert_eq!(get(addr, uri, &alice).await, (200, json!({"sections": []})));

    let (s, b) = send(
        addr,
        "PUT",
        uri,
        &alice,
        Some(json!({"sections": [
            {"id": "s-work", "name": "Work", "collapsed": false, "convs": ["#Lab", "@Bob", "#secret"]},
            {"id": "s-fun", "name": "Fun", "collapsed": true, "convs": []}
        ]})),
    )
    .await;
    assert_eq!(s, 200, "{b}");
    let want = json!({"sections": [
        {"id": "s-work", "name": "Work", "collapsed": false, "convs": ["#lab", "@bob", "#secret"]},
        {"id": "s-fun", "name": "Fun", "collapsed": true, "convs": []}
    ]});
    assert_eq!(b, want);
    // bob has his own (empty) list; alice's label grants her nothing.
    assert_eq!(get(addr, uri, &bob).await, (200, json!({"sections": []})));
    assert_eq!(
        get(
            addr,
            &format!("/v1/messages?conv={}", enc("#secret")),
            &alice
        )
        .await
        .0,
        404
    );
    // A conversation in two sections is refused and changes nothing.
    let (s, _) = send(
        addr,
        "PUT",
        uri,
        &alice,
        Some(json!({"sections": [
            {"id": "a", "name": "A", "convs": ["#lab"]},
            {"id": "b", "name": "B", "convs": ["#LAB"]}
        ]})),
    )
    .await;
    assert_eq!(s, 400);
    let (s, _) = send(
        addr,
        "PUT",
        uri,
        &bob,
        Some(json!({"sections": [{"id": "x", "name": "Bob's", "convs": ["@alice"]}]})),
    )
    .await;
    assert_eq!(s, 200);
    running.stop().await.unwrap();

    // Both lists survive a restart, each still private to its owner.
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    assert_eq!(get(addr, uri, &alice).await, (200, want));
    let (_, b) = get(addr, uri, &bob).await;
    assert_eq!(
        b,
        json!({"sections": [{"id": "x", "name": "Bob's", "collapsed": false, "convs": ["@alice"]}]})
    );
    // Clearing is a PUT of the empty list.
    assert_eq!(
        send(addr, "PUT", uri, &alice, Some(json!({"sections": []}))).await,
        (200, json!({"sections": []}))
    );
    running.stop().await.unwrap();
}

// ---------------------------------------------------------------- Forwarded messages

#[tokio::test(flavor = "multi_thread")]
async fn forwarded_quotes_never_leak_private_text() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let gdm = "#gdm-00000000000b";
    let fwd = |id: &str, who: &str, target: &str, source: &str| {
        record(
            id,
            "PRIVMSG",
            who,
            target,
            "Forwarded a message",
            json!({"+dsc/quote": source}),
        )
    };
    append(
        &log,
        &[
            record("j1", "JOIN", "alice", "#lab", "", json!({})),
            record("j2", "JOIN", "bob", "#lab", "", json!({})),
            record("j3", "JOIN", "carol", "#lab", "", json!({})),
            record("j4", "JOIN", "bob", "#vault", "", json!({})),
            record("j5", "JOIN", "carol", "#vault", "", json!({})),
            record("j6", "JOIN", "bob", gdm, "", json!({})),
            record("j7", "JOIN", "carol", gdm, "", json!({})),
            record("s1", "PRIVMSG", "bob", "carol", "zebra-dm-text", json!({})),
            record(
                "s2",
                "PRIVMSG",
                "bob",
                "#vault",
                "zebra-vault-text",
                json!({}),
            ),
            record("s3", "PRIVMSG", "carol", gdm, "zebra-gdm-text", json!({})),
            record("s4", "PRIVMSG", "alice", "#lab", "open text", json!({})),
            fwd("f1", "bob", "#lab", "s1"),
            fwd("f2", "bob", "#lab", "s2"),
            fwd("f3", "bob", "#lab", "s3"),
            fwd("f4", "bob", "#lab", "nope-unknown"),
            fwd("f5", "carol", "#lab", "s4"),
            record("p1", "PART", "carol", "#vault", "", json!({})),
        ],
    );
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\n",
        log.display(),
        db.display(),
        accounts.display(),
    ))
    .unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let carol = login(addr, "carol").await;
    let page = format!("/v1/messages?conv={}", enc("#lab"));
    let b = eventually(addr, &page, &alice, |b| {
        b["messages"].as_array().is_some_and(|m| m.len() == 6)
    })
    .await;
    let row = |b: &Value, id: &str| -> Value {
        b["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["msgid"] == id)
            .cloned()
            .unwrap_or(Value::Null)
    };
    // alice: third-party DM, private channel, group DM, unknown id all look
    // the same; the public source resolves.
    for (f, s) in [
        ("f1", "s1"),
        ("f2", "s2"),
        ("f3", "s3"),
        ("f4", "nope-unknown"),
    ] {
        assert_eq!(
            row(&b, f)["quoted"],
            json!({"msgid": s, "unavailable": true}),
            "{f}"
        );
    }
    assert_eq!(row(&b, "f5")["quoted"]["text"], "open text");
    assert_eq!(row(&b, "f5")["quoted"]["conv"], "#lab");
    assert!(row(&b, "s4").get("quoted").is_none());

    // The raw bytes of every route alice can call carry no private text.
    let ids = "f1,f2,f3,f4,f5";
    for path in [
        page.clone(),
        "/v1/messages/f2/context".to_string(),
        format!("/v1/channels/{}/tags?msgids={ids}", enc("#lab")),
        format!("/v1/quotes?msgids={ids}"),
        "/v1/search?q=forwarded".to_string(),
        "/v1/search?q=zebra".to_string(),
        "/v1/activity".to_string(),
        "/v1/unreads/feed".to_string(),
        "/v1/threads".to_string(),
        "/v1/dms".to_string(),
    ] {
        let r = request(addr, "GET", &path, Some(&alice), None, b"").await;
        assert_eq!(r.status, 200, "{path}");
        let raw = String::from_utf8_lossy(&r.body).to_string();
        assert!(!raw.contains("zebra"), "{path}: {raw}");
    }

    // carol: party to the DM and in the group DM, but she left #vault.
    let (_, b) = get(addr, &page, &carol).await;
    assert_eq!(row(&b, "f1")["quoted"]["text"], "zebra-dm-text");
    assert_eq!(row(&b, "f1")["quoted"]["conv"], "@bob");
    assert_eq!(row(&b, "f3")["quoted"]["text"], "zebra-gdm-text");
    assert_eq!(
        row(&b, "f2")["quoted"],
        json!({"msgid": "s2", "unavailable": true})
    );
    let (s, b) = get(addr, &format!("/v1/quotes?msgids={ids}"), &carol).await;
    assert_eq!(s, 200);
    assert_eq!(b["messages"].as_array().unwrap().len(), 5);
    assert!(
        !b.to_string().contains("zebra-vault-text"),
        "member who left"
    );

    // Deleting the forwarding message drops the quote; it survives a restart.
    append(
        &log,
        &[record(
            "x1",
            "TAGMSG",
            "bob",
            "#lab",
            "",
            json!({"+dsc/delete": "f1"}),
        )],
    );
    eventually(addr, "/v1/quotes?msgids=f1", &carol, |b| {
        b["messages"][0]["quoted"].is_null()
    })
    .await;
    running.stop().await.unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let carol = login(addr, "carol").await;
    let (_, b) = get(addr, &page, &carol).await;
    assert!(row(&b, "f1").get("quoted").is_none());
    assert_eq!(row(&b, "f3")["quoted"]["text"], "zebra-gdm-text");
    running.stop().await.unwrap();
}

// ---------------------------------------------------------------- Bookmarks and has: search

/// An org-mode operator record (`EVENT-LOG.md` 4.3): `account` is the member
/// whose status changed, `prefix` who set the mode.
fn op_record(msgid: &str, command: &str, member: &str, channel: &str, by: &str) -> Value {
    let mut v = record(msgid, command, member, channel, "", json!({}));
    v["prefix"] = Value::from(format!("{by}!{by}@dsc.local"));
    v
}

fn titles(list: &Value) -> Vec<String> {
    list["bookmarks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["title"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn bookmarks_operators_and_has_search_over_http_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\n",
        log.display(),
        db.display(),
        accounts.display(),
    ))
    .unwrap();
    append(
        &log,
        &[
            // alice created #lab (operator); bob and carol joined as members.
            record("j1", "JOIN", "alice", "#lab", "", json!({"dsc/op": "1"})),
            record("j2", "JOIN", "bob", "#lab", "", json!({"dsc/op": "0"})),
            // A client-settable `+` tag is never trusted.
            record("j3", "JOIN", "carol", "#lab", "", json!({"+dsc/op": "1"})),
            record(
                "c1",
                "PRIVMSG",
                "alice",
                "#lab",
                "ci at https://ci.example/7",
                json!({}),
            ),
            record("c2", "PRIVMSG", "bob", "#lab", "plain words", json!({})),
            record(
                "d1",
                "PRIVMSG",
                "alice",
                "bob",
                "dm HTTP://docs.example",
                json!({}),
            ),
            record(
                "r1",
                "TAGMSG",
                "carol",
                "#lab",
                "",
                json!({"+draft/react": "👍", "+draft/reply": "c2"}),
            ),
        ],
    );

    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    let carol = login(addr, "carol").await;
    eventually(addr, "/v1/search?q=has%3Areaction", &alice, |b| {
        hit_ids(b) == ["c2"]
    })
    .await;

    // ---- Bookmarks: add, validation, list.
    let add = |token: String, conv: &'static str, title: &'static str, url: &'static str| async move {
        send(
            addr,
            "POST",
            "/v1/bookmarks",
            &token,
            Some(json!({"conv": conv, "title": title, "url": url})),
        )
        .await
    };
    let (s, b) = add(
        bob.clone(),
        "#lab",
        " Runbook ",
        "https://example.com/runbook",
    )
    .await;
    assert_eq!(s, 201, "{b}");
    assert_eq!(b["title"], "Runbook");
    assert_eq!(b["added_by"], "bob");
    assert_eq!(b["can_delete"], true);
    let by_bob = b["id"].as_i64().unwrap();
    let (s, b) = add(
        carol.clone(),
        "#lab",
        "Board",
        "http://board.example:8080/x",
    )
    .await;
    assert_eq!(s, 201, "{b}");
    let by_carol = b["id"].as_i64().unwrap();
    for bad in [
        "javascript:alert(1)",
        "data:text/html,<b>x</b>",
        "file:///etc/passwd",
        "https://user@example.com/",
        "https://exa mple.com",
        "https://",
    ] {
        let (s, _) = add(alice.clone(), "#lab", "x", bad).await;
        assert_eq!(s, 400, "{bad}");
    }
    let (s, _) = add(alice.clone(), "@bob", "Spec", "https://spec.example/").await;
    assert_eq!(s, 201);

    let (s, list) = get(addr, "/v1/bookmarks?conv=%23lab", &carol).await;
    assert_eq!(s, 200);
    assert_eq!(titles(&list), ["Runbook", "Board"], "oldest first");
    assert_eq!(list["bookmarks"][0]["can_delete"], false);
    assert_eq!(list["bookmarks"][1]["can_delete"], true);
    let (_, list) = get(addr, "/v1/bookmarks?conv=%23lab", &alice).await;
    assert_eq!(list["bookmarks"][0]["can_delete"], true, "operator");
    let (_, list) = get(addr, "/v1/bookmarks?conv=%40alice", &bob).await;
    assert_eq!(titles(&list), ["Spec"]);
    assert_eq!(list["bookmarks"][0]["can_delete"], false, "DM: adder only");
    assert_eq!(
        get(addr, "/v1/bookmarks?conv=%40bob", &carol).await.1["bookmarks"],
        json!([])
    );

    // ---- Deletion: carol (not an operator) cannot remove bob's.
    let del = |token: String, id: i64| async move {
        send(addr, "DELETE", &format!("/v1/bookmarks/{id}"), &token, None)
            .await
            .0
    };
    assert_eq!(del(carol.clone(), by_bob).await, 403);
    // OP from the log makes her one; DEOP takes it away again.
    append(&log, &[op_record("o1", "OP", "carol", "#lab", "alice")]);
    eventually(addr, "/v1/bookmarks?conv=%23lab", &carol, |b| {
        b["bookmarks"][0]["can_delete"] == true
    })
    .await;
    append(&log, &[op_record("o2", "DEOP", "carol", "#lab", "alice")]);
    eventually(addr, "/v1/bookmarks?conv=%23lab", &carol, |b| {
        b["bookmarks"][0]["can_delete"] == false
    })
    .await;
    assert_eq!(del(carol.clone(), by_bob).await, 403);
    // The operator removes bob's; carol removes her own.
    assert_eq!(del(alice.clone(), by_bob).await, 204);
    assert_eq!(del(carol.clone(), by_carol).await, 204);
    assert_eq!(del(carol.clone(), by_carol).await, 404);
    let (s, b) = add(bob.clone(), "#lab", "Keep", "https://keep.example/").await;
    assert_eq!(s, 201);
    let keep = b["id"].as_i64().unwrap();

    // ---- has: search, alone and combined, with visibility.
    let (s, b) = send(addr, "PUT", "/v1/pins/c1", &bob, None).await;
    assert_eq!(s, 200, "{b}");
    let up = request(
        addr,
        "POST",
        "/v1/files?conv=%23lab&name=plan.png",
        Some(&alice),
        Some("application/octet-stream"),
        PNG,
    )
    .await;
    assert_eq!(up.status, 201);
    let file_id = up.json()["id"].as_str().unwrap().to_string();
    // Posted the way the web client does: the file's own URL as the text.
    let auto = format!("https://chat.example/api/v1/files/{file_id}");
    append(
        &log,
        &[record(
            "f1",
            "PRIVMSG",
            "alice",
            "#lab",
            &auto,
            json!({"+dsc/file": file_id}),
        )],
    );
    eventually(addr, "/v1/search?q=has%3Afile", &bob, |b| {
        hit_ids(b) == ["f1"]
    })
    .await;
    let ids = |q: &'static str, token: String| async move {
        let (s, b) = search(addr, &token, q).await;
        assert_eq!(s, 200, "{q}: {b}");
        hit_ids(&b)
    };
    assert_eq!(
        ids("has:link", alice.clone()).await,
        ["d1", "c1"],
        "not the upload URL"
    );
    assert_eq!(
        ids("has:link", carol.clone()).await,
        ["c1"],
        "no DM of others"
    );
    assert_eq!(ids("has:pin", bob.clone()).await, ["c1"]);
    assert_eq!(ids("has:reaction", bob.clone()).await, ["c2"]);
    assert_eq!(ids("has:link has:pin", bob.clone()).await, ["c1"]);
    assert_eq!(
        ids("has:link has:reaction", bob.clone()).await,
        Vec::<String>::new()
    );
    assert_eq!(
        ids("has:file in:#lab from:alice", bob.clone()).await,
        ["f1"]
    );
    assert_eq!(ids("ci has:link", bob.clone()).await, ["c1"]);
    assert_eq!(
        ids("has:link on:2026-12-28", alice.clone()).await,
        ["d1", "c1"]
    );
    assert_eq!(
        ids("has:link before:2026-12-28", alice.clone()).await,
        Vec::<String>::new()
    );
    let (s, b) = search(addr, &alice, "has:links").await;
    assert_eq!(s, 400, "{b}");

    // ---- Restart: bookmarks and operator status survive; PART clears it.
    running.stop().await.unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let carol = login(addr, "carol").await;
    let (_, list) = get(addr, "/v1/bookmarks?conv=%23lab", &alice).await;
    assert_eq!(titles(&list), ["Keep"]);
    assert_eq!(list["bookmarks"][0]["can_delete"], true);
    let (s, b) = search(addr, &alice, "has:pin").await;
    assert_eq!((s, hit_ids(&b)), (200, vec!["c1".to_string()]));
    append(
        &log,
        &[
            record("p1", "PART", "alice", "#lab", "", json!({})),
            record("j4", "JOIN", "alice", "#lab", "", json!({"dsc/op": "0"})),
        ],
    );
    eventually(addr, "/v1/bookmarks?conv=%23lab", &alice, |b| {
        b["bookmarks"][0]["can_delete"] == false
    })
    .await;
    let r = request(
        addr,
        "DELETE",
        &format!("/v1/bookmarks/{keep}"),
        Some(&alice),
        None,
        b"",
    )
    .await;
    assert_eq!(r.status, 403);
    // A non-member sees nothing and can change nothing.
    append(
        &log,
        &[record("p2", "PART", "carol", "#lab", "", json!({}))],
    );
    eventually(addr, "/v1/search?q=has%3Apin", &carol, |b| {
        hit_ids(b).is_empty()
    })
    .await;
    assert_eq!(get(addr, "/v1/bookmarks?conv=%23lab", &carol).await.0, 404);
    let r = request(
        addr,
        "DELETE",
        &format!("/v1/bookmarks/{keep}"),
        Some(&carol),
        None,
        b"",
    )
    .await;
    assert_eq!(r.status, 404);
    running.stop().await.unwrap();
}

/// An org-mode archive record (`EVENT-LOG.md` 4.2): `account` is the
/// operator who set `+A` / `-A`, not a member joining or leaving.
fn archive_record(msgid: &str, command: &str, by: &str, channel: &str) -> Value {
    let mut v = record(msgid, command, by, channel, "", json!({}));
    v["ts"] = Value::from("2026-12-29T09:30:00.000Z");
    v
}

fn member_names(body: &Value) -> Vec<String> {
    body["members"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["account"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn channel_meta_and_archive_over_http_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\n",
        log.display(),
        db.display(),
        accounts.display(),
    ))
    .unwrap();
    append(
        &log,
        &[
            record("j1", "JOIN", "alice", "#lab", "", json!({"dsc/op": "1"})),
            record("j2", "JOIN", "bob", "#lab", "", json!({"dsc/op": "0"})),
            record("j3", "JOIN", "carol", "#lab", "", json!({"dsc/op": "0"})),
            record(
                "c1",
                "PRIVMSG",
                "alice",
                "#lab",
                "release plan for friday",
                json!({}),
            ),
            record("c2", "PRIVMSG", "bob", "#lab", "sounds good", json!({})),
        ],
    );

    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    let carol = login(addr, "carol").await;
    eventually(addr, "/v1/messages?conv=%23lab", &carol, |b| {
        b["messages"].as_array().is_some_and(|m| m.len() == 2)
    })
    .await;

    // ---- Details: defaults, and the plain list is unchanged.
    let (s, b) = get(addr, "/v1/channels/details", &bob).await;
    assert_eq!(s, 200);
    assert_eq!(
        b,
        json!({"channels": [{"name": "#lab", "archived": false, "archived_at": null,
                             "archived_by": null, "description": "", "is_op": false}]})
    );
    assert_eq!(
        get(addr, "/v1/channels", &bob).await.1,
        json!({"channels": ["#lab"]})
    );

    // ---- Description: operators only.
    let meta = |token: String, body: Value| async move {
        send(addr, "PUT", "/v1/channels/%23lab/meta", &token, Some(body)).await
    };
    let (s, b) = meta(alice.clone(), json!({"description": " Release planning "})).await;
    assert_eq!(s, 200, "{b}");
    assert_eq!(b["description"], "Release planning");
    assert_eq!(b["is_op"], true);
    assert_eq!(
        meta(bob.clone(), json!({"description": "mine"})).await.0,
        403
    );
    assert_eq!(
        meta(alice.clone(), json!({"description": "x", "archived": true}))
            .await
            .0,
        400
    );
    assert_eq!(
        meta(alice.clone(), json!({"description": "x".repeat(501)}))
            .await
            .0,
        400
    );

    // ---- Members, offline ones included.
    let (s, b) = get(addr, "/v1/channels/%23lab/members", &bob).await;
    assert_eq!(s, 200, "{b}");
    assert_eq!(b["channel"], "#lab");
    assert_eq!(member_names(&b), ["alice", "bob", "carol"]);
    assert_eq!(b["members"][0]["is_op"], true);
    assert_eq!(b["members"][1]["is_op"], false);

    // A file, a pin, and a bookmark from before the archive.
    let up = request(
        addr,
        "POST",
        "/v1/files?conv=%23lab&name=plan.png",
        Some(&bob),
        Some("application/octet-stream"),
        PNG,
    )
    .await;
    assert_eq!(up.status, 201);
    let file_id = up.json()["id"].as_str().unwrap().to_string();
    assert_eq!(send(addr, "PUT", "/v1/pins/c1", &bob, None).await.0, 200);
    let bookmark = json!({"conv": "#lab", "title": "Plan", "url": "https://plan.example/"});
    let (s, b) = send(addr, "POST", "/v1/bookmarks", &bob, Some(bookmark.clone())).await;
    assert_eq!(s, 201, "{b}");
    let mark = b["id"].as_i64().unwrap();

    // ---- ARCHIVE: recorded, not a membership change.
    append(&log, &[archive_record("a1", "ARCHIVE", "alice", "#lab")]);
    let b = eventually(addr, "/v1/channels/details", &bob, |b| {
        b["channels"][0]["archived"] == true
    })
    .await;
    assert_eq!(b["channels"][0]["archived_by"], "alice");
    assert_eq!(b["channels"][0]["archived_at"], "2026-12-29T09:30:00.000Z");
    assert_eq!(b["channels"][0]["description"], "Release planning");
    let (_, b) = get(addr, "/v1/channels/%23lab/members", &bob).await;
    assert_eq!(member_names(&b), ["alice", "bob", "carol"]);

    let archived = json!({"error": "channel is archived"});
    let up = request(
        addr,
        "POST",
        "/v1/files?conv=%23lab&name=late.png",
        Some(&alice),
        Some("application/octet-stream"),
        PNG,
    )
    .await;
    assert_eq!((up.status, up.json()), (403, archived.clone()));
    // Operators too; the file by its own uploader.
    for (who, method, path, body) in [
        (&alice, "PUT", "/v1/pins/c2".to_string(), None),
        (&bob, "DELETE", "/v1/pins/c1".to_string(), None),
        (
            &alice,
            "POST",
            "/v1/bookmarks".to_string(),
            Some(bookmark.clone()),
        ),
        (&alice, "DELETE", format!("/v1/bookmarks/{mark}"), None),
        (&bob, "DELETE", format!("/v1/files/{file_id}"), None),
    ] {
        let (s, b) = send(addr, method, &path, who, body).await;
        assert_eq!((s, &b), (403, &archived), "{method} {path}");
    }
    // Reads keep working; description edits stay allowed.
    assert_eq!(get(addr, "/v1/messages?conv=%23lab", &carol).await.0, 200);
    let (s, b) = search(addr, &carol, "release in:#lab").await;
    assert_eq!((s, hit_ids(&b)), (200, vec!["c1".to_string()]));
    assert_eq!(
        get(addr, "/v1/pins?conv=%23lab", &carol).await.1["pins"][0]["message"]["msgid"],
        "c1"
    );
    let dl = request(
        addr,
        "GET",
        &format!("/v1/files/{file_id}"),
        Some(&carol),
        None,
        b"",
    )
    .await;
    assert_eq!(dl.status, 200);
    assert_eq!(
        meta(
            alice.clone(),
            json!({"description": "Archived: release planning"})
        )
        .await
        .0,
        200
    );

    // ---- Restart: archive state and description persist.
    running.stop().await.unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    let carol = login(addr, "carol").await;
    let (_, b) = get(addr, "/v1/channels/details", &bob).await;
    assert_eq!(
        b,
        json!({"channels": [{"name": "#lab", "archived": true,
                             "archived_at": "2026-12-29T09:30:00.000Z", "archived_by": "alice",
                             "description": "Archived: release planning", "is_op": false}]})
    );
    assert_eq!(send(addr, "PUT", "/v1/pins/c2", &alice, None).await.0, 403);

    // ---- Offline kick: carol loses history, search, and the member list.
    let mut kick = record("k1", "KICK", "carol", "#lab", "", json!({}));
    kick["prefix"] = Value::from("alice!alice@dsc.local");
    append(&log, &[kick]);
    let b = eventually(addr, "/v1/channels/%23lab/members", &bob, |b| {
        b["members"].as_array().is_some_and(|m| m.len() == 2)
    })
    .await;
    assert_eq!(member_names(&b), ["alice", "bob"]);
    assert_eq!(get(addr, "/v1/messages?conv=%23lab", &carol).await.0, 404);
    assert_eq!(search(addr, &carol, "release in:#lab").await.0, 404);
    let (s, b) = search(addr, &carol, "release").await;
    assert_eq!((s, hit_ids(&b)), (200, Vec::<String>::new()));
    assert_eq!(
        get(addr, "/v1/channels/%23lab/members", &carol).await.0,
        404
    );
    assert_eq!(
        get(addr, "/v1/channels/details", &carol).await.1,
        json!({"channels": []})
    );
    let up = request(
        addr,
        "POST",
        "/v1/files?conv=%23lab&name=x.png",
        Some(&carol),
        None,
        PNG,
    )
    .await;
    assert_eq!(up.status, 404, "non-members never learn it is archived");

    // ---- UNARCHIVE: writable again; time and operator cleared.
    append(&log, &[archive_record("u1", "UNARCHIVE", "alice", "#lab")]);
    let b = eventually(addr, "/v1/channels/details", &alice, |b| {
        b["channels"][0]["archived"] == false
    })
    .await;
    assert_eq!(b["channels"][0]["archived_at"], Value::Null);
    assert_eq!(b["channels"][0]["archived_by"], Value::Null);
    assert_eq!(b["channels"][0]["is_op"], true);
    assert_eq!(send(addr, "PUT", "/v1/pins/c2", &alice, None).await.0, 200);
    assert_eq!(send(addr, "DELETE", "/v1/pins/c1", &bob, None).await.0, 204);
    assert_eq!(
        send(addr, "POST", "/v1/bookmarks", &bob, Some(bookmark))
            .await
            .0,
        201
    );
    assert_eq!(
        send(
            addr,
            "DELETE",
            &format!("/v1/bookmarks/{mark}"),
            &alice,
            None
        )
        .await
        .0,
        204
    );
    assert_eq!(
        send(addr, "DELETE", &format!("/v1/files/{file_id}"), &bob, None)
            .await
            .0,
        204
    );
    let up = request(
        addr,
        "POST",
        "/v1/files?conv=%23lab&name=after.png",
        Some(&alice),
        Some("application/octet-stream"),
        PNG,
    )
    .await;
    assert_eq!(up.status, 201);
    running.stop().await.unwrap();
}

// ---------------------------------------------------------------- Profiles

const AVATAR_BOUNDARY: &str = "e2eAvatarBoundary";
const JPEG: &[u8] = b"\xff\xd8\xff\xe0\0\x10JFIF fake avatar";

fn avatar_form(image: &[u8]) -> Vec<u8> {
    let b = AVATAR_BOUNDARY;
    let mut out = format!(
        "--{b}\r\nContent-Disposition: form-data; name=\"avatar\"; filename=\"me.png\"\r\n\
         Content-Type: image/svg+xml\r\n\r\n"
    )
    .into_bytes();
    out.extend_from_slice(image);
    out.extend_from_slice(format!("\r\n--{b}--\r\n").as_bytes());
    out
}

async fn put_avatar(addr: SocketAddr, token: &str, image: &[u8]) -> (u16, Value) {
    let ct = format!("multipart/form-data; boundary={AVATAR_BOUNDARY}");
    let r = request(
        addr,
        "PUT",
        "/v1/profile/avatar",
        Some(token),
        Some(&ct),
        &avatar_form(image),
    )
    .await;
    (r.status, r.json())
}

fn profile<'a>(list: &'a Value, account: &str) -> &'a Value {
    list["profiles"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["account"] == account)
        .unwrap()
}

fn stored_avatars(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn profiles_avatars_and_status_over_http_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    std::fs::write(&accounts, ACCOUNTS).unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    let avatars = dir.path().join("avatar-store");
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\navatars_dir = \"{}\"\n",
        log.display(),
        db.display(),
        accounts.display(),
        avatars.display(),
    ))
    .unwrap();
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;

    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    assert_eq!(mode(&avatars), 0o700, "avatar dir is never world-readable");
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;

    // Everyone is listed, saved or not; no token, no profiles.
    let (s, list) = get(addr, "/v1/profiles", &bob).await;
    assert_eq!(s, 200, "{list}");
    assert_eq!(list["profiles"].as_array().unwrap().len(), 3);
    assert_eq!(profile(&list, "carol")["display_name"], "");
    assert_eq!(profile(&list, "carol")["avatar_id"], Value::Null);
    let anon = request(addr, "GET", "/v1/profiles", None, None, b"").await;
    assert_eq!(anon.status, 401);

    // Own profile: partial updates, validation, unknown fields refused.
    let edit = json!({"display_name": "Alice L", "title": "SRE", "timezone": "America/Argentina/Buenos_Aires"});
    let (s, p) = send(addr, "PUT", "/v1/profile", &alice, Some(edit)).await;
    assert_eq!(s, 200, "{p}");
    assert_eq!(p["account"], "alice");
    let (s, p) = send(
        addr,
        "PUT",
        "/v1/profile",
        &alice,
        Some(json!({"bio": "On call\nthis week"})),
    )
    .await;
    assert_eq!(s, 200);
    assert_eq!(
        (p["title"].as_str(), p["bio"].as_str()),
        (Some("SRE"), Some("On call\nthis week"))
    );
    for bad in [
        json!({"timezone": "Not/a zone"}),
        json!({"display_name": "x".repeat(65)}),
        json!({"account": "bob", "display_name": "Mallory"}),
    ] {
        assert_eq!(
            send(addr, "PUT", "/v1/profile", &alice, Some(bad.clone()))
                .await
                .0,
            400,
            "{bad}"
        );
    }
    let (s, _) = send(
        addr,
        "PUT",
        "/v1/profiles/bob",
        &alice,
        Some(json!({"display_name": "M"})),
    )
    .await;
    assert!(s == 404 || s == 405, "{s}");

    // Status: expires in the future only; cleared on read once expired.
    let soon = clock::format_ts(now_ms() + 2000);
    let (s, p) = send(
        addr,
        "PUT",
        "/v1/profile/status",
        &bob,
        Some(json!({"emoji": "\u{1F334}", "text": "Back soon", "expires_at": soon})),
    )
    .await;
    assert_eq!(s, 200, "{p}");
    assert_eq!(p["status_expires_at"], soon.as_str());
    let past = clock::format_ts(now_ms() - 1000);
    let (s, _) = send(
        addr,
        "PUT",
        "/v1/profile/status",
        &bob,
        Some(json!({"text": "x", "expires_at": past})),
    )
    .await;
    assert_eq!(s, 400);
    let (s, _) = send(
        addr,
        "PUT",
        "/v1/profile/status",
        &alice,
        Some(json!({"account": "bob", "text": "x"})),
    )
    .await;
    assert_eq!(s, 400);
    let (_, list) = get(addr, "/v1/profiles", &alice).await;
    assert_eq!(profile(&list, "bob")["status_text"], "Back soon");
    let (s, p) = send(
        addr,
        "PUT",
        "/v1/profile/status",
        &alice,
        Some(json!({"emoji": ":shipit:"})),
    )
    .await;
    assert_eq!((s, p["status_emoji"].as_str()), (200, Some(":shipit:")));
    tokio::time::sleep(Duration::from_millis(2500)).await;
    let (_, list) = get(addr, "/v1/profiles", &alice).await;
    assert_eq!(
        profile(&list, "bob")["status_text"],
        "",
        "expired status cleared"
    );
    assert_eq!(profile(&list, "bob")["status_expires_at"], Value::Null);
    assert_eq!(
        profile(&list, "alice")["status_emoji"],
        ":shipit:",
        "no expiry"
    );

    // Avatar: magic bytes decide; stored 0600 under a random id.
    let (s, p) = put_avatar(addr, &alice, PNG).await;
    assert_eq!(s, 200, "{p}");
    let first = p["avatar_id"].as_str().unwrap().to_string();
    assert_eq!(stored_avatars(&avatars), [first.clone()]);
    assert_eq!(first.len(), 32);
    assert_eq!(mode(&avatars.join(&first)), 0o600);
    assert_eq!(put_avatar(addr, &bob, b"GIF89a not allowed").await.0, 415);
    assert_eq!(
        put_avatar(addr, &bob, b"<svg onload=\"alert(1)\"/>")
            .await
            .0,
        415
    );
    let mut big = PNG.to_vec();
    big.resize(2 * 1024 * 1024 + 1, 0);
    assert_eq!(put_avatar(addr, &bob, &big).await.0, 413);
    let r = request(
        addr,
        "PUT",
        "/v1/profile/avatar",
        Some(&bob),
        Some("image/png"),
        PNG,
    )
    .await;
    assert_eq!(r.status, 415);
    let r = request(
        addr,
        "PUT",
        "/v1/profiles/alice/avatar",
        Some(&bob),
        None,
        PNG,
    )
    .await;
    assert!(r.status == 404 || r.status == 405, "{}", r.status);
    assert_eq!(stored_avatars(&avatars).len(), 1, "refusals left nothing");

    let img = request(
        addr,
        "GET",
        "/v1/profiles/alice/avatar",
        Some(&bob),
        None,
        b"",
    )
    .await;
    assert_eq!(img.status, 200);
    assert_eq!(img.body, PNG);
    assert_eq!(
        img.header("x-content-type-options").as_deref(),
        Some("nosniff")
    );
    assert_eq!(img.header("content-type").as_deref(), Some("image/png"));
    let anon = request(addr, "GET", "/v1/profiles/alice/avatar", None, None, b"").await;
    assert_eq!(anon.status, 401);
    assert_eq!(get(addr, "/v1/profiles/bob/avatar", &alice).await.0, 404);

    // A full 2 MiB replacement fits; the old file is removed.
    let mut full = JPEG.to_vec();
    full.resize(2 * 1024 * 1024, 0);
    let (s, p) = put_avatar(addr, &alice, &full).await;
    assert_eq!(s, 200, "{p}");
    let second = p["avatar_id"].as_str().unwrap().to_string();
    assert_ne!(second, first);
    assert_eq!(stored_avatars(&avatars), [second.clone()]);

    // Everything survives a restart.
    running.stop().await.unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    let bob = login(addr, "bob").await;
    assert_eq!(mode(&avatars), 0o700);
    let (_, list) = get(addr, "/v1/profiles", &bob).await;
    let a = profile(&list, "alice");
    assert_eq!(a["display_name"], "Alice L");
    assert_eq!(a["timezone"], "America/Argentina/Buenos_Aires");
    assert_eq!(a["avatar_id"], second.as_str());
    assert_eq!(a["status_emoji"], ":shipit:");
    let img = request(
        addr,
        "GET",
        "/v1/profiles/ALICE/avatar",
        Some(&bob),
        None,
        b"",
    )
    .await;
    assert_eq!((img.status, img.body.len()), (200, 2 * 1024 * 1024));
    assert_eq!(img.header("content-type").as_deref(), Some("image/jpeg"));

    // Removal: avatar and status, own account only.
    assert_eq!(
        send(addr, "DELETE", "/v1/profile/avatar", &bob, None)
            .await
            .0,
        200
    );
    assert_eq!(
        stored_avatars(&avatars).len(),
        1,
        "bob's delete kept alice's avatar"
    );
    let (s, p) = send(addr, "DELETE", "/v1/profile/avatar", &alice, None).await;
    assert_eq!((s, p["avatar_id"].clone()), (200, Value::Null));
    assert!(stored_avatars(&avatars).is_empty());
    assert_eq!(get(addr, "/v1/profiles/alice/avatar", &bob).await.0, 404);
    let (s, p) = send(addr, "DELETE", "/v1/profile/status", &alice, None).await;
    assert_eq!((s, p["status_emoji"].as_str()), (200, Some("")));
    assert_eq!(
        p["display_name"], "Alice L",
        "the rest of the profile stays"
    );
    running.stop().await.unwrap();
}

// ---------------------------------------------------------------- incoming webhooks

/// Fixture webhook token for this test only; never a real credential.
const HOOK_TOKEN: &str = "test-only-webhook-token-e2e-0123456789abcdef0123456789";

async fn post_hook(addr: SocketAddr, name: &str, token: &str, body: Value) -> (u16, Value) {
    let bytes = body.to_string();
    let r = request(
        addr,
        "POST",
        &format!("/v1/hooks/{name}"),
        Some(token),
        Some("application/json"),
        bytes.as_bytes(),
    )
    .await;
    (r.status, r.json())
}

#[tokio::test(flavor = "multi_thread")]
async fn incoming_webhook_posts_as_a_bot_and_a_kick_lasts() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("ircd-data").join("events.ndjson");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    let accounts = dir.path().join("accounts.toml");
    // The bot account is an ordinary entry; its password is never used.
    std::fs::write(
        &accounts,
        format!(
            "{ACCOUNTS}\n[[accounts]]\nname = \"deploy-bot\"\npassword = \"deploy-bot-pass\"\n"
        ),
    )
    .unwrap();
    let db = dir.path().join("history").join("h.sqlite3");
    // Test-only bytes; never a real secret.
    let key = dir.path().join("session.key");
    std::fs::write(&key, b"test-only-session-secret-0123456789abcdef").unwrap();
    std::fs::set_permissions(&key, std::fs::Permissions::from_mode(0o600)).unwrap();
    let (irc_port, irc) = fake_irc_server(log.clone()).await;
    let cfg = Config::from_toml(&format!(
        "bind = \"127.0.0.1:0\"\nevent_log = \"{}\"\ndb = \"{}\"\naccounts_file = \"{}\"\n\
         poll_ms = 10\nsession_secret_file = \"{}\"\n\
         irc_upstream = \"irc://127.0.0.1:{irc_port}\"\nirc_upstream_insecure = true\n\
         [[integrations]]\nname = \"deploys\"\naccount = \"deploy-bot\"\n\
         display_name = \"Deploys\"\ntoken_sha256 = \"{}\"\n\
         destinations = [\"#deploys\", \"@alice\"]\ndefault_destination = \"#deploys\"\n",
        log.display(),
        db.display(),
        accounts.display(),
        key.display(),
        toight_sidecar::auth::token_hash(HOOK_TOKEN),
    ))
    .unwrap();
    append(
        &log,
        &[
            record("j1", "JOIN", "alice", "#deploys", "", json!({})),
            record("j2", "JOIN", "bob", "#deploys", "", json!({})),
            record(
                "c1",
                "PRIVMSG",
                "alice",
                "#deploys",
                "shipping api today",
                json!({}),
            ),
        ],
    );

    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let alice = login(addr, "alice").await;
    eventually(addr, "/v1/messages?conv=%23deploys", &alice, |b| {
        b["messages"].as_array().map(Vec::len) == Some(1)
    })
    .await;

    // The bot never signs in to the web client, even with its password.
    let body = json!({"account": "deploy-bot", "password": "deploy-bot-pass"}).to_string();
    let r = request(
        addr,
        "POST",
        "/v1/session",
        None,
        Some("application/json"),
        body.as_bytes(),
    )
    .await;
    assert_eq!(
        (r.status, r.json()["error"].as_str()),
        (401, Some("invalid credentials"))
    );

    // A wrong token, a session token, and an unknown name: the same 401.
    for (name, token) in [
        ("deploys", "test-only-wrong"),
        ("deploys", alice.as_str()),
        ("nope", HOOK_TOKEN),
    ] {
        let (s, b) = post_hook(addr, name, token, json!({"text": "x"})).await;
        assert_eq!(
            (s, b["error"].as_str()),
            (401, Some("invalid webhook token")),
            "{name}"
        );
    }
    // The webhook token opens nothing else.
    assert_eq!(get(addr, "/v1/channels", HOOK_TOKEN).await.0, 401);

    // Post: queued, then delivered over IRC as the bot with a ticket.
    let (s, b) = post_hook(
        addr,
        "deploys",
        HOOK_TOKEN,
        json!({"text": "Deployed api 4.2.1", "reply_to": "c1"}),
    )
    .await;
    assert_eq!(s, 202, "{b}");
    assert_eq!(b["status"], "queued");
    // The stand-in logs the PRIVMSG without its reply tag; the tag is
    // checked on the IRC line below.
    let page = eventually(addr, "/v1/messages?conv=%23deploys", &alice, |b| {
        b["messages"].as_array().map(Vec::len) == Some(2)
    })
    .await;
    let posted = page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["text"] == "Deployed api 4.2.1")
        .unwrap();
    assert_eq!(
        posted["account"], "deploy-bot",
        "authored by the bot account"
    );
    let lines = irc.lines();
    assert!(lines.contains(&"NICK deploy-bot".to_string()), "{lines:?}");
    assert!(
        lines.contains(&"JOIN #deploys".to_string()),
        "the first delivery joins"
    );
    assert!(
        lines.contains(&"@+draft/reply=c1 PRIVMSG #deploys :Deployed api 4.2.1".to_string()),
        "{lines:?}"
    );
    let payload = lines
        .iter()
        .find_map(|l| l.strip_prefix("AUTHENTICATE ").filter(|p| *p != "PLAIN"))
        .unwrap();
    let plain = String::from_utf8(b64_decode(payload)).unwrap();
    assert!(
        plain.starts_with("\0deploy-bot\0dsc-t1.deploy-bot."),
        "a ticket, not a password"
    );
    assert!(!plain.contains("deploy-bot-pass"));
    // The daemon would log the bot's JOIN too.
    append(
        &log,
        &[record(
            "bj1",
            "JOIN",
            "deploy-bot",
            "#deploys",
            "",
            json!({}),
        )],
    );

    // A DM to alice: no JOIN.
    let joins_before = irc.lines().iter().filter(|l| l.starts_with("JOIN")).count();
    let (s, b) = post_hook(
        addr,
        "deploys",
        HOOK_TOKEN,
        json!({"text": "your deploy finished", "to": "@alice"}),
    )
    .await;
    assert_eq!(s, 202, "{b}");
    eventually(addr, "/v1/messages?conv=%40deploy-bot", &alice, |b| {
        b["messages"]
            .as_array()
            .is_some_and(|m| m.iter().any(|x| x["text"] == "your deploy finished"))
    })
    .await;
    assert_eq!(
        irc.lines().iter().filter(|l| l.starts_with("JOIN")).count(),
        joins_before
    );

    // People and profiles flag the bot; people stay unflagged.
    let (_, people) = get(addr, "/v1/people", &alice).await;
    assert_eq!(
        people["integrations"],
        json!([{"account": "deploy-bot", "display_name": "Deploys"}])
    );
    let (_, profiles) = get(addr, "/v1/profiles", &alice).await;
    let bot = profile(&profiles, "deploy-bot");
    assert_eq!(
        (bot["integration"].clone(), bot["display_name"].clone()),
        (json!(true), json!("Deploys"))
    );
    assert!(profile(&profiles, "alice").get("integration").is_none());

    // Refusals that need no IRC connection.
    let (s, _) = post_hook(
        addr,
        "deploys",
        HOOK_TOKEN,
        json!({"text": "x", "to": "#general"}),
    )
    .await;
    assert_eq!(s, 403);
    let (s, _) = post_hook(
        addr,
        "deploys",
        HOOK_TOKEN,
        json!({"text": "all hands @here"}),
    )
    .await;
    assert_eq!(s, 400);

    // A channel operator kicks the bot: it stays out, across a restart.
    let conns_before = irc.conns();
    let mut kick = record("bk1", "KICK", "deploy-bot", "#deploys", "", json!({}));
    kick["ts"] = Value::from(clock::format_ts(now_ms() + 1000));
    kick["prefix"] = Value::from("alice!alice@dsc.local");
    append(&log, &[kick]);
    eventually(addr, "/v1/channels/%23deploys/members", &alice, |b| {
        !member_names(b).contains(&"deploy-bot".to_string())
    })
    .await;
    let (s, b) = post_hook(addr, "deploys", HOOK_TOKEN, json!({"text": "still here?"})).await;
    assert_eq!(
        (s, b["error"].as_str()),
        (409, Some("the integration was removed from #deploys"))
    );
    running.stop().await.unwrap();
    let running = start(&cfg).await.unwrap();
    let addr = running.addr();
    let (s, _) = post_hook(
        addr,
        "deploys",
        HOOK_TOKEN,
        json!({"text": "after restart"}),
    )
    .await;
    assert_eq!(s, 409, "a kick is a lasting off switch");
    // DMs still work.
    let (s, _) = post_hook(
        addr,
        "deploys",
        HOOK_TOKEN,
        json!({"text": "dm after restart", "to": "@alice"}),
    )
    .await;
    assert_eq!(s, 202);
    let alice = login(addr, "alice").await;
    eventually(addr, "/v1/messages?conv=%40deploy-bot", &alice, |b| {
        b["messages"]
            .as_array()
            .is_some_and(|m| m.iter().any(|x| x["text"] == "dm after restart"))
    })
    .await;
    assert_eq!(
        irc.conns(),
        conns_before + 1,
        "only the DM reached IRC after the kick"
    );
    running.stop().await.unwrap();
}
