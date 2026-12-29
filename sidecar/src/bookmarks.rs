//! Conversation bookmarks: titled links shown in a bar under a
//! conversation's tabs.
//!
//! Any member of a conversation may list and add them (same visibility as
//! pins). Removing one is for whoever added it, or (in a channel) a channel
//! operator (`ops`). In a DM only the adder may remove it. URLs are
//! `http:` / `https:` only, with a real host and no userinfo, whitespace,
//! control, or invisible formatting characters.

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{caller, json_body, parse_conv, with_db, ApiError, ApiResult, Shared};
use crate::clock;
use crate::{channel_meta, ops};
use crate::store::Conv;

/// Longest accepted URL, in bytes.
pub const MAX_URL_LEN: usize = 2048;
/// Longest title, in characters (after trimming).
pub const MAX_TITLE_CHARS: usize = 120;
/// Most bookmarks in one conversation.
pub const MAX_PER_CONV: i64 = 50;
/// Largest accepted request body.
const MAX_BODY: usize = 8 * 1024;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS bookmarks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conv TEXT NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    added_by TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bookmarks_conv ON bookmarks (conv, id);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// One bookmark as returned by the API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Bookmark {
    pub id: i64,
    /// `#channel` or `@peer`, as seen by the requesting account.
    pub conv: String,
    pub title: String,
    pub url: String,
    pub added_by: String,
    pub created_at: String,
    /// Whether the requesting account may remove it.
    pub can_delete: bool,
}

/// Why a bookmark was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Invalid {
    Title,
    Url,
}

impl Invalid {
    fn api(self) -> ApiError {
        ApiError::bad_request(match self {
            Invalid::Title => "title must be 1-120 characters without control characters",
            Invalid::Url => "url must be an http or https link with a host",
        })
    }
}

/// Zero-width and bidi formatting characters: invisible, and able to make a
/// link read as something else.
fn is_invisible(c: char) -> bool {
    matches!(
        c,
        '\u{00ad}'
            | '\u{061c}'
            | '\u{180e}'
            | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{2069}'
            | '\u{feff}'
    )
}

/// Trimmed title, or `Invalid::Title`.
pub fn check_title(raw: &str) -> Result<String, Invalid> {
    let t = raw.trim();
    let n = t.chars().count();
    if n == 0 || n > MAX_TITLE_CHARS || t.chars().any(|c| c.is_control() || is_invisible(c)) {
        return Err(Invalid::Title);
    }
    Ok(t.to_string())
}

/// A host label character: ASCII letter, digit, `-`, `_`, or any
/// non-ASCII alphanumeric (internationalized names).
fn host_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '-' || c == '_' || (!c.is_ascii() && c.is_alphanumeric())
}

fn valid_host(host: &str) -> bool {
    if let Some(inner) = host.strip_prefix('[') {
        // IPv6 literal.
        let Some(addr) = inner.strip_suffix(']') else {
            return false;
        };
        return addr.contains(':')
            && addr
                .chars()
                .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.');
    }
    // One optional trailing dot (a fully qualified name).
    let host = host.strip_suffix('.').unwrap_or(host);
    !host.is_empty()
        && host
            .split('.')
            .all(|label| !label.is_empty() && label.chars().all(host_char))
}

