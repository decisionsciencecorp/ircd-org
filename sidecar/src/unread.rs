//! Read markers and unread counts.
//!
//! A marker is the `seq` of the last message an account has read in one
//! conversation. Messages with a larger `seq` are unread. Markers move
//! forward when the account sends a message or calls `POST /v1/read`, and
//! back with `POST /v1/unread`. A first `JOIN` of a channel starts the
//! marker at the newest message, so old history is not unread.

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{
    caller, check_msgid, json_body, parse_conv, with_db, ApiError, ApiResult, Shared,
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
    /// Top-level messages from other people after the marker.
    pub unread: i64,
    /// Messages after the marker that mention the account.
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
          WHERE conv = ?1 AND seq > ?2 AND reply_to IS NULL AND deleted = 0
            AND (account IS NULL OR lower(account) <> ?3)",
        params![key, mark, me_key],
        |r| r.get(0),
    )?;
    let mentions: i64 = conn.query_row(
        "SELECT COUNT(*) FROM activity a JOIN messages m ON m.msgid = a.msgid
          WHERE a.account = ?1 AND a.kind = 'mention' AND a.conv = ?2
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

/// Every channel `me` belongs to (by name), then every DM (newest first).
pub fn list(conn: &Connection, me: &str) -> Result<Vec<ConvUnread>> {
    let me_key = me.to_ascii_lowercase();
    let mut convs: Vec<Conv> = store::channels_of(conn, &me_key)?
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
    convs.iter().map(|c| summary(conn, &me_key, c)).collect()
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
}

#[derive(Deserialize)]
struct MarkBody {
    conv: Option<String>,
    msgid: Option<String>,
}

async fn get_unread(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let convs = with_db(&st, move |c| list(c, &me)).await?;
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
}
