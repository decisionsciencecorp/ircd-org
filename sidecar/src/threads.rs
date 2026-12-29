//! Threads index ("threads I follow"), follow choices, and per-thread read
//! markers.
//!
//! A thread is a top-level message (the root) with at least one reply; any
//! top-level message may be followed before it has replies.
//!
//! **Following.** By default an account follows a root when it wrote the
//! root, replied to it, was directly `@mentioned` in the root or a reply
//! (group and broadcast mentions do not count), or is a party of the 1:1 DM
//! the root is in. An explicit choice (`PUT` / `DELETE
//! /v1/threads/{root}/follow`, table `thread_follows`) wins over the
//! default, except that replying again after unfollowing removes the
//! unfollow, so the reply follows the thread again. Following marks the
//! replies so far read. A followed thread is listed only while the account
//! can still see its conversation. The same rule decides Activity `reply`
//! items and Web Push for replies ([`followers`]).
//!
//! Each account has one marker per thread: the `seq` of the last reply it
//! has read. The **effective** marker is the larger of
//!
//! - the stored marker (`POST /v1/threads/{root}/read`, `POST /v1/read/all`),
//! - the caller's own newest message in the thread (the root, or their
//!   latest reply).
//!
//! So with no stored marker, replies after the caller's own last
//! participation are unread, and replying to a thread reads it, the way
//! sending moves a conversation marker. Thread markers are independent of
//! conversation markers (replies never count in `/v1/unread`'s `unread`).

use anyhow::Result;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{caller, check_msgid, parse_limit, with_db, ApiError, ApiResult, Shared};
use crate::store::{self, Conv, Message};

