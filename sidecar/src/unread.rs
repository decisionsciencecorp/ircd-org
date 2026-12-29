//! Read markers and unread counts.
//!
//! A marker is the `seq` of the last message an account has read in one
//! conversation. Messages with a larger `seq` are unread. Markers move
//! forward when the account sends a message or calls `POST /v1/read`, and
//! back with `POST /v1/unread`. A first `JOIN` of a channel starts the
//! marker at the newest message, so old history is not unread.
//!
//! `GET /v1/unreads/feed` lists the messages behind the counts, grouped by
//! conversation; `POST /v1/read/all` moves every visible marker (and every
//! followed thread's marker, see `threads`) to the newest message.

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{
    caller, check_msgid, json_body, parse_conv, parse_limit, with_db, ApiError, ApiResult, Shared,
};
use crate::store::{self, Conv};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS read_markers (
    account TEXT NOT NULL,
    conv TEXT NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (account, conv)
) WITHOUT ROWID;
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    // Accounts that were already members or DM parties start fully read.
    store::once(conn, "unread_backfill", |c| {
        c.execute_batch(
            "INSERT OR IGNORE INTO read_markers (account, conv, seq)
                SELECT mb.account, 'c:' || mb.channel,
                       COALESCE((SELECT MAX(seq) FROM messages WHERE conv = 'c:' || mb.channel), 0)
                  FROM members mb;
             INSERT OR IGNORE INTO read_markers (account, conv, seq)
                SELECT dm_a, conv, MAX(seq) FROM messages WHERE dm_a IS NOT NULL GROUP BY conv;
             INSERT OR IGNORE INTO read_markers (account, conv, seq)
                SELECT dm_b, conv, MAX(seq) FROM messages WHERE dm_b IS NOT NULL GROUP BY conv;",
        )?;
        Ok(())
    })?;
    Ok(())
}

fn newest_seq(conn: &Connection, conv: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT COALESCE(MAX(seq), 0) FROM messages WHERE conv = ?1",
        params![conv],
        |r| r.get(0),
    )?)
}

/// Ingest: on `account`'s first JOIN of `channel`, mark everything read.
/// Later JOINs keep the existing marker.
pub fn on_join(conn: &Connection, channel: &str, account: &str) -> Result<()> {
    let conv = Conv::channel(channel).key();
    let seq = newest_seq(conn, &conv)?;
    conn.execute(
        "INSERT OR IGNORE INTO read_markers (account, conv, seq) VALUES (?1, ?2, ?3)",
        params![account.to_ascii_lowercase(), conv, seq],
    )?;
    Ok(())
}

/// Move `account`'s marker in `conv` forward to `seq` (never back).
pub fn advance(conn: &Connection, account: &str, conv: &str, seq: i64) -> Result<()> {
    conn.execute(
        "INSERT INTO read_markers (account, conv, seq) VALUES (?1, ?2, ?3)
         ON CONFLICT (account, conv) DO UPDATE SET seq = MAX(seq, excluded.seq)",
        params![account.to_ascii_lowercase(), conv, seq],
    )?;
    Ok(())
}

/// Set `account`'s marker in `conv` to exactly `seq`.
pub fn set(conn: &Connection, account: &str, conv: &str, seq: i64) -> Result<()> {
    conn.execute(
        "INSERT INTO read_markers (account, conv, seq) VALUES (?1, ?2, ?3)
         ON CONFLICT (account, conv) DO UPDATE SET seq = excluded.seq",
        params![account.to_ascii_lowercase(), conv, seq],
    )?;
    Ok(())
}

/// `account`'s marker in `conv`; 0 (nothing read) when there is none.
pub fn marker(conn: &Connection, account: &str, conv: &str) -> Result<i64> {
    Ok(conn
        .query_row(
            "SELECT seq FROM read_markers WHERE account = ?1 AND conv = ?2",
            params![account.to_ascii_lowercase(), conv],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0))
}

