//! Full-text search over message text (SQLite FTS5).
//!
//! `messages_fts` holds one row per searchable message with `rowid` equal to
//! `messages.seq`. Deleted and empty messages are not indexed. Every user
//! term is sent to FTS5 as a quoted phrase, so query syntax in the input
//! cannot cause an error. Visibility is part of the SQL, so `limit` and
//! `offset` count only messages the caller may read. The `has:` filters
//! (`file`, `link`, `pin`, `reaction`) are SQL conditions beside it for the
//! same reason.

use anyhow::Result;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::routing::get;
use axum::{Json, Router};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{caller, clamp_limit, with_db, ApiError, ApiResult, Shared};
use crate::clock;
use crate::store::{self, Conv, Message};

/// Longest accepted `q`, in bytes.
pub const MAX_QUERY_LEN: usize = 1024;
/// Largest accepted `offset`.
pub const MAX_OFFSET: u32 = 10_000;

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts
             USING fts5(body, tokenize = 'unicode61 remove_diacritics 2');",
    )?;
    store::once(conn, "search_backfill", |c| {
        c.execute(
            "INSERT INTO messages_fts (rowid, body)
             SELECT seq, text FROM messages
             WHERE deleted = 0 AND text <> ''
               AND instr(tags, '\"+dsc/e2e\"') = 0",
            [],
        )?;
        Ok(())
    })?;
    Ok(())
}

/// Index (or re-index) the text of message `seq`.
pub fn index(conn: &Connection, seq: i64, text: &str) -> Result<()> {
    unindex(conn, seq)?;
    if !text.is_empty() {
        conn.execute(
            "INSERT INTO messages_fts (rowid, body) VALUES (?1, ?2)",
            params![seq, text],
        )?;
    }
    Ok(())
}

/// Remove message `seq` from the index.
pub fn unindex(conn: &Connection, seq: i64) -> Result<()> {
    conn.execute("DELETE FROM messages_fts WHERE rowid = ?1", params![seq])?;
    Ok(())
}

/// A parsed search query.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct SearchQuery {
    /// FTS5 phrases, already quoted and escaped.
    pub terms: Vec<String>,
    /// Raw `in:` value (`#channel` or `@peer`).
    pub conv: Option<String>,
    /// Lowercased `from:` account.
    pub from: Option<String>,
    /// Inclusive lower bound, days since the epoch (UTC).
    pub since: Option<i64>,
    /// Exclusive upper bound, days since the epoch (UTC).
    pub until: Option<i64>,
    /// `has:` filters; every one set must hold.
    pub has: Has,
}

/// `has:` filters. Repeating one is harmless; different ones combine (AND).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Has {
    /// An attached file that still exists.
    pub file: bool,
    /// An `http://` or `https://` URL in the text, other than the automatic
    /// URL of an upload.
    pub link: bool,
    /// Currently pinned.
    pub pin: bool,
    /// At least one reaction.
    pub reaction: bool,
}

impl Has {
    pub fn any(&self) -> bool {
        self.file || self.link || self.pin || self.reaction
    }
}

impl SearchQuery {
    /// No term and no modifier left: nothing can match.
    pub fn is_unrestricted(&self) -> bool {
        self.terms.is_empty()
            && self.conv.is_none()
            && self.from.is_none()
            && self.since.is_none()
            && self.until.is_none()
            && !self.has.any()
    }