/// Default threads per page.
pub const DEFAULT_THREADS: u32 = 20;
/// Most threads per page.
pub const MAX_THREADS: u32 = 100;
/// Newest replies shown with each thread.
pub const LATEST_REPLIES: u32 = 3;
/// Default and largest `limit` of `GET /v1/threads/following`.
pub const DEFAULT_FOLLOWING: u32 = 500;
pub const MAX_FOLLOWING: u32 = 1000;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS thread_reads (
    account TEXT NOT NULL,
    root TEXT NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (account, root)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS thread_follows (
    account TEXT NOT NULL,
    root TEXT NOT NULL,
    following INTEGER NOT NULL,
    PRIMARY KEY (account, root)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS thread_follows_root ON thread_follows (root);
CREATE TABLE IF NOT EXISTS thread_mentions (
    root TEXT NOT NULL,
    account TEXT NOT NULL,
    PRIMARY KEY (root, account)
) WITHOUT ROWID;
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    store::once(conn, "thread_mentions_backfill", backfill_mentions)?;
    Ok(())
}

/// Index direct mentions in messages stored before `thread_mentions`.
fn backfill_mentions(conn: &Connection) -> Result<()> {
    let mut stmt = conn.prepare(
        "SELECT msgid, conv, reply_to, text FROM messages
          WHERE deleted = 0 AND instr(text, '@') > 0 ORDER BY seq",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (msgid, conv, reply_to, text) in rows {
        if let Some(conv) = Conv::from_key(&conv) {
            record_mentions(conn, &conv, reply_to.as_deref().unwrap_or(&msgid), &text)?;
        }
    }
    Ok(())
}

/// Store the direct `@account` mentions of `text` (accounts that can see
/// `conv`; broadcast words in a channel are not accounts) under `root`.
fn record_mentions(conn: &Connection, conv: &Conv, root: &str, text: &str) -> Result<()> {
    let channel = matches!(conv, Conv::Channel(_));
    for name in crate::activity::mentions(text) {
        if channel && crate::activity::is_broadcast_word(&name) {
            continue;
        }
        if conv.visible_to(conn, &name)? {
            conn.execute(
                "INSERT OR IGNORE INTO thread_mentions (root, account) VALUES (?1, ?2)",
                params![root, name],
            )?;
        }
    }
    Ok(())
}

/// Ingest: a new message `msgid` in `conv` by `actor`, a reply when `root`
/// is set. Records its direct mentions for the follow rule, and a reply
/// clears the actor's unfollow of that thread.
pub fn on_message(
    conn: &Connection,
    conv: &Conv,
    msgid: &str,
    actor: &str,
    text: &str,
    root: Option<&str>,
) -> Result<()> {
    record_mentions(conn, conv, root.unwrap_or(msgid), text)?;
    if let Some(root) = root {
        conn.execute(
            "DELETE FROM thread_follows WHERE account = ?1 AND root = ?2 AND following = 0",
            params![actor.to_ascii_lowercase(), root],
        )?;
    }
    Ok(())
}

/// SQL value: whether the lowercased account at `?1` follows the root
/// aliased `m` (see the module docs). Never `NULL`.
const FOLLOWING_SQL: &str = "COALESCE((SELECT f.following FROM thread_follows f \
       WHERE f.account = ?1 AND f.root = m.msgid), \
     (COALESCE(lower(m.account), '') = ?1 OR COALESCE(m.dm_a, '') = ?1 \
      OR COALESCE(m.dm_b, '') = ?1 \
      OR EXISTS (SELECT 1 FROM messages x WHERE x.reply_to = m.msgid AND lower(x.account) = ?1) \
      OR EXISTS (SELECT 1 FROM thread_mentions tm WHERE tm.root = m.msgid AND tm.account = ?1)))";

/// Whether `me` follows the root `root` (any msgid; `false` when unknown).
/// Does not check visibility.
pub fn is_following(conn: &Connection, me: &str, root: &str) -> Result<bool> {
    Ok(conn
        .query_row(
            &format!("SELECT {FOLLOWING_SQL} FROM messages m WHERE m.msgid = ?2"),
            params![me.to_ascii_lowercase(), root],
            |r| r.get::<_, bool>(0),
        )
        .optional()?
        .unwrap_or(false))
}

/// Lowercased accounts that follow `root`, sorted. Visibility is not
/// checked: callers filter by who can see the conversation.
pub fn followers(conn: &Connection, root: &str) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT a FROM (
             SELECT lower(account) AS a FROM messages WHERE msgid = ?1 AND account IS NOT NULL
             UNION SELECT dm_a FROM messages WHERE msgid = ?1 AND dm_a IS NOT NULL
             UNION SELECT dm_b FROM messages WHERE msgid = ?1 AND dm_b IS NOT NULL
             UNION SELECT lower(account) FROM messages WHERE reply_to = ?1 AND account IS NOT NULL
             UNION SELECT account FROM thread_mentions WHERE root = ?1
             UNION SELECT account FROM thread_follows WHERE root = ?1 AND following = 1)
          WHERE a NOT IN (SELECT account FROM thread_follows WHERE root = ?1 AND following = 0)
          ORDER BY a",
    )?;
    let rows = stmt
        .query_map(params![root], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// One followed thread as listed by `GET /v1/threads`.
#[derive(Debug, Clone, Serialize)]
pub struct ThreadItem {
    /// `#channel` or `@peer`, as seen by the caller.
    pub conv: String,
    pub root: Message,
    pub reply_count: i64,
    /// Up to [`LATEST_REPLIES`] newest replies, oldest first.
    pub latest_replies: Vec<Message>,
    /// Root author, then repliers, in order of first message; no repeats.
    pub participants: Vec<String>,
    /// Not deleted replies from others after the effective marker.
    pub unread_count: i64,
    /// Newest reply at or before the effective marker, or `null`.
    pub last_read: Option<String>,
    /// The caller follows this thread (always `true` in `GET /v1/threads`).
    pub following: bool,
}

/// A page of followed threads, latest reply first.
#[derive(Debug, Clone, Serialize)]
pub struct ThreadsPage {
    pub threads: Vec<ThreadItem>,
    pub has_more: bool,
}

/// `me`'s effective marker in the thread rooted at `root` (see module docs).
pub fn marker(conn: &Connection, me: &str, root: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT MAX(
             COALESCE((SELECT seq FROM thread_reads WHERE account = ?1 AND root = ?2), 0),
             COALESCE((SELECT MAX(seq) FROM messages
                        WHERE (msgid = ?2 OR reply_to = ?2) AND lower(account) = ?1), 0))",
        params![me.to_ascii_lowercase(), root],
        |r| r.get(0),
    )?)
}

/// Move `me`'s stored marker of `root` forward to `seq` (never back).
fn advance(conn: &Connection, me: &str, root: &str, seq: i64) -> Result<()> {
    conn.execute(
        "INSERT INTO thread_reads (account, root, seq) VALUES (?1, ?2, ?3)
         ON CONFLICT (account, root) DO UPDATE SET seq = MAX(seq, excluded.seq)",
        params![me.to_ascii_lowercase(), root, seq],
    )?;
    Ok(())
}

/// Distinct authors of the root and its replies, first message first.
fn participants(conn: &Connection, root: &str) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT account FROM messages
          WHERE (msgid = ?1 OR reply_to = ?1) AND account IS NOT NULL ORDER BY seq",
    )?;
    let names = stmt
        .query_map(params![root], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut out: Vec<String> = Vec::new();
    for n in names {
        if !out.iter().any(|o| o.eq_ignore_ascii_case(&n)) {
            out.push(n);
        }
    }
    Ok(out)
}