/// Unread state of one conversation for one account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConvUnread {
    pub conv: String,
    /// Top-level messages (and thread replies also sent to the
    /// conversation) from other people after the marker.
    pub unread: i64,
    /// Messages after the marker that mention the account (Activity
    /// `mention` or `keyword`).
    pub mentions: i64,
    /// Newest message at or before the marker, or `null`.
    pub last_read: Option<String>,
    /// The account muted this conversation (`PUT /v1/mutes/{conv}`).
    pub muted: bool,
    /// With `muted`: mentions still notify (see `prefs`). `false` when not muted.
    pub mute_mentions: bool,
}

/// Unread counts of `conv` for `me`. Does not check visibility.
pub fn summary(conn: &Connection, me: &str, conv: &Conv) -> Result<ConvUnread> {
    let key = conv.key();
    let me_key = me.to_ascii_lowercase();
    let mark = marker(conn, &me_key, &key)?;
    let unread: i64 = conn.query_row(
        "SELECT COUNT(*) FROM messages
          WHERE conv = ?1 AND seq > ?2 AND (reply_to IS NULL OR broadcast = 1) AND deleted = 0
            AND (account IS NULL OR lower(account) <> ?3)",
        params![key, mark, me_key],
        |r| r.get(0),
    )?;
    let mentions: i64 = conn.query_row(
        "SELECT COUNT(*) FROM activity a JOIN messages m ON m.msgid = a.msgid
          WHERE a.account = ?1 AND a.kind IN ('mention', 'keyword') AND a.conv = ?2
            AND m.seq > ?3 AND m.deleted = 0",
        params![me_key, key, mark],
        |r| r.get(0),
    )?;
    let last_read: Option<String> = conn
        .query_row(
            "SELECT msgid FROM messages WHERE conv = ?1 AND seq <= ?2
              ORDER BY seq DESC LIMIT 1",
            params![key, mark],
            |r| r.get(0),
        )
        .optional()?;
    let mute = crate::prefs::mute_state(conn, &me_key, &key)?;
    Ok(ConvUnread {
        conv: conv.label(&me_key),
        unread,
        mentions,
        last_read,
        muted: mute.is_some(),
        mute_mentions: mute.unwrap_or(false),
    })
}