/// The URL, trimmed, if it is an `http:` or `https:` link with a real host.
/// Refused: other schemes (`javascript:`, `data:`, `file:`, ...), anything
/// over [`MAX_URL_LEN`] bytes, whitespace, control or invisible characters,
/// backslashes, userinfo (`user@host`), and a bad port.
pub fn check_url(raw: &str) -> Result<String, Invalid> {
    let url = raw.trim();
    if url.is_empty()
        || url.len() > MAX_URL_LEN
        || url
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || is_invisible(c) || c == '\\')
    {
        return Err(Invalid::Url);
    }
    let (scheme, rest) = url.split_once(':').ok_or(Invalid::Url)?;
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err(Invalid::Url);
    }
    let rest = rest.strip_prefix("//").ok_or(Invalid::Url)?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    if authority.contains('@') {
        return Err(Invalid::Url);
    }
    // Split off a port: after the last ':' that is not inside an IPv6 literal.
    let (host, port) = match authority.rfind(':') {
        Some(i) if !authority[i..].contains(']') => (&authority[..i], Some(&authority[i + 1..])),
        _ => (authority, None),
    };
    if let Some(p) = port {
        let ok = !p.is_empty()
            && p.len() <= 5
            && p.bytes().all(|b| b.is_ascii_digit())
            && p.parse::<u32>().is_ok_and(|n| n <= 65_535);
        if !ok {
            return Err(Invalid::Url);
        }
    }
    if !valid_host(host) {
        return Err(Invalid::Url);
    }
    Ok(url.to_string())
}

const COLS: &str = "id, conv, title, url, added_by, created_at";

/// A stored row labelled for `viewer`; `can_delete` is filled in later.
fn row(r: &rusqlite::Row<'_>, viewer: &str) -> rusqlite::Result<Bookmark> {
    let conv_key: String = r.get(1)?;
    Ok(Bookmark {
        id: r.get(0)?,
        conv: Conv::from_key(&conv_key)
            .map(|c| c.label(viewer))
            .unwrap_or_default(),
        title: r.get(2)?,
        url: r.get(3)?,
        added_by: r.get(4)?,
        created_at: r.get(5)?,
        can_delete: false,
    })
}

/// Whether `me` may remove a bookmark `added_by` added in `conv`.
fn may_delete(conn: &Connection, conv: &Conv, added_by: &str, me: &str) -> Result<bool> {
    if added_by.eq_ignore_ascii_case(me) {
        return Ok(true);
    }
    match conv {
        Conv::Channel(c) => ops::is_op(conn, c, me),
        Conv::Dm(..) => Ok(false),
    }
}

/// Bookmarks in `conv`, oldest first, with `can_delete` for `viewer`.
pub fn list(conn: &Connection, conv: &Conv, viewer: &str) -> Result<Vec<Bookmark>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLS} FROM bookmarks WHERE conv = ?1 ORDER BY id"
    ))?;
    let mut rows = stmt
        .query_map(params![conv.key()], |r| row(r, viewer))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let op = match conv {
        Conv::Channel(c) => ops::is_op(conn, c, viewer)?,
        Conv::Dm(..) => false,
    };
    for b in &mut rows {
        b.can_delete = op || b.added_by.eq_ignore_ascii_case(viewer);
    }
    Ok(rows)
}

/// Outcome of [`add`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Added {
    Done(Bookmark),
    Full,
}

/// Add a bookmark (title and URL already checked) to `conv` as `by`.
pub fn add(conn: &Connection, conv: &Conv, by: &str, title: &str, url: &str) -> Result<Added> {
    let key = conv.key();
    let n: i64 = conn.query_row(
        "SELECT COUNT(*) FROM bookmarks WHERE conv = ?1",
        params![key],
        |r| r.get(0),
    )?;
    if n >= MAX_PER_CONV {
        return Ok(Added::Full);
    }
    let created_at = clock::now_ts();
    conn.execute(
        "INSERT INTO bookmarks (conv, title, url, added_by, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![key, title, url, by, created_at],
    )?;
    Ok(Added::Done(Bookmark {
        id: conn.last_insert_rowid(),
        conv: conv.label(by),
        title: title.to_string(),
        url: url.to_string(),
        added_by: by.to_string(),
        created_at,
        can_delete: true,
    }))
}

/// Outcome of [`remove`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Removed {
    Done,
    /// No such bookmark, or `me` cannot see its conversation.
    NotFound,
    Forbidden,
    /// Its channel is archived (read-only).
    Archived,
}