/// Build the list item for a decorated, visible `root`.
fn item(conn: &Connection, me: &str, conv: &Conv, root: Message) -> Result<ThreadItem> {
    let me = me.to_ascii_lowercase();
    let mut latest = store::select_messages(
        conn,
        "WHERE reply_to = ?1 AND conv = ?2 ORDER BY seq DESC LIMIT ?3",
        params![root.msgid, root.conv, i64::from(LATEST_REPLIES)],
    )?;
    latest.reverse();
    for m in &mut latest {
        store::decorate(conn, m, &me)?;
    }
    let mark = marker(conn, &me, &root.msgid)?;
    let unread_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM messages
          WHERE reply_to = ?1 AND seq > ?2 AND deleted = 0
            AND (account IS NULL OR lower(account) <> ?3)",
        params![root.msgid, mark, me],
        |r| r.get(0),
    )?;
    let last_read: Option<String> = conn
        .query_row(
            "SELECT msgid FROM messages WHERE reply_to = ?1 AND seq <= ?2
              ORDER BY seq DESC LIMIT 1",
            params![root.msgid, mark],
            |r| r.get(0),
        )
        .optional()?;
    Ok(ThreadItem {
        conv: conv.label(&me),
        reply_count: root.reply_count,
        participants: participants(conn, &root.msgid)?,
        latest_replies: latest,
        unread_count,
        last_read,
        following: is_following(conn, &me, &root.msgid)?,
        root,
    })
}

/// Seq of the newest reply to `root`, `None` when it has no replies.
fn latest_reply_seq(conn: &Connection, root: &str) -> Result<Option<i64>> {
    Ok(conn.query_row(
        "SELECT MAX(seq) FROM messages WHERE reply_to = ?1",
        params![root],
        |r| r.get(0),
    )?)
}

/// Threads `me` follows and can see, latest reply first. `before` is the
/// root msgid of the last thread on the previous page. `None` when `before`
/// is not a visible thread.
pub fn list(
    conn: &Connection,
    me: &str,
    before: Option<&str>,
    limit: u32,
) -> Result<Option<ThreadsPage>> {
    let me = me.to_ascii_lowercase();
    let before_seq = match before {
        Some(id) => {
            let Some((_, m)) = store::visible_message(conn, &me, id)? else {
                return Ok(None);
            };
            if m.reply_to.is_some() {
                return Ok(None);
            }
            match latest_reply_seq(conn, id)? {
                Some(s) => s,
                None => return Ok(None),
            }
        }
        None => i64::MAX,
    };
    let tail = format!(
        "m JOIN (SELECT reply_to AS root, MAX(seq) AS latest FROM messages
                  WHERE reply_to IS NOT NULL GROUP BY reply_to) t ON t.root = m.msgid
          WHERE m.reply_to IS NULL AND t.latest < ?2 AND {vis} AND {FOLLOWING_SQL}
          ORDER BY t.latest DESC LIMIT ?3",
        vis = store::visible_sql("?1"),
    );
    let mut roots = store::select_messages(
        conn,
        &tail,
        params![me, before_seq, i64::from(limit) + 1],
    )?;
    let has_more = roots.len() > limit as usize;
    roots.truncate(limit as usize);
    let mut threads = Vec::with_capacity(roots.len());
    for mut root in roots {
        let Some(conv) = Conv::from_key(&root.conv) else {
            continue;
        };
        store::decorate(conn, &mut root, &me)?;
        threads.push(item(conn, &me, &conv, root)?);
    }
    Ok(Some(ThreadsPage { threads, has_more }))
}

/// `POST /v1/threads/{root}/read`: mark every reply to `root` read for
/// `me`. `None` when `root` is unknown, not visible, or itself a reply.
pub fn mark_read(conn: &Connection, me: &str, root: &str) -> Result<Option<ThreadItem>> {
    let Some((conv, m)) = store::visible_message(conn, me, root)? else {
        return Ok(None);
    };
    if m.reply_to.is_some() {
        return Ok(None);
    }
    let seq = latest_reply_seq(conn, root)?.unwrap_or(m.seq);
    advance(conn, me, root, seq)?;
    item(conn, me, &conv, m).map(Some)
}

/// Mark every thread `me` follows in conversation key `conv` read. Returns
/// how many thread markers were written. Does not check visibility.
pub fn mark_conv_read(conn: &Connection, me: &str, conv: &str) -> Result<usize> {
    let sql = format!(
        "INSERT INTO thread_reads (account, root, seq)
         SELECT ?1, t.root, t.latest
           FROM (SELECT reply_to AS root, MAX(seq) AS latest FROM messages
                  WHERE conv = ?2 AND reply_to IS NOT NULL GROUP BY reply_to) t
           JOIN messages m ON m.msgid = t.root
          WHERE {FOLLOWING_SQL}
         ON CONFLICT (account, root) DO UPDATE SET seq = MAX(seq, excluded.seq)"
    );
    Ok(conn.execute(&sql, params![me.to_ascii_lowercase(), conv])?)
}