    /// The FTS5 `MATCH` expression: every phrase must match.
    pub fn fts_match(&self) -> String {
        self.terms.join(" ")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryError {
    Empty,
    BadDate,
    BadModifier,
}

impl QueryError {
    fn api(self) -> ApiError {
        ApiError::bad_request(match self {
            QueryError::Empty => "empty query",
            QueryError::BadDate => "bad date; use YYYY-MM-DD",
            QueryError::BadModifier => "bad search modifier",
        })
    }
}

/// Split into words and `"quoted phrases"`. The flag is true for phrases.
fn tokens(q: &str) -> Vec<(String, bool)> {
    let mut out = Vec::new();
    let mut chars = q.chars().peekable();
    while let Some(&c) = chars.peek() {
        if c.is_whitespace() {
            chars.next();
            continue;
        }
        let mut cur = String::new();
        if c == '"' {
            chars.next();
            for ch in chars.by_ref() {
                if ch == '"' {
                    break;
                }
                cur.push(ch);
            }
            out.push((cur, true));
        } else {
            while let Some(&ch) = chars.peek() {
                if ch.is_whitespace() {
                    break;
                }
                cur.push(ch);
                chars.next();
            }
            out.push((cur, false));
        }
    }
    out
}

/// Quote one term for FTS5, or `None` if it has nothing to search for.
fn phrase(term: &str) -> Option<String> {
    if !term.chars().any(char::is_alphanumeric) {
        return None;
    }
    Some(format!("\"{}\"", term.replace('"', "\"\"")))
}

/// Parse `q`. Modifiers: `in:#channel`, `in:@peer`, `from:account`,
/// `from:@account`, `on:`, `before:`, `after:` (`YYYY-MM-DD`, UTC), and
/// `has:file`, `has:link`, `has:pin`, `has:reaction`.
/// Repeated modifiers narrow (dates, `has:`) or replace (`in:`, `from:`).
/// An unknown `has:` value is a bad modifier.
pub fn parse_query(q: &str) -> Result<SearchQuery, QueryError> {
    if q.trim().is_empty() {
        return Err(QueryError::Empty);
    }
    let mut out = SearchQuery::default();
    let narrow_since = |cur: Option<i64>, d: i64| Some(cur.map_or(d, |c| c.max(d)));
    let narrow_until = |cur: Option<i64>, d: i64| Some(cur.map_or(d, |c| c.min(d)));
    for (tok, quoted) in tokens(q) {
        let modifier = if quoted { None } else { tok.split_once(':') };
        let Some((key, value)) = modifier.filter(|(k, _)| {
            ["in", "from", "on", "before", "after", "has"]
                .iter()
                .any(|m| m.eq_ignore_ascii_case(k))
        }) else {
            out.terms.extend(phrase(&tok));
            continue;
        };
        let key = key.to_ascii_lowercase();
        match key.as_str() {
            "in" => {
                if value.len() < 2 {
                    return Err(QueryError::BadModifier);
                }
                out.conv = Some(value.to_string());
            }
            "from" => {
                let who = value.strip_prefix('@').unwrap_or(value);
                if who.is_empty() {
                    return Err(QueryError::BadModifier);
                }
                out.from = Some(who.to_ascii_lowercase());
            }
            "has" => match value.to_ascii_lowercase().as_str() {
                "file" => out.has.file = true,
                "link" => out.has.link = true,
                "pin" => out.has.pin = true,
                "reaction" => out.has.reaction = true,
                _ => return Err(QueryError::BadModifier),
            },
            _ => {
                let day = clock::parse_date(value).ok_or(QueryError::BadDate)?;
                match key.as_str() {
                    "on" => {
                        out.since = narrow_since(out.since, day);
                        out.until = narrow_until(out.until, day + 1);
                    }
                    "before" => out.until = narrow_until(out.until, day),
                    _ => out.since = narrow_since(out.since, day + 1),
                }
            }
        }
    }
    Ok(out)
}

/// One search result.
#[derive(Debug, Clone, Serialize)]
pub struct Hit {
    pub conv: String,
    pub message: Message,
}

/// `'/v1/files/' || <the message's file tag>`, or NULL without one.
fn file_url_suffix() -> String {
    format!(
        "('/v1/files/' || CASE WHEN json_valid(m.tags) \
         THEN json_extract(m.tags, '$.\"{}\"') END)",
        crate::ingest::FILE_TAG
    )
}

/// SQL condition for `has:link`: the text holds an `http://` or `https://`
/// URL (`LIKE` is ASCII case-insensitive), and it is not just the automatic
/// URL of an upload: the client posts a file as one URL ending in
/// `/v1/files/<id>` for the message's own file tag.
fn link_sql() -> String {
    let s = file_url_suffix();
    format!(
        "(m.text LIKE '%http://%' OR m.text LIKE '%https://%') AND NOT ( \
         {s} IS NOT NULL \
         AND substr(m.text, -length({s})) = {s} \
         AND instr(m.text, ' ') = 0 AND instr(m.text, char(9)) = 0 \
         AND (m.text LIKE 'http://%' OR m.text LIKE 'https://%') \
         AND instr(lower(substr(m.text, 2)), 'http://') = 0 \
         AND instr(lower(substr(m.text, 2)), 'https://') = 0)"
    )
}

/// SQL conditions (each starting with ` AND`) for the `has:` filters.
fn has_sql(has: &Has) -> String {
    let mut out = String::new();
    if has.file {
        out.push_str(" AND EXISTS (SELECT 1 FROM files f WHERE f.id = m.file_id)");
    }
    if has.link {
        out.push_str(&format!(" AND {}", link_sql()));
    }
    if has.pin {
        out.push_str(" AND EXISTS (SELECT 1 FROM pins p WHERE p.msgid = m.msgid)");
    }
    if has.reaction {
        out.push_str(" AND EXISTS (SELECT 1 FROM reactions r WHERE r.msgid = m.msgid)");
    }
    out
}

fn bind(args: &mut Vec<SqlValue>, v: SqlValue) -> String {
    args.push(v);
    format!("?{}", args.len())
}

/// Messages visible to `me` matching `q`, newest first. `conv` restricts
/// to one conversation (the caller checks it is visible).
pub fn search(
    conn: &Connection,
    me: &str,
    q: &SearchQuery,
    conv: Option<&Conv>,
    limit: u32,
    offset: u32,
) -> Result<(Vec<Hit>, bool)> {
    let me = me.to_ascii_lowercase();
    let mut args = vec![SqlValue::Text(me.clone())];
    // Encrypted messages (`+dsc/e2e`) are never results, even for a search
    // with only modifiers: the server cannot read them.
    let mut tail = format!(
        "m WHERE m.deleted = 0 AND {} AND {}",
        store::visible_sql("?1"),
        crate::e2ee::PLAIN_SQL
    );
    if !q.terms.is_empty() {
        let p = bind(&mut args, SqlValue::Text(q.fts_match()));
        tail.push_str(&format!(
            " AND m.seq IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH {p})"
        ));
    }
    if let Some(c) = conv {
        let p = bind(&mut args, SqlValue::Text(c.key()));
        tail.push_str(&format!(" AND m.conv = {p}"));
    }
    if let Some(from) = &q.from {
        let p = bind(&mut args, SqlValue::Text(from.clone()));
        tail.push_str(&format!(" AND lower(m.account) = {p}"));
    }
    if let Some(d) = q.since {
        let p = bind(&mut args, SqlValue::Text(clock::date_string(d)));
        tail.push_str(&format!(" AND m.ts >= {p}"));
    }
    if let Some(d) = q.until {
        let p = bind(&mut args, SqlValue::Text(clock::date_string(d)));
        tail.push_str(&format!(" AND m.ts < {p}"));
    }
    tail.push_str(&has_sql(&q.has));
    let lim = bind(&mut args, SqlValue::Integer(i64::from(limit) + 1));
    let off = bind(&mut args, SqlValue::Integer(i64::from(offset)));
    tail.push_str(&format!(" ORDER BY m.seq DESC LIMIT {lim} OFFSET {off}"));
    let mut rows = store::select_messages(conn, &tail, rusqlite::params_from_iter(args))?;
    let has_more = rows.len() > limit as usize;
    rows.truncate(limit as usize);
    let mut hits = Vec::with_capacity(rows.len());
    for mut m in rows {
        store::decorate(conn, &mut m, &me)?;
        let label = Conv::from_key(&m.conv)
            .map(|c| c.label(&me))
            .unwrap_or_default();
        hits.push(Hit {
            conv: label,
            message: m,
        });
    }
    Ok((hits, has_more))
}

/// Parse an optional `offset` query value.
pub fn parse_offset(raw: Option<&str>) -> ApiResult<u32> {
    let Some(raw) = raw.filter(|s| !s.is_empty()) else {
        return Ok(0);
    };
    match raw.parse::<u32>() {
        Ok(n) if n <= MAX_OFFSET => Ok(n),
        _ => Err(ApiError::bad_request("bad offset")),
    }
}

pub fn routes() -> Router<Shared> {
    Router::new().route("/v1/search", get(search_handler))
}

#[derive(Deserialize)]
struct SearchParams {
    q: Option<String>,
    limit: Option<String>,
    offset: Option<String>,
}

async fn search_handler(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(p): Query<SearchParams>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let raw = p.q.unwrap_or_default();
    if raw.len() > MAX_QUERY_LEN {
        return Err(ApiError::bad_request("query too long"));
    }
    let parsed = parse_query(&raw).map_err(QueryError::api)?;
    let limit = clamp_limit(p.limit.as_deref())?;
    let offset = parse_offset(p.offset.as_deref())?;
    let conv = match &parsed.conv {
        Some(c) => {
            Some(Conv::parse(c, &me).ok_or_else(|| ApiError::bad_request("bad in: modifier"))?)
        }
        None => None,
    };
    if parsed.is_unrestricted() {
        return Ok(Json(json!({ "results": [], "has_more": false })));
    }
    let found = with_db(&st, move |c| {
        // `in:#old` of a renamed channel searches the channel.
        let conv = match conv {
            Some(conv) => Some(crate::renames::resolve(c, conv)?),
            None => None,
        };
        if let Some(conv) = &conv {
            if !conv.visible_to(c, &me)? {
                return Ok(None);
            }
        }
        search(c, &me, &parsed, conv.as_ref(), limit, offset).map(Some)
    })
    .await?;
    let (hits, has_more) = found.ok_or_else(ApiError::not_found)?;
    Ok(Json(json!({ "results": hits, "has_more": has_more })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};
    use axum::http::StatusCode;

    #[test]
    fn parses_terms_phrases_and_modifiers() {
        let q = parse_query(r#"deploy "build is" in:#Lab from:@Bob on:2026-12-28"#).unwrap();
        assert_eq!(q.terms, vec!["\"deploy\"", "\"build is\""]);
        assert_eq!(q.conv.as_deref(), Some("#Lab"));
        assert_eq!(q.from.as_deref(), Some("bob"));
        let day = clock::parse_date("2026-12-28").unwrap();
        assert_eq!((q.since, q.until), (Some(day), Some(day + 1)));
        assert_eq!(q.fts_match(), "\"deploy\" \"build is\"");

        let q = parse_query("after:2026-12-01 before:2026-12-10 after:2026-12-03").unwrap();
        let d = |s| clock::parse_date(s).unwrap();
        assert_eq!(q.since, Some(d("2026-12-04")));
        assert_eq!(q.until, Some(d("2026-12-10")));
        assert!(q.terms.is_empty());
        assert!(!q.is_unrestricted());

        // FTS syntax is quoted, not interpreted; punctuation-only terms drop.
        let q = parse_query(r#"a"b NEAR( OR * body:x !!! "" "unterminated"#).unwrap();
        assert_eq!(
            q.terms,
            vec![
                "\"a\"\"b\"",
                "\"NEAR(\"",
                "\"OR\"",
                "\"body:x\"",
                "\"unterminated\""
            ]
        );
        assert!(parse_query("!!! ...").unwrap().is_unrestricted());
        // Unknown prefixes and quoted modifiers are plain terms.
        let q = parse_query(r#"http://x "in:#lab""#).unwrap();
        assert_eq!(q.terms.len(), 2);
        assert!(q.conv.is_none());
        assert_eq!(
            parse_query("IN:@bob").unwrap().conv.as_deref(),
            Some("@bob")
        );
    }

    #[test]
    fn rejects_empty_and_bad_modifiers() {
        assert_eq!(parse_query(""), Err(QueryError::Empty));
        assert_eq!(parse_query("  \t"), Err(QueryError::Empty));
        assert_eq!(parse_query("on:2026-02-30"), Err(QueryError::BadDate));
        assert_eq!(parse_query("x before:yesterday"), Err(QueryError::BadDate));
        assert_eq!(parse_query("after:"), Err(QueryError::BadDate));
        assert_eq!(parse_query("in:"), Err(QueryError::BadModifier));
        assert_eq!(parse_query("in:#"), Err(QueryError::BadModifier));
        assert_eq!(parse_query("from:@"), Err(QueryError::BadModifier));
        for e in [
            QueryError::Empty,
            QueryError::BadDate,
            QueryError::BadModifier,
        ] {
            assert_eq!(e.api().status, StatusCode::BAD_REQUEST);
        }
    }

    #[test]
    fn parses_has_modifiers() {
        let q = parse_query("has:FILE HAS:link has:pin has:reaction has:pin").unwrap();
        assert_eq!(
            q.has,
            Has {
                file: true,
                link: true,
                pin: true,
                reaction: true
            }
        );
        assert!(q.terms.is_empty());
        assert!(!q.is_unrestricted(), "has: alone is a real query");
        let q = parse_query("deploy has:link in:#lab").unwrap();
        assert!(q.has.link && !q.has.file && !q.has.pin && !q.has.reaction);
        assert_eq!(q.terms, vec!["\"deploy\""]);
        // Quoted, it is a plain phrase.
        let q = parse_query(r#""has:file""#).unwrap();
        assert!(!q.has.any());
        assert_eq!(q.terms.len(), 1);
        for bad in [
            "has:",
            "has:files",
            "has:image",
            "x has:nope",
            "has:pin has:bogus",
        ] {
            assert_eq!(parse_query(bad), Err(QueryError::BadModifier), "{bad}");
        }
        assert_eq!(has_sql(&Has::default()), "");
    }

    #[test]
    fn offsets() {
        assert_eq!(parse_offset(None).unwrap(), 0);
        assert_eq!(parse_offset(Some("")).unwrap(), 0);
        assert_eq!(parse_offset(Some("40")).unwrap(), 40);
        assert!(parse_offset(Some("-1")).is_err());
        assert!(parse_offset(Some("x")).is_err());
        assert!(parse_offset(Some("10001")).is_err());
    }

    fn seed(fx: &Fx) {
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "carol", "#lab", "", json!({})));
        let mut old = rec("c0", "PRIVMSG", "carol", "#lab", "old build", json!({}));
        old["ts"] = Value::from("2026-12-01T09:00:00.000Z");
        fx.feed(old);
        fx.feed(rec(
            "c1",
            "PRIVMSG",
            "alice",
            "#lab",
            "deploy the build",
            json!({}),
        ));
        fx.feed(rec("o1", "PRIVMSG", "bob", "#ops", "build ops", json!({})));
        fx.feed(rec(
            "d1",
            "PRIVMSG",
            "bob",
            "alice",
            "secret build plan",
            json!({}),
        ));
    }

    #[test]
    fn search_filters_visibility_inside_sql() {
        let fx = Fx::new();
        seed(&fx);
        let conn = fx.state.db.lock().unwrap();
        let q = parse_query("build").unwrap();
        let ids = |hits: &[Hit]| -> Vec<String> {
            hits.iter().map(|h| h.message.msgid.clone()).collect()
        };
        let (hits, more) = search(&conn, "Alice", &q, None, 10, 0).unwrap();
        assert_eq!(ids(&hits), ["d1", "c1", "c0"].map(String::from));
        assert!(!more);
        assert_eq!(hits[0].conv, "@bob");
        assert_eq!(hits[1].conv, "#lab");
        let (hits, more) = search(&conn, "alice", &q, None, 1, 1).unwrap();
        assert_eq!(ids(&hits), ["c1"].map(String::from));
        assert!(more);
        let (hits, _) = search(&conn, "carol", &q, None, 10, 0).unwrap();
        assert_eq!(ids(&hits), ["c1", "c0"].map(String::from), "no DM, no #ops");
        let (hits, _) = search(&conn, "bob", &q, None, 10, 0).unwrap();
        assert_eq!(ids(&hits), ["d1"].map(String::from), "bob is in no channel");

        let q = parse_query("from:carol on:2026-12-01").unwrap();
        let (hits, _) = search(&conn, "alice", &q, None, 10, 0).unwrap();
        assert_eq!(ids(&hits), ["c0"].map(String::from));
        let q = parse_query("build after:2026-12-01").unwrap();
        let lab = Conv::channel("#lab");
        let (hits, _) = search(&conn, "alice", &q, Some(&lab), 10, 0).unwrap();
        assert_eq!(ids(&hits), ["c1"].map(String::from));
        let q = parse_query("build before:2026-12-02").unwrap();
        let (hits, _) = search(&conn, "alice", &q, None, 10, 0).unwrap();
        assert_eq!(ids(&hits), ["c0"].map(String::from));

        // Re-index and un-index.
        let seq = store::message_ref(&conn, "c1").unwrap().unwrap().seq;
        index(&conn, seq, "renamed").unwrap();
        let q = parse_query("deploy").unwrap();
        assert!(search(&conn, "alice", &q, None, 10, 0)
            .unwrap()
            .0
            .is_empty());
        let q = parse_query("renamed").unwrap();
        assert_eq!(search(&conn, "alice", &q, None, 10, 0).unwrap().0.len(), 1);
        index(&conn, seq, "").unwrap();
        assert!(search(&conn, "alice", &q, None, 10, 0)
            .unwrap()
            .0
            .is_empty());
    }

    /// `seed`, plus files, links, pins, and reactions. Two files exist in
    /// `#lab` (A and B); B is removed again by the test.
    fn seed_has(fx: &Fx) -> (String, String) {
        seed(fx);
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        {
            let conn = fx.state.db.lock().unwrap();
            for id in [&a, &b] {
                conn.execute(
                    "INSERT INTO files (id, conv, name, size, mime, uploader, uploader_key, ts)
                     VALUES (?1, 'c:#lab', 'f.png', 1, 'image/png', 'alice', 'alice',
                             '2026-12-28T15:00:00.000Z')",
                    params![id],
                )
                .unwrap();
            }
        }
        // An upload as the client posts it: the file's own URL as the text.
        let auto = format!("https://chat.example/api/v1/files/{a}");
        fx.feed(rec(
            "f1",
            "PRIVMSG",
            "alice",
            "#lab",
            &auto,
            json!({"+dsc/file": a}),
        ));
        let both = format!("see HTTPS://docs.example/x https://chat.example/api/v1/files/{b}");
        fx.feed(rec(
            "f2",
            "PRIVMSG",
            "alice",
            "#lab",
            &both,
            json!({"+dsc/file": b}),
        ));
        fx.feed(rec(
            "l1",
            "PRIVMSG",
            "carol",
            "#lab",
            "build log at Http://ci.example/42",
            json!({}),
        ));
        fx.feed(rec(
            "l2",
            "PRIVMSG",
            "bob",
            "alice",
            "https://secret.example",
            json!({}),
        ));
        fx.feed(rec(
            "l3",
            "PRIVMSG",
            "bob",
            "#ops",
            "https://ops.example/build",
            json!({}),
        ));
        fx.feed(rec(
            "n1",
            "PRIVMSG",
            "carol",
            "#lab",
            "talk about https and ftp://x",
            json!({}),
        ));
        fx.feed(rec(
            "r1",
            "TAGMSG",
            "carol",
            "#lab",
            "",
            json!({"+draft/react": "👍", "+draft/reply": "c0"}),
        ));
        fx.feed(rec(
            "r2",
            "TAGMSG",
            "bob",
            "#ops",
            "",
            json!({"+draft/react": "👍", "+draft/reply": "o1"}),
        ));
        let conn = fx.state.db.lock().unwrap();
        crate::pins::pin(&conn, "c1", "c:#lab", "alice").unwrap();
        crate::pins::pin(&conn, "o1", "c:#ops", "bob").unwrap();
        (a, b)
    }

    #[test]
    fn has_filters_inside_sql() {
        let fx = Fx::new();
        let (_, b) = seed_has(&fx);
        let conn = fx.state.db.lock().unwrap();
        let find = |me: &str, q: &str| -> Vec<String> {
            let q = parse_query(q).unwrap();
            search(&conn, me, &q, None, 50, 0)
                .unwrap()
                .0
                .into_iter()
                .map(|h| h.message.msgid)
                .collect()
        };
        assert_eq!(find("alice", "has:file"), ["f2", "f1"]);
        assert_eq!(
            find("alice", "has:link"),
            ["l2", "l1", "f2"],
            "no upload URL"
        );
        assert_eq!(find("alice", "has:pin"), ["c1"], "#ops pin is not visible");
        assert_eq!(find("alice", "has:reaction"), ["c0"]);
        assert_eq!(
            find("bob", "has:pin"),
            Vec::<String>::new(),
            "bob is in no channel"
        );
        assert_eq!(find("carol", "has:link"), ["l1", "f2"], "no DM of others");

        // Combined with each other (AND), with text, and with modifiers.
        assert_eq!(find("alice", "has:file has:link"), ["f2"]);
        assert_eq!(find("alice", "has:pin has:reaction"), Vec::<String>::new());
        assert_eq!(find("alice", "has:link build"), ["l1"]);
        assert_eq!(find("alice", "has:link from:carol"), ["l1"]);
        assert_eq!(find("alice", "has:reaction on:2026-12-01"), ["c0"]);
        assert_eq!(
            find("alice", "has:reaction after:2026-12-01"),
            Vec::<String>::new()
        );
        assert_eq!(
            find("alice", "has:link before:2026-12-01"),
            Vec::<String>::new()
        );
        let lab = Conv::channel("#lab");
        let q = parse_query("has:link").unwrap();
        let (hits, more) = search(&conn, "alice", &q, Some(&lab), 1, 1).unwrap();
        assert_eq!(hits[0].message.msgid, "f2");
        assert!(!more);
        let (hits, more) = search(&conn, "alice", &q, None, 1, 1).unwrap();
        assert_eq!(hits[0].message.msgid, "l1", "paging counts only matches");
        assert!(more);

        // A pin and a reaction on the same message; then unpin.
        crate::pins::pin(&conn, "c0", "c:#lab", "carol").unwrap();
        assert_eq!(find("alice", "has:pin has:reaction"), ["c0"]);
        crate::pins::unpin(&conn, "c0").unwrap();
        assert_eq!(find("alice", "has:pin"), ["c1"]);

        // A removed file no longer counts; its text still has a link.
        crate::files::remove(&conn, &fx.state.files_dir, &b).unwrap();
        assert_eq!(find("alice", "has:file"), ["f1"]);
        assert_eq!(find("alice", "has:link"), ["l2", "l1", "f2"]);
        // A file id left behind without its row does not count either.
        conn.execute("DELETE FROM files", []).unwrap();
        assert_eq!(find("alice", "has:file"), Vec::<String>::new());
        // Deleted messages never match.
        conn.execute("UPDATE messages SET deleted = 1 WHERE msgid = 'l1'", [])
            .unwrap();
        assert_eq!(find("alice", "has:link"), ["l2", "f2"]);
    }

    #[tokio::test]
    async fn has_handler() {
        let fx = Fx::new();
        seed_has(&fx);
        let alice = fx.login("alice").await;
        let (s, b) = fx.get("/v1/search?q=has%3Apin", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["results"][0]["message"]["msgid"], "c1");
        assert_eq!(b["results"][0]["message"]["pinned"], true);
        assert_eq!(b["has_more"], false);
        let (_, b) = fx
            .get("/v1/search?q=has%3Alink+has%3Afile&limit=5", Some(&alice))
            .await;
        assert_eq!(b["results"].as_array().unwrap().len(), 1);
        assert_eq!(b["results"][0]["message"]["msgid"], "f2");
        assert!(b["results"][0]["message"]["file"].is_object());
        // `in:` is resolved by the handler.
        let (s, b) = fx
            .get("/v1/search?q=has%3Alink+in%3A%23lab", Some(&alice))
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        let ids: Vec<&str> = b["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["message"]["msgid"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["l1", "f2"]);
        for bad in ["/v1/search?q=has%3Anope", "/v1/search?q=x+has%3A"] {
            let (s, b) = fx.get(bad, Some(&alice)).await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{bad}");
            assert_eq!(b["error"], "bad search modifier");
        }
    }

    #[test]
    fn backfill_runs_once_over_existing_rows() {
        let fx = Fx::new();
        seed(&fx);
        let conn = fx.state.db.lock().unwrap();
        conn.execute_batch(
            "DROP TABLE messages_fts; DELETE FROM migrations WHERE name = 'search_backfill';",
        )
        .unwrap();
        migrate(&conn).unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM messages_fts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 4);
        migrate(&conn).unwrap();
        let again: i64 = conn
            .query_row("SELECT COUNT(*) FROM messages_fts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(again, 4);
    }

    #[tokio::test]
    async fn handler_shapes_and_errors() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let carol = fx.login("carol").await;
        let (s, b) = fx.get("/v1/search?q=build&limit=2", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["results"].as_array().unwrap().len(), 2);
        assert_eq!(b["results"][0]["conv"], "@bob");
        assert_eq!(b["results"][0]["message"]["text"], "secret build plan");
        assert_eq!(b["has_more"], true);
        let (_, b) = fx
            .get("/v1/search?q=build&limit=2&offset=2", Some(&alice))
            .await;
        assert_eq!(b["results"][0]["message"]["msgid"], "c0");
        assert_eq!(b["has_more"], false);

        let (s, b) = fx.get("/v1/search?q=in%3A%40bob", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["results"][0]["message"]["msgid"], "d1");
        let (_, b) = fx.get("/v1/search?q=secret", Some(&carol)).await;
        assert!(b["results"].as_array().unwrap().is_empty());
        let (s, _) = fx.get("/v1/search?q=build+in%3A%23ops", Some(&alice)).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        let (_, b) = fx.get("/v1/search?q=%21%21", Some(&alice)).await;
        assert_eq!(b, json!({"results": [], "has_more": false}));

        for bad in [
            "/v1/search",
            "/v1/search?q=",
            "/v1/search?q=on%3A2026-13-01",
            "/v1/search?q=in%3Anope",
            "/v1/search?q=x&offset=-3",
            "/v1/search?q=x&limit=z",
        ] {
            let (s, _) = fx.get(bad, Some(&alice)).await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{bad}");
        }
        let long = format!("/v1/search?q={}", "a".repeat(MAX_QUERY_LEN + 1));
        assert_eq!(fx.get(&long, Some(&alice)).await.0, StatusCode::BAD_REQUEST);
        assert_eq!(
            fx.get("/v1/search?q=x", None).await.0,
            StatusCode::UNAUTHORIZED
        );
    }
}