/// Remove bookmark `id` if `me` may.
pub fn remove(conn: &Connection, id: i64, me: &str) -> Result<Removed> {
    let found: Option<(String, String)> = conn
        .query_row(
            "SELECT conv, added_by FROM bookmarks WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((key, added_by)) = found else {
        return Ok(Removed::NotFound);
    };
    let Some(conv) = Conv::from_key(&key) else {
        return Ok(Removed::NotFound);
    };
    if !conv.visible_to(conn, me)? {
        return Ok(Removed::NotFound);
    }
    if channel_meta::conv_archived(conn, &conv)? {
        return Ok(Removed::Archived);
    }
    if !may_delete(conn, &conv, &added_by, me)? {
        return Ok(Removed::Forbidden);
    }
    conn.execute("DELETE FROM bookmarks WHERE id = ?1", params![id])?;
    Ok(Removed::Done)
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route(
            "/v1/bookmarks",
            get(list_bookmarks)
                .post(create_bookmark)
                .layer(DefaultBodyLimit::max(MAX_BODY)),
        )
        .route("/v1/bookmarks/{id}", delete(delete_bookmark))
}

#[derive(Deserialize)]
struct ConvQuery {
    conv: Option<String>,
}

async fn list_bookmarks(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<ConvQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let conv = parse_conv(q.conv.as_deref(), &me)?;
    let label = conv.label(&me);
    let items = with_db(&st, move |c| {
        if !conv.visible_to(c, &me)? {
            return Ok(None);
        }
        list(c, &conv, &me).map(Some)
    })
    .await?
    .ok_or_else(ApiError::not_found)?;
    Ok(Json(json!({ "conv": label, "bookmarks": items })))
}

#[derive(Deserialize)]
struct CreateBody {
    conv: Option<String>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
}