/// `PUT` (`following = true`) or `DELETE /v1/threads/{root}/follow`: store
/// `me`'s explicit choice. Following also marks the replies so far read.
/// `None` when `root` is unknown, not visible, or itself a reply.
pub fn set_follow(
    conn: &Connection,
    me: &str,
    root: &str,
    following: bool,
) -> Result<Option<ThreadItem>> {
    let Some((conv, m)) = store::visible_message(conn, me, root)? else {
        return Ok(None);
    };
    if m.reply_to.is_some() {
        return Ok(None);
    }
    conn.execute(
        "INSERT INTO thread_follows (account, root, following) VALUES (?1, ?2, ?3)
         ON CONFLICT (account, root) DO UPDATE SET following = excluded.following",
        params![me.to_ascii_lowercase(), root, following],
    )?;
    if following {
        let seq = latest_reply_seq(conn, root)?.unwrap_or(m.seq);
        advance(conn, me, root, seq)?;
    }
    item(conn, me, &conv, m).map(Some)
}

/// `GET /v1/threads/following`: roots the caller follows, for live alerts.
#[derive(Debug, Clone, Serialize)]
pub struct Following {
    /// Visible followed roots that have replies or were followed
    /// explicitly, latest activity first.
    pub roots: Vec<String>,
    /// Visible roots the caller explicitly unfollowed, newest root first.
    pub unfollowed: Vec<String>,
    /// More followed roots than `limit` (the oldest were cut).
    pub has_more: bool,
}

/// [`Following`] for `me`, at most `limit` of each list.
pub fn following(conn: &Connection, me: &str, limit: u32) -> Result<Following> {
    let me = me.to_ascii_lowercase();
    let vis = store::visible_sql("?1");
    let mut stmt = conn.prepare(&format!(
        "WITH cand(root) AS (
             SELECT DISTINCT reply_to FROM messages WHERE reply_to IS NOT NULL
             UNION SELECT root FROM thread_follows WHERE account = ?1 AND following = 1)
         SELECT m.msgid,
                COALESCE((SELECT MAX(x.seq) FROM messages x WHERE x.reply_to = m.msgid), m.seq)
                    AS latest
           FROM cand JOIN messages m ON m.msgid = cand.root
          WHERE m.reply_to IS NULL AND {vis} AND {FOLLOWING_SQL}
          ORDER BY latest DESC LIMIT ?2"
    ))?;
    let mut roots = stmt
        .query_map(params![me, i64::from(limit) + 1], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let has_more = roots.len() > limit as usize;
    roots.truncate(limit as usize);
    let mut stmt = conn.prepare(&format!(
        "SELECT m.msgid FROM thread_follows f JOIN messages m ON m.msgid = f.root
          WHERE f.account = ?1 AND f.following = 0 AND {vis}
          ORDER BY m.seq DESC LIMIT ?2"
    ))?;
    let unfollowed = stmt
        .query_map(params![me, i64::from(limit)], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Following {
        roots,
        unfollowed,
        has_more,
    })
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/threads", get(list_route))
        // A fixed segment next to `GET /v1/threads/{msgid}` in `api`.
        .route("/v1/threads/following", get(following_route))
        // Same parameter name as `GET /v1/threads/{msgid}` in `api`.
        .route("/v1/threads/{msgid}/read", post(read_route))
        .route(
            "/v1/threads/{msgid}/follow",
            put(follow_route).delete(unfollow_route),
        )
}

#[derive(Deserialize)]
struct FollowingQuery {
    limit: Option<String>,
}

async fn following_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<FollowingQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let limit = parse_limit(q.limit.as_deref(), DEFAULT_FOLLOWING, MAX_FOLLOWING)?;
    let out = with_db(&st, move |c| following(c, &me, limit)).await?;
    Ok(Json(json!(out)))
}

async fn follow_change(st: Shared, headers: HeaderMap, msgid: String, on: bool) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    check_msgid(&msgid)?;
    let out = with_db(&st, move |c| set_follow(c, &me, &msgid, on))
        .await?
        .ok_or_else(ApiError::not_found)?;
    Ok(Json(json!(out)))
}

async fn follow_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(msgid): Path<String>,
) -> ApiResult<Json<Value>> {
    follow_change(st, headers, msgid, true).await
}

async fn unfollow_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(msgid): Path<String>,
) -> ApiResult<Json<Value>> {
    follow_change(st, headers, msgid, false).await
}

#[derive(Deserialize)]
struct ListQuery {
    before: Option<String>,
    limit: Option<String>,
}

async fn list_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let limit = parse_limit(q.limit.as_deref(), DEFAULT_THREADS, MAX_THREADS)?;
    let before = q.before.filter(|b| !b.is_empty());
    if let Some(b) = &before {
        check_msgid(b)?;
    }
    let page = with_db(&st, move |c| list(c, &me, before.as_deref(), limit))
        .await?
        .ok_or_else(ApiError::not_found)?;
    Ok(Json(json!(page)))
}