/// Every conversation `me` can see: channels it belongs to (by name), then
/// every DM (newest first).
fn visible_convs(conn: &Connection, me_key: &str) -> Result<Vec<Conv>> {
    let mut convs: Vec<Conv> = store::channels_of(conn, me_key)?
        .into_iter()
        .map(Conv::Channel)
        .collect();
    let mut stmt = conn.prepare(
        "SELECT conv FROM messages WHERE dm_a = ?1 OR dm_b = ?1
          GROUP BY conv ORDER BY MAX(seq) DESC",
    )?;
    let dms = stmt
        .query_map(params![me_key], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    convs.extend(dms.iter().filter_map(|k| Conv::from_key(k)));
    Ok(convs)
}

/// Every channel `me` belongs to (by name), then every DM (newest first).
/// The route passes a read transaction so every count is from one snapshot.
pub fn list(conn: &Connection, me: &str) -> Result<Vec<ConvUnread>> {
    let me_key = me.to_ascii_lowercase();
    let convs = visible_convs(conn, &me_key)?;
    convs.iter().map(|c| summary(conn, &me_key, c)).collect()
}

/// Default and largest `limit_per_conv` of `GET /v1/unreads/feed`.
pub const DEFAULT_FEED_PER_CONV: u32 = 50;
pub const MAX_FEED_PER_CONV: u32 = 200;

/// One conversation of the unread feed: its `GET /v1/unread` entry plus
/// the messages behind the counts.
#[derive(Debug, Clone, Serialize)]
pub struct FeedConv {
    #[serde(flatten)]
    pub summary: ConvUnread,
    /// The newest `limit_per_conv` feed messages, oldest first.
    pub messages: Vec<store::Message>,
    /// More feed messages precede `messages`.
    pub has_more: bool,
    #[serde(skip)]
    newest: i64,
}

/// `GET /v1/unreads/feed`: every visible conversation with `unread` or
/// `mentions` above zero, newest feed message first. Muted conversations
/// are left out unless `include_muted`. A conversation's messages are the
/// ones its counts are made of: top-level messages from others after the
/// marker, plus replies after the marker that mention `me` (or match a
/// keyword); never deleted.
pub fn feed(
    conn: &Connection,
    me: &str,
    include_muted: bool,
    per_conv: u32,
) -> Result<Vec<FeedConv>> {
    let me_key = me.to_ascii_lowercase();
    let mut out = Vec::new();
    for conv in visible_convs(conn, &me_key)? {
        let s = summary(conn, &me_key, &conv)?;
        if (s.muted && !include_muted) || (s.unread == 0 && s.mentions == 0) {
            continue;
        }
        let key = conv.key();
        let mark = marker(conn, &me_key, &key)?;
        let mut messages = store::select_messages(
            conn,
            "WHERE conv = ?1 AND seq > ?2 AND deleted = 0
               AND (((reply_to IS NULL OR broadcast = 1)
                     AND (account IS NULL OR lower(account) <> ?3))
                    OR msgid IN (SELECT msgid FROM activity
                                  WHERE account = ?3 AND kind IN ('mention', 'keyword')
                                    AND conv = ?1))
             ORDER BY seq DESC LIMIT ?4",
            params![key, mark, me_key, i64::from(per_conv) + 1],
        )?;
        let has_more = messages.len() > per_conv as usize;
        messages.truncate(per_conv as usize);
        messages.reverse();
        for m in &mut messages {
            store::decorate(conn, m, &me_key)?;
        }
        let newest = messages.last().map_or(0, |m| m.seq);
        out.push(FeedConv {
            summary: s,
            messages,
            has_more,
            newest,
        });
    }
    out.sort_by(|a, b| b.newest.cmp(&a.newest));
    Ok(out)
}

/// `POST /v1/read/all`: move `me`'s marker to the newest message in every
/// conversation it can see, and mark every thread it follows there read
/// (`threads`). Returns `(conversations, threads)` marked.
pub fn read_all(conn: &Connection, me: &str) -> Result<(usize, usize)> {
    let me_key = me.to_ascii_lowercase();
    let tx = conn.unchecked_transaction()?;
    let convs = visible_convs(&tx, &me_key)?;
    let mut threads = 0;
    for conv in &convs {
        let key = conv.key();
        let seq = newest_seq(&tx, &key)?;
        advance(&tx, &me_key, &key, seq)?;
        threads += crate::threads::mark_conv_read(&tx, &me_key, &key)?;
    }
    tx.commit()?;
    Ok((convs.len(), threads))
}

/// `POST /v1/read`: move the marker forward to `msgid`, or to the newest
/// message. `None` if `msgid` is not in `conv`.
pub fn mark_read(
    conn: &Connection,
    me: &str,
    conv: &Conv,
    msgid: Option<&str>,
) -> Result<Option<ConvUnread>> {
    let key = conv.key();
    let seq = match msgid {
        Some(id) => match store::seq_in_conv(conn, id, &key)? {
            Some(s) => s,
            None => return Ok(None),
        },
        None => newest_seq(conn, &key)?,
    };
    advance(conn, me, &key, seq)?;
    summary(conn, me, conv).map(Some)
}

/// `POST /v1/unread`: put the marker just before `msgid`. `None` if
/// `msgid` is not in `conv`.
pub fn mark_unread(
    conn: &Connection,
    me: &str,
    conv: &Conv,
    msgid: &str,
) -> Result<Option<ConvUnread>> {
    let key = conv.key();
    let Some(seq) = store::seq_in_conv(conn, msgid, &key)? else {
        return Ok(None);
    };
    set(conn, me, &key, seq - 1)?;
    summary(conn, me, conv).map(Some)
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/unread", get(get_unread).post(post_unread))
        .route("/v1/read", post(post_read))
        .route("/v1/read/all", post(post_read_all))
        .route("/v1/unreads/feed", get(get_feed))
}

#[derive(Deserialize)]
struct FeedQuery {
    include_muted: Option<String>,
    limit_per_conv: Option<String>,
}

async fn get_feed(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<FeedQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let per_conv = parse_limit(
        q.limit_per_conv.as_deref(),
        DEFAULT_FEED_PER_CONV,
        MAX_FEED_PER_CONV,
    )?;
    let include_muted = crate::messages::truthy(q.include_muted.as_deref());
    let convs = with_db(&st, move |c| {
        let tx = c.unchecked_transaction()?;
        feed(&tx, &me, include_muted, per_conv)
    })
    .await?;
    let unread: i64 = convs.iter().map(|c| c.summary.unread).sum();
    let mentions: i64 = convs.iter().map(|c| c.summary.mentions).sum();
    Ok(Json(json!({
        "conversations": convs,
        "unread": unread,
        "mentions": mentions,
    })))
}

async fn post_read_all(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let (convs, threads) = with_db(&st, move |c| read_all(c, &me)).await?;
    Ok(Json(json!({ "conversations": convs, "threads": threads })))
}

#[derive(Deserialize)]
struct MarkBody {
    conv: Option<String>,
    msgid: Option<String>,
}

async fn get_unread(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let convs = with_db(&st, move |c| {
        let tx = c.unchecked_transaction()?;
        list(&tx, &me)
    }).await?;
    Ok(Json(json!({ "conversations": convs })))
}

/// Parse a mark body into a conversation and optional msgid.
fn mark_target(body: &[u8], me: &str) -> ApiResult<(Conv, Option<String>)> {
    let b: MarkBody = json_body(body)?;
    let conv = parse_conv(b.conv.as_deref(), me)?;
    let msgid = b.msgid.filter(|m| !m.is_empty());
    if let Some(m) = &msgid {
        check_msgid(m)?;
    }
    Ok((conv, msgid))
}

async fn post_read(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let (conv, msgid) = mark_target(&body, &me)?;
    let out = with_db(&st, move |c| {
        if !conv.visible_to(c, &me)? {
            return Ok(None);
        }
        mark_read(c, &me, &conv, msgid.as_deref())
    })
    .await?
    .ok_or_else(ApiError::not_found)?;
    Ok(Json(json!(out)))
}

async fn post_unread(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let (conv, msgid) = mark_target(&body, &me)?;
    let msgid = msgid.ok_or_else(|| ApiError::bad_request("missing msgid"))?;
    let out = with_db(&st, move |c| {
        if !conv.visible_to(c, &me)? {
            return Ok(None);
        }
        mark_unread(c, &me, &conv, &msgid)
    })
    .await?
    .ok_or_else(ApiError::not_found)?;
    Ok(Json(json!(out)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};
    use axum::body::Body;
    use axum::http::StatusCode;

    fn find<'a>(b: &'a Value, conv: &str) -> &'a Value {
        b["conversations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["conv"] == conv)
            .unwrap_or_else(|| panic!("{conv} missing from {b}"))
    }

    #[test]
    fn markers_move_and_count() {
        let fx = Fx::new();
        fx.feed(rec(
            "c0",
            "PRIVMSG",
            "bob",
            "#lab",
            "before alice joined",
            json!({}),
        ));
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec("c1", "PRIVMSG", "bob", "#lab", "hi @alice", json!({})));
        fx.feed(rec(
            "c2",
            "PRIVMSG",
            "bob",
            "#lab",
            "reply",
            json!({"+draft/reply": "c1"}),
        ));
        fx.feed(rec("c3", "PRIVMSG", "bob", "#lab", "more", json!({})));
        let conn = fx.state.db.lock().unwrap();
        let lab = Conv::channel("#lab");
        let s = summary(&conn, "alice", &lab).unwrap();
        assert_eq!(
            s.unread, 2,
            "c1 and c3; c0 predates the join, c2 is a reply"
        );
        assert_eq!(s.mentions, 1);
        assert_eq!(s.last_read.as_deref(), Some("c0"));
        assert_eq!(s.conv, "#lab");
        let s = summary(&conn, "bob", &lab).unwrap();
        assert_eq!((s.unread, s.mentions), (0, 0), "own messages are read");
        assert_eq!(s.last_read.as_deref(), Some("c3"));

        let s = mark_read(&conn, "alice", &lab, Some("c1"))
            .unwrap()
            .unwrap();
        assert_eq!((s.unread, s.mentions), (1, 0));
        // Never backwards.
        let s = mark_read(&conn, "alice", &lab, Some("c0"))
            .unwrap()
            .unwrap();
        assert_eq!(s.last_read.as_deref(), Some("c1"));
        let s = mark_unread(&conn, "alice", &lab, "c1").unwrap().unwrap();
        assert_eq!((s.unread, s.mentions), (2, 1));
        assert_eq!(s.last_read.as_deref(), Some("c0"));
        let s = mark_read(&conn, "alice", &lab, None).unwrap().unwrap();
        assert_eq!(s.unread, 0);
        assert!(mark_read(&conn, "alice", &lab, Some("zz"))
            .unwrap()
            .is_none());
        assert!(mark_unread(&conn, "alice", &lab, "zz").unwrap().is_none());

        // A later JOIN keeps the marker.
        mark_unread(&conn, "alice", &lab, "c3").unwrap();
        on_join(&conn, "#LAB", "Alice").unwrap();
        assert_eq!(summary(&conn, "alice", &lab).unwrap().unread, 1);
        assert_eq!(marker(&conn, "carol", &lab.key()).unwrap(), 0);
    }

    #[test]
    fn broadcast_replies_count_as_top_level() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec("c1", "PRIVMSG", "alice", "#lab", "root", json!({})));
        fx.feed(rec("c2", "PRIVMSG", "bob", "#lab", "quiet", json!({"+draft/reply": "c1"})));
        fx.feed(rec(
            "c3",
            "PRIVMSG",
            "bob",
            "#lab",
            "loud",
            json!({"+draft/reply": "c1", "+dsc/broadcast": ""}),
        ));
        let conn = fx.state.db.lock().unwrap();
        let s = summary(&conn, "alice", &Conv::channel("#lab")).unwrap();
        assert_eq!(s.unread, 1, "only the broadcast reply");
        let f = feed(&conn, "alice", false, 50).unwrap();
        let ids: Vec<&str> = f[0].messages.iter().map(|m| m.msgid.as_str()).collect();
        assert_eq!(ids, ["c3"]);
        assert!(f[0].messages[0].broadcast);
    }

    #[test]
    fn backfill_marks_existing_history_read_once() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("c1", "PRIVMSG", "bob", "#lab", "x", json!({})));
        fx.feed(rec("d1", "PRIVMSG", "bob", "alice", "x", json!({})));
        let conn = fx.state.db.lock().unwrap();
        conn.execute_batch(
            "DELETE FROM read_markers; DELETE FROM migrations WHERE name = 'unread_backfill';",
        )
        .unwrap();
        migrate(&conn).unwrap();
        let all = list(&conn, "alice").unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|c| c.unread == 0), "{all:?}");
        conn.execute_batch("DELETE FROM read_markers").unwrap();
        migrate(&conn).unwrap();
        assert_eq!(list(&conn, "alice").unwrap()[1].unread, 1, "ran only once");
    }

    #[tokio::test]
    async fn unread_routes() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec("c1", "PRIVMSG", "bob", "#lab", "one", json!({})));
        fx.feed(rec("c2", "PRIVMSG", "bob", "#lab", "two @alice", json!({})));
        fx.feed(rec("d1", "PRIVMSG", "bob", "alice", "psst", json!({})));
        fx.feed(rec(
            "x1",
            "PRIVMSG",
            "carol",
            "bob",
            "not for alice",
            json!({}),
        ));
        let alice = fx.login("alice").await;
        let carol = fx.login("carol").await;

        let (s, b) = fx.get("/v1/unread", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["conversations"].as_array().unwrap().len(), 2);
        assert_eq!(
            find(&b, "#lab"),
            &json!({"conv": "#lab", "unread": 2, "mentions": 1, "last_read": null,
                    "muted": false, "mute_mentions": false})
        );
        assert_eq!(find(&b, "@bob")["unread"], 1);

        let (s, b) = fx
            .send(
                "POST",
                "/v1/read",
                Some(&alice),
                Some(json!({"conv": "#lab", "msgid": "c1"})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["unread"], 1);
        assert_eq!(b["last_read"], "c1");
        let (_, b) = fx
            .send(
                "POST",
                "/v1/read",
                Some(&alice),
                Some(json!({"conv": "@bob"})),
            )
            .await;
        assert_eq!(b["unread"], 0);
        let (s, b) = fx
            .send(
                "POST",
                "/v1/unread",
                Some(&alice),
                Some(json!({"conv": "#lab", "msgid": "c1"})),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(
            (b["unread"].as_i64(), b["last_read"].is_null()),
            (Some(2), true)
        );

        // Errors.
        for (uri, body, want) in [
            (
                "/v1/read",
                json!({"conv": "#lab", "msgid": "d1"}),
                StatusCode::NOT_FOUND,
            ),
            ("/v1/read", json!({"conv": "#ops"}), StatusCode::NOT_FOUND),
            ("/v1/read", json!({"conv": "lab"}), StatusCode::BAD_REQUEST),
            ("/v1/read", json!({}), StatusCode::BAD_REQUEST),
            (
                "/v1/unread",
                json!({"conv": "#lab"}),
                StatusCode::BAD_REQUEST,
            ),
            (
                "/v1/unread",
                json!({"conv": "#ops", "msgid": "c1"}),
                StatusCode::NOT_FOUND,
            ),
        ] {
            let (s, _) = fx.send("POST", uri, Some(&alice), Some(body.clone())).await;
            assert_eq!(s, want, "{uri} {body}");
        }
        let (s, _) = fx
            .request("POST", "/v1/read", Some(&alice), Body::from("{"))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let (s, _) = fx
            .send(
                "POST",
                "/v1/read",
                Some(&carol),
                Some(json!({"conv": "#lab"})),
            )
            .await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        assert_eq!(fx.get("/v1/unread", None).await.0, StatusCode::UNAUTHORIZED);

        // Sending your own message advances your marker.
        fx.feed(rec(
            "c3",
            "PRIVMSG",
            "alice",
            "#lab",
            "caught up",
            json!({}),
        ));
        let (_, b) = fx.get("/v1/unread", Some(&alice)).await;
        assert_eq!(find(&b, "#lab")["unread"], 0);
        assert_eq!(find(&b, "#lab")["last_read"], "c3");
    }

    #[test]
    fn unread_rows_carry_mute_flags() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec("c1", "PRIVMSG", "bob", "#lab", "hi @alice", json!({})));
        let conn = fx.state.db.lock().unwrap();
        let lab = Conv::channel("#lab");
        let s = summary(&conn, "alice", &lab).unwrap();
        assert!(!s.muted && !s.mute_mentions);
        crate::prefs::set_mute(&conn, "alice", &lab, false).unwrap();
        let s = summary(&conn, "alice", &lab).unwrap();
        assert!(s.muted && !s.mute_mentions);
        assert_eq!((s.unread, s.mentions), (1, 1), "counts are unchanged by a mute");
        crate::prefs::set_mute(&conn, "alice", &lab, true).unwrap();
        let s = list(&conn, "alice").unwrap();
        assert!(s[0].muted && s[0].mute_mentions);
        assert!(!summary(&conn, "bob", &lab).unwrap().muted, "bob is unaffected");
        crate::prefs::unmute(&conn, "alice", &lab).unwrap();
        assert!(!summary(&conn, "alice", &lab).unwrap().muted);
    }

    fn ids(v: &Value) -> Vec<String> {
        v.as_array()
            .unwrap()
            .iter()
            .map(|m| m["msgid"].as_str().unwrap().to_string())
            .collect()
    }

    fn convs(b: &Value) -> Vec<String> {
        b["conversations"]
            .as_array()
            .unwrap_or_else(|| panic!("no conversations in {b}"))
            .iter()
            .map(|c| c["conv"].as_str().unwrap().to_string())
            .collect()
    }

    /// alice: #lab (2 unread, 2 mentions, one in a reply), #ops (3), #quiet
    /// (1, muted), @bob (1). carol: #lab only.
    fn seed_feed(fx: &Fx) {
        for who in ["alice", "bob", "carol"] {
            fx.feed(rec(&format!("jl-{who}"), "JOIN", who, "#lab", "", json!({})));
        }
        for who in ["alice", "bob"] {
            fx.feed(rec(&format!("jo-{who}"), "JOIN", who, "#ops", "", json!({})));
            fx.feed(rec(&format!("jq-{who}"), "JOIN", who, "#quiet", "", json!({})));
        }
        fx.feed(rec("c1", "PRIVMSG", "bob", "#lab", "one", json!({})));
        fx.feed(rec("c2", "PRIVMSG", "bob", "#lab", "two @alice", json!({})));
        fx.feed(rec("c3", "PRIVMSG", "bob", "#lab", "re", json!({"+draft/reply": "c1"})));
        fx.feed(rec(
            "c4",
            "PRIVMSG",
            "bob",
            "#lab",
            "hey @alice",
            json!({"+draft/reply": "c1"}),
        ));
        for i in 1..=3 {
            fx.feed(rec(&format!("o{i}"), "PRIVMSG", "bob", "#ops", "ops", json!({})));
        }
        fx.feed(rec("m1", "PRIVMSG", "bob", "#quiet", "shh", json!({})));
        fx.feed(rec("d1", "PRIVMSG", "bob", "alice", "psst", json!({})));
        fx.feed(rec("x1", "PRIVMSG", "carol", "bob", "not for alice", json!({})));
        let conn = fx.state.db.lock().unwrap();
        crate::prefs::set_mute(&conn, "alice", &Conv::channel("#quiet"), false).unwrap();
    }

    #[tokio::test]
    async fn feed_groups_unread_messages_by_conversation() {
        let fx = Fx::new();
        seed_feed(&fx);
        let alice = fx.login("alice").await;
        let carol = fx.login("carol").await;

        let (s, b) = fx.get("/v1/unreads/feed", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(convs(&b), ["@bob", "#ops", "#lab"], "newest first, muted left out");
        assert_eq!((b["unread"].as_i64(), b["mentions"].as_i64()), (Some(6), Some(2)));
        let lab = find(&b, "#lab");
        assert_eq!(ids(&lab["messages"]), ["c1", "c2", "c4"], "c3 is a plain reply");
        assert_eq!(lab["messages"][0]["reply_count"], 2, "message shape is decorated");
        assert_eq!(lab["has_more"], false);
        assert_eq!(ids(&find(&b, "#ops")["messages"]), ["o1", "o2", "o3"]);
        assert_eq!(ids(&find(&b, "@bob")["messages"]), ["d1"]);

        // Counts agree with GET /v1/unread.
        let (_, u) = fx.get("/v1/unread", Some(&alice)).await;
        for c in b["conversations"].as_array().unwrap() {
            let mut row = c.clone();
            let row = row.as_object_mut().unwrap();
            row.remove("messages");
            row.remove("has_more");
            let name = c["conv"].as_str().unwrap();
            assert_eq!(&Value::Object(row.clone()), find(&u, name), "{name}");
        }

        // Muted conversations on request.
        let (_, b) = fx.get("/v1/unreads/feed?include_muted=1", Some(&alice)).await;
        assert_eq!(convs(&b), ["@bob", "#quiet", "#ops", "#lab"]);
        assert_eq!(find(&b, "#quiet")["muted"], true);
        assert_eq!(ids(&find(&b, "#quiet")["messages"]), ["m1"]);
        let (_, b) = fx.get("/v1/unreads/feed?include_muted=0", Some(&alice)).await;
        assert_eq!(convs(&b), ["@bob", "#ops", "#lab"]);

        // Per-conversation limit keeps the newest, still oldest first.
        let (_, b) = fx.get("/v1/unreads/feed?limit_per_conv=2", Some(&alice)).await;
        assert_eq!(ids(&find(&b, "#ops")["messages"]), ["o2", "o3"]);
        assert_eq!(find(&b, "#ops")["has_more"], true);
        assert_eq!(find(&b, "#ops")["unread"], 3, "counts are not limited");
        assert_eq!(ids(&find(&b, "#lab")["messages"]), ["c2", "c4"]);
        assert_eq!(find(&b, "@bob")["has_more"], false);
        let (_, b) = fx.get("/v1/unreads/feed?limit_per_conv=0", Some(&alice)).await;
        assert_eq!(ids(&find(&b, "#ops")["messages"]), ["o3"], "clamped to 1");
        let (s, b) = fx
            .get("/v1/unreads/feed?limit_per_conv=100000", Some(&alice))
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(ids(&find(&b, "#ops")["messages"]).len(), 3);
        let (s, _) = fx.get("/v1/unreads/feed?limit_per_conv=x", Some(&alice)).await;
        assert_eq!(s, StatusCode::BAD_REQUEST);

        // carol never sees #ops or the alice/bob DM; her own DM is read.
        let (_, b) = fx.get("/v1/unreads/feed?include_muted=1", Some(&carol)).await;
        assert_eq!(convs(&b), ["#lab"]);
        assert_eq!(ids(&find(&b, "#lab")["messages"]), ["c1", "c2"]);
        assert_eq!(find(&b, "#lab")["mentions"], 0);
        let text = b.to_string();
        assert!(!text.contains("psst") && !text.contains("#ops"), "{text}");

        // Deleted messages drop out of both the list and the count.
        fx.feed(rec("del", "TAGMSG", "bob", "#lab", "", json!({"+dsc/delete": "c1"})));
        let (_, b) = fx.get("/v1/unreads/feed", Some(&carol)).await;
        assert_eq!(ids(&find(&b, "#lab")["messages"]), ["c2"]);
        assert_eq!(find(&b, "#lab")["unread"], 1);

        assert_eq!(fx.get("/v1/unreads/feed", None).await.0, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn read_all_clears_everything_for_the_caller_only() {
        let fx = Fx::new();
        seed_feed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;

        let (s, b) = fx.send("POST", "/v1/read/all", Some(&alice), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        // c1's thread: alice follows it, mentioned in the reply c4.
        assert_eq!(b, json!({"conversations": 4, "threads": 1}));
        let (_, b) = fx.get("/v1/unreads/feed?include_muted=1", Some(&alice)).await;
        assert_eq!(b, json!({"conversations": [], "unread": 0, "mentions": 0}));
        let (_, u) = fx.get("/v1/unread", Some(&alice)).await;
        for c in u["conversations"].as_array().unwrap() {
            assert_eq!((c["unread"].as_i64(), c["mentions"].as_i64()), (Some(0), Some(0)), "{c}");
        }
        assert_eq!(find(&u, "#lab")["last_read"], "c4");

        // Others keep their markers.
        let (_, b) = fx.get("/v1/unreads/feed", Some(&carol)).await;
        assert_eq!(find(&b, "#lab")["unread"], 2);
        let (_, u) = fx.get("/v1/unread", Some(&bob)).await;
        assert_eq!(find(&u, "@carol")["unread"], 1);

        // New messages are unread again.
        fx.feed(rec("c5", "PRIVMSG", "bob", "#lab", "after", json!({})));
        let (_, b) = fx.get("/v1/unreads/feed", Some(&alice)).await;
        assert_eq!(convs(&b), ["#lab"]);
        assert_eq!(ids(&find(&b, "#lab")["messages"]), ["c5"]);

        // Someone with nothing visible marks nothing.
        let (s, b) = fx.send("POST", "/v1/read/all", Some(&carol), None).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["conversations"], 2, "#lab and @bob");
        assert_eq!(
            fx.send("POST", "/v1/read/all", None, None).await.0,
            StatusCode::UNAUTHORIZED
        );
    }

    #[test]
    fn feed_skips_caught_up_conversations() {
        let fx = Fx::new();
        seed_feed(&fx);
        let conn = fx.state.db.lock().unwrap();
        let f = feed(&conn, "BOB", true, 10).unwrap();
        assert_eq!(f.len(), 1, "only carol's DM: {f:?}");
        assert_eq!(f[0].summary.conv, "@carol");
        assert_eq!(f[0].messages[0].msgid, "x1");
        assert_eq!(read_all(&conn, "bob").unwrap().0, 5, "three channels, two DMs");
        assert!(feed(&conn, "bob", true, 10).unwrap().is_empty());
    }
}