async fn create_bookmark(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Response> {
    let me = caller(&st, &headers)?;
    let req: CreateBody = json_body(&body)?;
    let conv = parse_conv(req.conv.as_deref(), &me)?;
    let title = check_title(&req.title).map_err(Invalid::api)?;
    let url = check_url(&req.url).map_err(Invalid::api)?;
    let out = with_db(&st, move |c| {
        if !conv.visible_to(c, &me)? {
            return Ok(Err(ApiError::not_found()));
        }
        if channel_meta::conv_archived(c, &conv)? {
            return Ok(Err(channel_meta::ARCHIVED));
        }
        add(c, &conv, &me, &title, &url).map(Ok)
    })
    .await??;
    match out {
        Added::Done(b) => Ok((StatusCode::CREATED, Json(json!(b))).into_response()),
        Added::Full => Err(ApiError::new(
            StatusCode::CONFLICT,
            "too many bookmarks in this conversation",
        )),
    }
}

async fn delete_bookmark(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    // Not a positive integer: no such bookmark.
    let id = id
        .parse::<i64>()
        .ok()
        .filter(|n| *n > 0)
        .ok_or_else(ApiError::not_found)?;
    match with_db(&st, move |c| remove(c, id, &me)).await? {
        Removed::Done => Ok(StatusCode::NO_CONTENT),
        Removed::NotFound => Err(ApiError::not_found()),
        Removed::Forbidden => Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "only whoever added a bookmark or a channel operator can remove it",
        )),
        Removed::Archived => Err(channel_meta::ARCHIVED),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};

    #[test]
    fn urls() {
        for ok in [
            "https://example.com",
            "http://example.com/",
            "HTTPS://Example.COM/a/b?c=d#e",
            "https://example.com:8443/path",
            "http://localhost:8080",
            "https://10.0.0.1/x",
            "https://[::1]:443/",
            "https://[2001:db8::1]",
            "https://bücher.example/",
            "https://example.com./",
            "https://my_host.internal?x=1",
            "  https://example.com/trimmed  ",
        ] {
            assert!(check_url(ok).is_ok(), "{ok}");
        }
        assert_eq!(
            check_url(" https://example.com ").unwrap(),
            "https://example.com"
        );
        let long = format!("https://example.com/{}", "a".repeat(MAX_URL_LEN));
        for bad in [
            "",
            "   ",
            "javascript:alert(1)",
            "JavaScript://example.com/%0aalert(1)",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "file:///etc/passwd",
            "ftp://example.com/",
            "mailto:a@example.com",
            "//example.com/no-scheme",
            "example.com",
            "https:example.com",
            "https:/example.com",
            "https://",
            "https:///path",
            "https://?q",
            "https://#frag",
            "https://user:pw@example.com/",
            "https://example.com@evil.test/",
            "https://exa mple.com/",
            "https://example.com/a b",
            "https://example.com/\tx",
            "https://example.com/\u{0}",
            "https://example.com/\u{7f}",
            "https://example.com/\u{202e}gpj.exe",
            "https://exa\u{200b}mple.com/",
            "https:\\\\example.com",
            "https://example.com\\@evil.test",
            "https://example.com:/",
            "https://example.com:99999/",
            "https://example.com:12a/",
            "https://example.com:123456/",
            "https://..example.com/",
            "https://exa..mple.com/",
            "https://.",
            "https://exa%6dple.com/",
            "https://[::1/",
            "https://[zz::1]/",
            "https://[1.2.3.4]/",
            long.as_str(),
        ] {
            assert_eq!(check_url(bad), Err(Invalid::Url), "{bad:?}");
        }
    }

    #[test]
    fn titles() {
        assert_eq!(check_title("  Runbook  ").unwrap(), "Runbook");
        assert!(check_title(&"é".repeat(MAX_TITLE_CHARS)).is_ok(), "chars, not bytes");
        for bad in [
            String::new(),
            "   ".to_string(),
            "x".repeat(MAX_TITLE_CHARS + 1),
            "a\u{0}b".to_string(),
            "a\nb".to_string(),
            "a\u{202e}b".to_string(),
        ] {
            assert_eq!(check_title(&bad), Err(Invalid::Title), "{bad:?}");
        }
        for e in [Invalid::Title, Invalid::Url] {
            assert_eq!(e.api().status, StatusCode::BAD_REQUEST);
        }
    }

    fn seed(fx: &Fx) {
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({"dsc/op": "1"})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({"dsc/op": "0"})));
        fx.feed(rec("j3", "JOIN", "carol", "#lab", "", json!({})));
    }

    fn post(conv: &str, title: &str, url: &str) -> Option<Value> {
        Some(json!({"conv": conv, "title": title, "url": url}))
    }

    #[tokio::test]
    async fn add_list_and_shapes() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;

        let (s, b) = fx
            .send(
                "POST",
                "/v1/bookmarks",
                Some(&bob),
                post("#LAB", "  Runbook ", "https://example.com/runbook"),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED, "{b}");
        assert_eq!(b["conv"], "#lab");
        assert_eq!(b["title"], "Runbook");
        assert_eq!(b["url"], "https://example.com/runbook");
        assert_eq!(b["added_by"], "bob");
        assert_eq!(b["can_delete"], true);
        assert!(b["id"].as_i64().unwrap() > 0);
        assert!(b["created_at"].as_str().unwrap().ends_with('Z'));
        let (s, _) = fx
            .send(
                "POST",
                "/v1/bookmarks",
                Some(&alice),
                post("#lab", "Dashboard", "http://dash.internal:3000/"),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED);

        // Oldest first; can_delete is per viewer.
        let (s, b) = fx.get("/v1/bookmarks?conv=%23lab", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["conv"], "#lab");
        let list = b["bookmarks"].as_array().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["title"], "Runbook");
        assert_eq!(list[0]["can_delete"], true);
        assert_eq!(list[1]["title"], "Dashboard");
        assert_eq!(list[1]["can_delete"], false, "bob is not an operator");
        let mut keys: Vec<&str> = list[0]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            ["added_by", "can_delete", "conv", "created_at", "id", "title", "url"]
        );
        let (_, b) = fx.get("/v1/bookmarks?conv=%23lab", Some(&alice)).await;
        assert!(b["bookmarks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|x| x["can_delete"] == true), "alice is an operator");

        // DMs: both parties see them, labelled for each.
        let (s, b) = fx
            .send(
                "POST",
                "/v1/bookmarks",
                Some(&alice),
                post("@Bob", "Doc", "https://docs.example/x"),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED);
        assert_eq!(b["conv"], "@bob");
        let (_, b) = fx.get("/v1/bookmarks?conv=%40alice", Some(&bob)).await;
        assert_eq!(b["conv"], "@alice");
        assert_eq!(b["bookmarks"][0]["conv"], "@alice");
        assert_eq!(b["bookmarks"][0]["can_delete"], false, "DM: only the adder");
        let (s, b) = fx.get("/v1/bookmarks?conv=%23empty", Some(&alice)).await;
        assert_eq!(s, StatusCode::NOT_FOUND, "not a member of #empty");
        assert_eq!(b, json!({"error": "not found"}));
    }

    #[tokio::test]
    async fn validation_and_access() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let carol = fx.login("carol").await;
        fx.feed(rec("p1", "PART", "carol", "#lab", "", json!({})));

        for (body, status) in [
            (post("#lab", "x", "javascript:alert(1)"), StatusCode::BAD_REQUEST),
            (post("#lab", "x", "data:text/html,hi"), StatusCode::BAD_REQUEST),
            (post("#lab", "x", "https://a b.com"), StatusCode::BAD_REQUEST),
            (post("#lab", "", "https://example.com"), StatusCode::BAD_REQUEST),
            (post("#lab", &"t".repeat(121), "https://example.com"), StatusCode::BAD_REQUEST),
            (post("lab", "x", "https://example.com"), StatusCode::BAD_REQUEST),
            (Some(json!({"title": "x", "url": "https://example.com"})), StatusCode::BAD_REQUEST),
            (Some(json!("nope")), StatusCode::BAD_REQUEST),
            (None, StatusCode::BAD_REQUEST),
        ] {
            let (s, b) = fx.send("POST", "/v1/bookmarks", Some(&alice), body).await;
            assert_eq!(s, status, "{b}");
        }
        let (s, _) = fx
            .request(
                "POST",
                "/v1/bookmarks",
                Some(&alice),
                axum::body::Body::from(vec![b' '; MAX_BODY + 1]),
            )
            .await;
        assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);

        // Non-members (carol left) and strangers get 404, like other routes.
        assert_eq!(
            fx.send("POST", "/v1/bookmarks", Some(&carol), post("#lab", "x", "https://e.com"))
                .await
                .0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.get("/v1/bookmarks?conv=%23lab", Some(&carol)).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.get("/v1/bookmarks", Some(&alice)).await.0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            fx.get("/v1/bookmarks?conv=%23lab", None).await.0,
            StatusCode::UNAUTHORIZED
        );

        // The per-conversation cap.
        for i in 0..MAX_PER_CONV {
            let (s, _) = fx
                .send(
                    "POST",
                    "/v1/bookmarks",
                    Some(&alice),
                    post("#lab", &format!("b{i}"), "https://example.com"),
                )
                .await;
            assert_eq!(s, StatusCode::CREATED);
        }
        let (s, b) = fx
            .send("POST", "/v1/bookmarks", Some(&alice), post("#lab", "one more", "https://e.com"))
            .await;
        assert_eq!(s, StatusCode::CONFLICT, "{b}");
        // Another conversation has its own cap.
        assert_eq!(
            fx.send("POST", "/v1/bookmarks", Some(&alice), post("@bob", "x", "https://e.com"))
                .await
                .0,
            StatusCode::CREATED
        );
    }

    async fn add_as(fx: &Fx, who: &str, conv: &str) -> i64 {
        let (s, b) = fx
            .send("POST", "/v1/bookmarks", Some(who), post(conv, "t", "https://e.com"))
            .await;
        assert_eq!(s, StatusCode::CREATED, "{b}");
        b["id"].as_i64().unwrap()
    }

    async fn del_as(fx: &Fx, who: &str, id: i64) -> StatusCode {
        fx.send("DELETE", &format!("/v1/bookmarks/{id}"), Some(who), None)
            .await
            .0
    }

    #[tokio::test]
    async fn delete_by_adder_operator_or_nobody_else() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await; // operator
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;
        let by_bob = add_as(&fx, &bob, "#lab").await;
        let by_alice = add_as(&fx, &alice, "#lab").await;
        // Another member who is not an operator: 403.
        assert_eq!(del_as(&fx, &carol, by_bob).await, StatusCode::FORBIDDEN);
        assert_eq!(del_as(&fx, &bob, by_alice).await, StatusCode::FORBIDDEN);
        // The adder.
        assert_eq!(del_as(&fx, &bob, by_bob).await, StatusCode::NO_CONTENT);
        assert_eq!(del_as(&fx, &bob, by_bob).await, StatusCode::NOT_FOUND, "already gone");
        // An operator removes someone else's.
        let by_carol = add_as(&fx, &carol, "#lab").await;
        assert_eq!(del_as(&fx, &alice, by_carol).await, StatusCode::NO_CONTENT);

        // Operator status follows the log: OP, DEOP, and PART.
        let by_carol = add_as(&fx, &carol, "#lab").await;
        let mut op = rec("o1", "OP", "bob", "#lab", "", json!({}));
        op["prefix"] = Value::from("alice!u@h");
        fx.feed(op);
        let (_, b) = fx.get("/v1/bookmarks?conv=%23lab", Some(&bob)).await;
        assert!(b["bookmarks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|x| x["can_delete"] == true));
        let mut deop = rec("o2", "DEOP", "bob", "#lab", "", json!({}));
        deop["prefix"] = Value::from("alice!u@h");
        fx.feed(deop);
        assert_eq!(del_as(&fx, &bob, by_carol).await, StatusCode::FORBIDDEN);
        fx.feed(rec("o3", "OP", "bob", "#lab", "", json!({})));
        assert_eq!(del_as(&fx, &bob, by_carol).await, StatusCode::NO_CONTENT);

        // A former member (even the adder) gets 404.
        let by_carol = add_as(&fx, &carol, "#lab").await;
        fx.feed(rec("p1", "PART", "carol", "#lab", "", json!({})));
        assert_eq!(del_as(&fx, &carol, by_carol).await, StatusCode::NOT_FOUND);
        // A former operator who left and rejoined without the tag is not one.
        fx.feed(rec("p2", "PART", "bob", "#lab", "", json!({})));
        fx.feed(rec("j9", "JOIN", "bob", "#lab", "", json!({"dsc/op": "0"})));
        assert_eq!(del_as(&fx, &bob, by_carol).await, StatusCode::FORBIDDEN);

        // DMs: only the adder; a third person sees nothing.
        let dm = add_as(&fx, &alice, "@bob").await;
        assert_eq!(del_as(&fx, &bob, dm).await, StatusCode::FORBIDDEN);
        assert_eq!(del_as(&fx, &carol, dm).await, StatusCode::NOT_FOUND);
        assert_eq!(del_as(&fx, &alice, dm).await, StatusCode::NO_CONTENT);

        // Ids that cannot exist.
        for id in ["0", "-1", "abc", "99999"] {
            assert_eq!(
                fx.send("DELETE", &format!("/v1/bookmarks/{id}"), Some(&alice), None)
                    .await
                    .0,
                StatusCode::NOT_FOUND,
                "{id}"
            );
        }
        assert_eq!(
            fx.send("DELETE", "/v1/bookmarks/1", None, None).await.0,
            StatusCode::UNAUTHORIZED
        );
    }

    #[test]
    fn unreadable_conv_key_is_not_found() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        conn.execute(
            "INSERT INTO bookmarks (conv, title, url, added_by, created_at)
             VALUES ('x:junk', 't', 'https://e.com', 'alice', '2026-12-28T00:00:00.000Z')",
            [],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        assert_eq!(remove(&conn, id, "alice").unwrap(), Removed::NotFound);
        migrate(&conn).unwrap();
    }
}