async fn read_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(msgid): Path<String>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    check_msgid(&msgid)?;
    let out = with_db(&st, move |c| mark_read(c, &me, &msgid))
        .await?
        .ok_or_else(ApiError::not_found)?;
    Ok(Json(json!(out)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};
    use axum::http::StatusCode;

    fn reply(id: &str, who: &str, target: &str, root: &str) -> Value {
        rec(id, "PRIVMSG", who, target, "re", json!({"+draft/reply": root}))
    }

    fn roots(b: &Value) -> Vec<String> {
        b["threads"]
            .as_array()
            .unwrap_or_else(|| panic!("no threads in {b}"))
            .iter()
            .map(|t| t["root"]["msgid"].as_str().unwrap().to_string())
            .collect()
    }

    fn find<'a>(b: &'a Value, root: &str) -> &'a Value {
        b["threads"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["root"]["msgid"] == root)
            .unwrap_or_else(|| panic!("{root} missing from {b}"))
    }

    fn ids(v: &Value) -> Vec<String> {
        v.as_array()
            .unwrap()
            .iter()
            .map(|m| m["msgid"].as_str().unwrap().to_string())
            .collect()
    }

    /// alice: r1 (root), r2 (replied), o1 (replied, #ops), d1 (DM party).
    /// bob: r1, r2, o1, d1. carol: r1 only.
    fn seed(fx: &Fx) {
        for who in ["alice", "bob", "carol"] {
            fx.feed(rec(&format!("j-{who}"), "JOIN", who, "#lab", "", json!({})));
        }
        fx.feed(rec("j-a2", "JOIN", "alice", "#ops", "", json!({})));
        fx.feed(rec("j-b2", "JOIN", "bob", "#ops", "", json!({})));
        fx.feed(rec("r1", "PRIVMSG", "alice", "#lab", "root one", json!({})));
        fx.feed(reply("a1", "bob", "#lab", "r1"));
        fx.feed(rec("r2", "PRIVMSG", "bob", "#lab", "root two", json!({})));
        fx.feed(reply("b1", "alice", "#lab", "r2"));
        fx.feed(reply("b2", "bob", "#lab", "r2"));
        fx.feed(reply("a2", "carol", "#lab", "r1"));
        fx.feed(rec("o1", "PRIVMSG", "bob", "#ops", "ops root", json!({})));
        fx.feed(reply("o2", "alice", "#ops", "o1"));
        fx.feed(rec("r3", "PRIVMSG", "carol", "#lab", "lonely", json!({})));
        fx.feed(rec("d1", "PRIVMSG", "bob", "alice", "dm root", json!({})));
        fx.feed(reply("d2", "bob", "alice", "d1"));
    }

    #[tokio::test]
    async fn followers_see_threads_and_bystanders_do_not() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;

        let (s, b) = fx.get("/v1/threads", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(roots(&b), ["d1", "o1", "r1", "r2"], "latest reply first");
        assert!(b["threads"].as_array().unwrap().iter().all(|t| t["following"] == true));
        assert_eq!(find(&b, "d1")["conv"], "@bob", "both sides of a DM follow");
        assert_eq!(find(&b, "d1")["unread_count"], 1);
        assert_eq!(b["has_more"], false);
        let r1 = find(&b, "r1");
        assert_eq!(r1["conv"], "#lab");
        assert_eq!(r1["reply_count"], 2);
        assert_eq!(r1["root"]["reply_count"], 2, "message shape is decorated");
        assert_eq!(ids(&r1["latest_replies"]), ["a1", "a2"]);
        assert_eq!(r1["participants"], json!(["alice", "bob", "carol"]));
        assert_eq!(r1["unread_count"], 2, "replies after alice's root");
        assert_eq!(r1["last_read"], Value::Null);
        assert_eq!(find(&b, "r2")["unread_count"], 1, "b2 after alice's b1");
        assert_eq!(find(&b, "r2")["last_read"], "b1");
        assert_eq!(find(&b, "o1")["unread_count"], 0, "her own reply is newest");

        let (_, b) = fx.get("/v1/threads", Some(&bob)).await;
        assert_eq!(roots(&b), ["d1", "o1", "r1", "r2"]);
        assert_eq!(find(&b, "d1")["conv"], "@alice");
        assert_eq!(find(&b, "r1")["unread_count"], 1, "a2 after bob's a1");
        assert_eq!(find(&b, "r2")["unread_count"], 0);
        assert_eq!(find(&b, "o1")["unread_count"], 1);

        // carol follows r1 only: not r2 (bystander), not r3 (no replies),
        // never #ops or the alice/bob DM.
        let (_, b) = fx.get("/v1/threads", Some(&carol)).await;
        assert_eq!(roots(&b), ["r1"]);
        assert_eq!(find(&b, "r1")["unread_count"], 0);
        assert!(!b.to_string().contains("ops root"));

        assert_eq!(fx.get("/v1/threads", None).await.0, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn pagination() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let carol = fx.login("carol").await;
        let (_, b) = fx.get("/v1/threads?limit=2", Some(&alice)).await;
        assert_eq!(roots(&b), ["d1", "o1"]);
        assert_eq!(b["has_more"], true);
        let (s, b) = fx.get("/v1/threads?limit=2&before=o1", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(roots(&b), ["r1", "r2"]);
        assert_eq!(b["has_more"], false);
        let (_, b) = fx.get("/v1/threads?limit=0", Some(&alice)).await;
        assert_eq!(roots(&b), ["d1"], "limit clamps to 1");
        let (_, b) = fx.get("/v1/threads?before=", Some(&alice)).await;
        assert_eq!(roots(&b).len(), 4, "empty cursor is no cursor");

        for (uri, who, want) in [
            ("/v1/threads?before=zz", &alice, StatusCode::NOT_FOUND),
            ("/v1/threads?before=a1", &alice, StatusCode::NOT_FOUND),
            ("/v1/threads?before=r3", &alice, StatusCode::NOT_FOUND),
            ("/v1/threads?before=o1", &carol, StatusCode::NOT_FOUND),
            ("/v1/threads?before=d1", &carol, StatusCode::NOT_FOUND),
            ("/v1/threads?limit=x", &alice, StatusCode::BAD_REQUEST),
        ] {
            assert_eq!(fx.get(uri, Some(who.as_str())).await.0, want, "{uri}");
        }
        let long = format!("/v1/threads?before={}", "a".repeat(300));
        assert_eq!(fx.get(&long, Some(&alice)).await.0, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn read_markers_clear_and_come_back() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;

        let (s, b) = fx.send("POST", "/v1/threads/r1/read", Some(&alice), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["root"]["msgid"], "r1");
        assert_eq!(b["unread_count"], 0);
        assert_eq!(b["last_read"], "a2");
        let (_, b) = fx.get("/v1/threads", Some(&alice)).await;
        assert_eq!(find(&b, "r1")["unread_count"], 0);
        assert_eq!(find(&b, "r2")["unread_count"], 1, "other threads untouched");
        // Marking twice is fine.
        let (s, _) = fx.send("POST", "/v1/threads/r1/read", Some(&alice), None).await;
        assert_eq!(s, StatusCode::OK);

        // A new reply from someone else is unread again; the order follows it.
        fx.feed(reply("a3", "carol", "#lab", "r1"));
        let (_, b) = fx.get("/v1/threads", Some(&alice)).await;
        assert_eq!(roots(&b), ["r1", "d1", "o1", "r2"]);
        assert_eq!(find(&b, "r1")["unread_count"], 1);
        assert_eq!(find(&b, "r1")["last_read"], "a2");
        assert_eq!(ids(&find(&b, "r1")["latest_replies"]), ["a1", "a2", "a3"]);
        // A deleted reply is not unread.
        fx.feed(reply("a4", "bob", "#lab", "r1"));
        fx.feed(rec("del", "TAGMSG", "bob", "#lab", "", json!({"+dsc/delete": "a4"})));
        let (_, b) = fx.get("/v1/threads", Some(&alice)).await;
        let r1 = find(&b, "r1");
        assert_eq!(r1["unread_count"], 1);
        assert_eq!(r1["reply_count"], 4);
        assert_eq!(ids(&r1["latest_replies"]), ["a2", "a3", "a4"], "newest three");
        // Replying reads the thread.
        fx.feed(reply("a5", "alice", "#lab", "r1"));
        let (_, b) = fx.get("/v1/threads", Some(&alice)).await;
        assert_eq!(find(&b, "r1")["unread_count"], 0);

        // alice's marker is hers alone.
        let (_, b) = fx.get("/v1/threads", Some(&bob)).await;
        assert_eq!(
            find(&b, "r1")["unread_count"],
            1,
            "a5 only: bob's own (deleted) a4 still marks where he took part"
        );

        // Any visible root can be marked, even one carol does not follow;
        // replies cannot.
        let (s, b) = fx.send("POST", "/v1/threads/r2/read", Some(&carol), None).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["unread_count"], 0);
        let (s, b) = fx.send("POST", "/v1/threads/r3/read", Some(&carol), None).await;
        assert_eq!(s, StatusCode::OK, "a root with no replies");
        assert_eq!(b["reply_count"], 0);
        assert_eq!(b["last_read"], Value::Null);
        for (root, who) in [("a1", &alice), ("zz", &alice), ("o1", &carol), ("d1", &carol)] {
            let uri = format!("/v1/threads/{root}/read");
            assert_eq!(
                fx.send("POST", &uri, Some(who.as_str()), None).await.0,
                StatusCode::NOT_FOUND,
                "{root}"
            );
        }
        let long = format!("/v1/threads/{}/read", "a".repeat(300));
        assert_eq!(
            fx.send("POST", &long, Some(&alice), None).await.0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            fx.send("POST", "/v1/threads/r1/read", None, None).await.0,
            StatusCode::UNAUTHORIZED
        );
        // GET /v1/threads/{msgid} still answers next to the new routes.
        let (s, b) = fx.get("/v1/threads/r1", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["parent"]["msgid"], "r1");
    }

    #[tokio::test]
    async fn invisible_conversations_drop_out() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        fx.feed(rec("p1", "PART", "alice", "#ops", "", json!({})));
        let (_, b) = fx.get("/v1/threads", Some(&alice)).await;
        assert_eq!(roots(&b), ["d1", "r1", "r2"], "o1 is gone after the PART");
        let (s, _) = fx.send("POST", "/v1/threads/o1/read", Some(&alice), None).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        assert_eq!(
            fx.get("/v1/threads?before=o1", Some(&alice)).await.0,
            StatusCode::NOT_FOUND
        );
        // Rejoining brings it back.
        fx.feed(rec("j9", "JOIN", "alice", "#ops", "", json!({})));
        let (_, b) = fx.get("/v1/threads", Some(&alice)).await;
        assert_eq!(roots(&b), ["d1", "o1", "r1", "r2"]);
    }

    #[tokio::test]
    async fn read_all_clears_followed_threads_for_the_caller_only() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let (s, b) = fx.send("POST", "/v1/read/all", Some(&alice), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["threads"], 4, "r1, r2, o1, d1");
        let (_, b) = fx.get("/v1/threads", Some(&alice)).await;
        assert!(
            b["threads"].as_array().unwrap().iter().all(|t| t["unread_count"] == 0),
            "{b}"
        );
        let (_, b) = fx.get("/v1/threads", Some(&bob)).await;
        assert_eq!(find(&b, "r1")["unread_count"], 1);
        assert_eq!(find(&b, "o1")["unread_count"], 1);
    }


    fn following_ids(b: &Value, key: &str) -> Vec<String> {
        b[key]
            .as_array()
            .unwrap_or_else(|| panic!("no {key} in {b}"))
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect()
    }

    #[tokio::test]
    async fn follow_and_unfollow() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let carol = fx.login("carol").await;

        // carol follows r2 (a bystander until now): earlier replies are read.
        let (s, b) = fx.send("PUT", "/v1/threads/r2/follow", Some(&carol), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!((b["following"].as_bool(), b["unread_count"].as_i64()), (Some(true), Some(0)));
        let (_, b) = fx.get("/v1/threads", Some(&carol)).await;
        assert_eq!(roots(&b), ["r1", "r2"]);
        let (_, b) = fx.get("/v1/threads/r2", Some(&carol)).await;
        assert_eq!(b["following"], true);
        // A reply in r2 is now unread for her.
        fx.feed(reply("b3", "bob", "#lab", "r2"));
        let (_, b) = fx.get("/v1/threads", Some(&carol)).await;
        assert_eq!(find(&b, "r2")["unread_count"], 1);

        // A root with no replies may be followed; it is not a thread yet.
        let (s, b) = fx.send("PUT", "/v1/threads/r3/follow", Some(&alice), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["reply_count"], 0);
        let (_, b) = fx.get("/v1/threads/following", Some(&alice)).await;
        assert!(following_ids(&b, "roots").contains(&"r3".to_string()), "{b}");
        let (_, b) = fx.get("/v1/threads", Some(&alice)).await;
        assert!(!roots(&b).contains(&"r3".to_string()), "no replies, not listed");

        // alice unfollows r1, her own root: an explicit choice wins.
        let (s, b) = fx.send("DELETE", "/v1/threads/r1/follow", Some(&alice), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["following"], false);
        let (_, b) = fx.get("/v1/threads", Some(&alice)).await;
        assert_eq!(roots(&b), ["r2", "d1", "o1"], "b3 made r2 the latest");
        let (_, b) = fx.get("/v1/threads/r1", Some(&alice)).await;
        assert_eq!(b["following"], false);
        let (_, b) = fx.get("/v1/threads/a1", Some(&alice)).await;
        assert_eq!(b["following"], false, "a reply reports its thread's state");
        let (_, b) = fx.get("/v1/threads/following", Some(&alice)).await;
        assert_eq!(following_ids(&b, "unfollowed"), ["r1"]);
        assert!(!following_ids(&b, "roots").contains(&"r1".to_string()));
        // Someone else's reply does not change that; her own reply does.
        fx.feed(reply("a6", "bob", "#lab", "r1"));
        assert!(!is_following(&fx.state.db.lock().unwrap(), "alice", "r1").unwrap());
        fx.feed(reply("a7", "alice", "#lab", "r1"));
        let (_, b) = fx.get("/v1/threads/r1", Some(&alice)).await;
        assert_eq!(b["following"], true, "replying again re-follows");
        let (_, b) = fx.get("/v1/threads/following", Some(&alice)).await;
        assert!(following_ids(&b, "unfollowed").is_empty());
        assert_eq!(following_ids(&b, "roots")[0], "r1", "latest activity first");

        // Errors: replies, unknown, invisible, unauthenticated, bad ids.
        for (root, who) in [("a1", &alice), ("zz", &alice), ("o1", &carol), ("d1", &carol)] {
            for method in ["PUT", "DELETE"] {
                let uri = format!("/v1/threads/{root}/follow");
                assert_eq!(
                    fx.send(method, &uri, Some(who.as_str()), None).await.0,
                    StatusCode::NOT_FOUND,
                    "{method} {root}"
                );
            }
        }
        assert_eq!(
            fx.send("PUT", "/v1/threads/r1/follow", None, None).await.0,
            StatusCode::UNAUTHORIZED
        );
        let long = format!("/v1/threads/{}/follow", "a".repeat(300));
        assert_eq!(fx.send("PUT", &long, Some(&alice), None).await.0, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn mentions_follow_and_following_is_bounded() {
        let fx = Fx::new();
        seed(&fx);
        let carol = fx.login("carol").await;
        // A direct mention in a reply makes carol follow r2; a broadcast
        // does not make anyone follow o1.
        fx.feed(rec("b4", "PRIVMSG", "alice", "#lab", "cc @carol", json!({"+draft/reply": "r2"})));
        fx.feed(rec("r4", "PRIVMSG", "bob", "#lab", "@carol root", json!({})));
        fx.feed(rec("r5", "PRIVMSG", "bob", "#lab", "@channel root", json!({})));
        fx.feed(reply("r5a", "alice", "#lab", "r5"));
        let (_, b) = fx.get("/v1/threads", Some(&carol)).await;
        assert_eq!(roots(&b), ["r2", "r1"]);
        let (s, b) = fx.get("/v1/threads/following", Some(&carol)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(following_ids(&b, "roots"), ["r2", "r1"], "r4 has no replies yet");
        assert_eq!(b["has_more"], false);
        fx.feed(reply("r4a", "alice", "#lab", "r4"));
        let (_, b) = fx.get("/v1/threads/following?limit=1", Some(&carol)).await;
        assert_eq!(following_ids(&b, "roots"), ["r4"], "mentioned in the root");
        assert_eq!(b["has_more"], true);
        assert_eq!(
            fx.get("/v1/threads/following?limit=x", Some(&carol)).await.0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(fx.get("/v1/threads/following", None).await.0, StatusCode::UNAUTHORIZED);

        let conn = fx.state.db.lock().unwrap();
        assert_eq!(followers(&conn, "r2").unwrap(), ["alice", "bob", "carol"]);
        assert_eq!(followers(&conn, "r5").unwrap(), ["alice", "bob"], "broadcasts do not follow");
        assert_eq!(followers(&conn, "d1").unwrap(), ["alice", "bob"]);
        assert!(followers(&conn, "zz").unwrap().is_empty());
        assert!(!is_following(&conn, "carol", "zz").unwrap());
        // The mention index can be rebuilt from stored messages.
        conn.execute("DELETE FROM thread_mentions", []).unwrap();
        backfill_mentions(&conn).unwrap();
        assert_eq!(followers(&conn, "r4").unwrap(), ["alice", "bob", "carol"]);
    }
    #[test]
    fn markers_and_helpers() {
        let fx = Fx::new();
        seed(&fx);
        let conn = fx.state.db.lock().unwrap();
        let seq = |id: &str| store::message_ref(&conn, id).unwrap().unwrap().seq;
        assert_eq!(marker(&conn, "Alice", "r1").unwrap(), seq("r1"));
        assert_eq!(marker(&conn, "bob", "r1").unwrap(), seq("a1"));
        assert_eq!(marker(&conn, "carol", "r2").unwrap(), 0, "never involved");
        advance(&conn, "carol", "r2", seq("b2")).unwrap();
        advance(&conn, "CAROL", "r2", seq("b1")).unwrap();
        assert_eq!(marker(&conn, "carol", "r2").unwrap(), seq("b2"), "never back");
        assert_eq!(participants(&conn, "r2").unwrap(), ["bob", "alice"]);
        assert!(participants(&conn, "zz").unwrap().is_empty());
        assert_eq!(latest_reply_seq(&conn, "r3").unwrap(), None);
        assert_eq!(mark_conv_read(&conn, "carol", &Conv::channel("#lab").key()).unwrap(), 1);
        assert_eq!(marker(&conn, "carol", "r1").unwrap(), seq("a2"));
        // A root whose conversation key no longer parses is skipped.
        conn.execute("UPDATE messages SET conv = 'd:nosep' WHERE msgid = 'd1'", [])
            .unwrap();
        let page = list(&conn, "bob", None, 10).unwrap().unwrap();
        assert_eq!(page.threads.len(), 3, "d1 skipped: {page:?}");
        migrate(&conn).unwrap();
    }
}
