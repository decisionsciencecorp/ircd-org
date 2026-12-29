//! Per-conversation composer drafts, and the caller's own sent messages.
//!
//! A draft is keyed by `(account, conv, reply_to)`; an empty `reply_to`
//! is the conversation's main composer, a msgid is that thread's reply
//! box. Drafts are private to the account that wrote them: every read and
//! write is scoped to the caller, and no route takes an account name.
//!
//! `GET /v1/sent` lists the caller's own recent messages, newest first,
//! limited to conversations the caller can see right now.

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing;
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{
    caller, check_msgid, clamp_limit, json_body, parse_conv, with_db, ApiError, ApiResult, Shared,
};
use crate::clock;
use crate::store::{self, Conv, Message};

/// Longest draft text accepted, in bytes.
pub const MAX_DRAFT_BYTES: usize = 16 * 1024;
/// Most drafts one account may keep.
pub const MAX_DRAFTS: i64 = 500;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS drafts (
    account TEXT NOT NULL,
    conv TEXT NOT NULL,
    reply_to TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account, conv, reply_to)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS messages_account_lower ON messages (lower(account), seq);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// One saved draft, labelled for its owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Draft {
    /// `#channel` or `@peer`, as seen by the owner.
    pub conv: String,
    /// Thread root msgid, or `null` for the main composer.
    pub reply_to: Option<String>,
    pub text: String,
    pub updated_at: String,
}

fn draft_from(me: &str, conv_key: &str, reply_to: String, text: String, ts: String) -> Draft {
    Draft {
        conv: Conv::from_key(conv_key)
            .map(|c| c.label(me))
            .unwrap_or_default(),
        reply_to: (!reply_to.is_empty()).then_some(reply_to),
        text,
        updated_at: ts,
    }
}

/// Whether text counts as empty (a PUT of it deletes the draft).
pub fn is_blank(text: &str) -> bool {
    text.trim().is_empty()
}

/// What [`put`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PutOutcome {
    /// The draft was created or replaced.
    Stored(Draft),
    /// Blank text: the draft (if any) was deleted.
    Deleted,
    /// `me` already has [`MAX_DRAFTS`] other drafts; nothing changed.
    Full,
}

/// Store `text` as `me`'s draft for `(conv, reply_to)`. Blank text
/// deletes it.
pub fn put(
    conn: &Connection,
    me: &str,
    conv: &Conv,
    reply_to: &str,
    text: &str,
) -> Result<PutOutcome> {
    let me_key = me.to_ascii_lowercase();
    if is_blank(text) {
        delete(conn, me, conv, reply_to)?;
        return Ok(PutOutcome::Deleted);
    }
    let exists: bool = conn
        .query_row(
            "SELECT 1 FROM drafts WHERE account = ?1 AND conv = ?2 AND reply_to = ?3",
            params![me_key, conv.key(), reply_to],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if !exists {
        let n: i64 = conn.query_row(
            "SELECT COUNT(*) FROM drafts WHERE account = ?1",
            params![me_key],
            |r| r.get(0),
        )?;
        if n >= MAX_DRAFTS {
            return Ok(PutOutcome::Full);
        }
    }
    let ts = clock::now_ts();
    conn.execute(
        "INSERT INTO drafts (account, conv, reply_to, text, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (account, conv, reply_to)
         DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at",
        params![me_key, conv.key(), reply_to, text, ts],
    )?;
    Ok(PutOutcome::Stored(draft_from(
        me,
        &conv.key(),
        reply_to.to_string(),
        text.to_string(),
        ts,
    )))
}

/// Remove `me`'s draft for `(conv, reply_to)`. Returns whether one existed.
pub fn delete(conn: &Connection, me: &str, conv: &Conv, reply_to: &str) -> Result<bool> {
    let n = conn.execute(
        "DELETE FROM drafts WHERE account = ?1 AND conv = ?2 AND reply_to = ?3",
        params![me.to_ascii_lowercase(), conv.key(), reply_to],
    )?;
    Ok(n > 0)
}

/// `me`'s draft for `(conv, reply_to)`, if any.
pub fn get(conn: &Connection, me: &str, conv: &Conv, reply_to: &str) -> Result<Option<Draft>> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT text, updated_at FROM drafts
              WHERE account = ?1 AND conv = ?2 AND reply_to = ?3",
            params![me.to_ascii_lowercase(), conv.key(), reply_to],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    Ok(row.map(|(text, ts)| draft_from(me, &conv.key(), reply_to.to_string(), text, ts)))
}

/// All of `me`'s drafts, most recently updated first.
pub fn list(conn: &Connection, me: &str) -> Result<Vec<Draft>> {
    let mut stmt = conn.prepare(
        "SELECT conv, reply_to, text, updated_at FROM drafts
          WHERE account = ?1 ORDER BY updated_at DESC, conv, reply_to",
    )?;
    let rows = stmt
        .query_map(params![me.to_ascii_lowercase()], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .map(|(conv, reply_to, text, ts)| draft_from(me, &conv, reply_to, text, ts))
        .collect())
}

/// One of the caller's sent messages.
#[derive(Debug, Clone, Serialize)]
pub struct Sent {
    /// Pagination cursor: pass as `before` for older rows.
    pub id: i64,
    /// `#channel` or `@peer`, as seen by the caller.
    pub conv: String,
    pub message: Message,
}

/// `me`'s own messages, newest first, older than cursor `before`, in
/// conversations `me` can see now. Deleted messages are left out.
pub fn sent(
    conn: &Connection,
    me: &str,
    before: Option<i64>,
    limit: u32,
) -> Result<(Vec<Sent>, bool)> {
    let me_key = me.to_ascii_lowercase();
    let tail = format!(
        "m WHERE lower(m.account) = ?1 AND m.seq < ?2 AND m.deleted = 0
            AND m.command IN ('PRIVMSG', 'NOTICE') AND {}
          ORDER BY m.seq DESC LIMIT ?3",
        store::visible_sql("?1")
    );
    let rows = store::select_messages(
        conn,
        &tail,
        params![me_key, before.unwrap_or(i64::MAX), i64::from(limit) + 1],
    )?;
    let has_more = rows.len() > limit as usize;
    let mut out = Vec::new();
    for mut m in rows.into_iter().take(limit as usize) {
        store::decorate(conn, &mut m, me)?;
        let conv = Conv::from_key(&m.conv)
            .map(|c| c.label(me))
            .unwrap_or_default();
        out.push(Sent {
            id: m.seq,
            conv,
            message: m,
        });
    }
    Ok((out, has_more))
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route(
            "/v1/drafts",
            routing::get(list_drafts)
                .put(put_draft)
                .delete(delete_draft)
                .layer(axum::extract::DefaultBodyLimit::max(MAX_DRAFT_BYTES * 2 + 4096)),
        )
        .route("/v1/sent", routing::get(list_sent))
}

/// Optional `reply_to`: empty or absent is the main composer.
fn reply_key(raw: Option<&str>) -> ApiResult<String> {
    match raw.filter(|s| !s.is_empty()) {
        Some(id) => {
            check_msgid(id)?;
            Ok(id.to_string())
        }
        None => Ok(String::new()),
    }
}

#[derive(Deserialize)]
struct DraftQuery {
    conv: Option<String>,
    reply_to: Option<String>,
}

async fn list_drafts(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<DraftQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    // With `conv`, just that one draft (or none).
    if q.conv.as_deref().is_some_and(|c| !c.is_empty()) {
        let conv = parse_conv(q.conv.as_deref(), &me)?;
        let reply_to = reply_key(q.reply_to.as_deref())?;
        let d = with_db(&st, move |c| get(c, &me, &conv, &reply_to)).await?;
        return Ok(Json(json!({ "drafts": d.into_iter().collect::<Vec<_>>() })));
    }
    let drafts = with_db(&st, move |c| list(c, &me)).await?;
    Ok(Json(json!({ "drafts": drafts })))
}

#[derive(Deserialize)]
struct DraftBody {
    conv: Option<String>,
    reply_to: Option<String>,
    #[serde(default)]
    text: String,
}

async fn put_draft(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Response> {
    let me = caller(&st, &headers)?;
    let body: DraftBody = json_body(&body)?;
    let conv = parse_conv(body.conv.as_deref(), &me)?;
    let reply_to = reply_key(body.reply_to.as_deref())?;
    if body.text.len() > MAX_DRAFT_BYTES {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "draft too long",
        ));
    }
    let text = body.text;
    let out = with_db(&st, move |c| put(c, &me, &conv, &reply_to, &text)).await?;
    match out {
        PutOutcome::Stored(d) => Ok(Json(json!(d)).into_response()),
        PutOutcome::Deleted => Ok(StatusCode::NO_CONTENT.into_response()),
        PutOutcome::Full => Err(ApiError::new(StatusCode::CONFLICT, "too many drafts")),
    }
}

async fn delete_draft(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<DraftQuery>,
) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    let conv = parse_conv(q.conv.as_deref(), &me)?;
    let reply_to = reply_key(q.reply_to.as_deref())?;
    with_db(&st, move |c| delete(c, &me, &conv, &reply_to)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct SentQuery {
    before: Option<String>,
    limit: Option<String>,
}

async fn list_sent(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<SentQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let limit = clamp_limit(q.limit.as_deref())?;
    let before = match q.before.as_deref().filter(|s| !s.is_empty()) {
        Some(b) => Some(
            b.parse::<i64>()
                .map_err(|_| ApiError::bad_request("bad before cursor"))?,
        ),
        None => None,
    };
    let (rows, has_more) = with_db(&st, move |c| sent(c, &me, before, limit)).await?;
    Ok(Json(json!({ "sent": rows, "has_more": has_more })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};

    fn seed(fx: &Fx) {
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec("c1", "PRIVMSG", "Alice", "#lab", "first", json!({})));
        fx.feed(rec("c2", "PRIVMSG", "bob", "#lab", "bob says", json!({})));
        fx.feed(rec("d1", "PRIVMSG", "alice", "bob", "dm to bob", json!({})));
        fx.feed(rec("d2", "PRIVMSG", "carol", "bob", "carol dm", json!({})));
        fx.feed(rec(
            "c3",
            "PRIVMSG",
            "alice",
            "#lab",
            "reply",
            json!({"+draft/reply": "c2"}),
        ));
    }

    #[test]
    fn put_get_delete_and_blank_deletes() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        let lab = Conv::channel("#Lab");
        let dm = Conv::dm("alice", "bob");
        let PutOutcome::Stored(d) = put(&conn, "Alice", &lab, "", "hello").unwrap() else {
            panic!("stored");
        };
        assert_eq!(d.conv, "#lab");
        assert_eq!(d.reply_to, None);
        put(&conn, "alice", &lab, "c2", "thread reply").unwrap();
        put(&conn, "alice", &dm, "", "to bob").unwrap();
        // Overwrite keeps one row.
        put(&conn, "alice", &lab, "", "hello again").unwrap();
        assert_eq!(get(&conn, "ALICE", &lab, "").unwrap().unwrap().text, "hello again");
        assert_eq!(
            get(&conn, "alice", &lab, "c2").unwrap().unwrap().reply_to.as_deref(),
            Some("c2")
        );
        let all = list(&conn, "alice").unwrap();
        assert_eq!(all.len(), 3);
        assert!(all.iter().any(|d| d.conv == "@bob" && d.text == "to bob"));

        // Bob sees the same DM conversation but none of alice's drafts.
        assert!(list(&conn, "bob").unwrap().is_empty());
        assert!(get(&conn, "bob", &dm, "").unwrap().is_none());
        assert!(!delete(&conn, "bob", &dm, "").unwrap());
        assert!(get(&conn, "alice", &dm, "").unwrap().is_some());

        // Blank text deletes.
        assert_eq!(
            put(&conn, "alice", &lab, "", "  \n ").unwrap(),
            PutOutcome::Deleted
        );
        assert!(get(&conn, "alice", &lab, "").unwrap().is_none());
        assert!(delete(&conn, "alice", &lab, "c2").unwrap());
        assert!(!delete(&conn, "alice", &lab, "c2").unwrap());
        assert_eq!(list(&conn, "alice").unwrap().len(), 1);

        // Migration is idempotent.
        migrate(&conn).unwrap();
        migrate(&conn).unwrap();
        assert_eq!(list(&conn, "alice").unwrap().len(), 1);
    }

    #[test]
    fn draft_cap_per_account() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        for i in 0..MAX_DRAFTS {
            let c = Conv::channel(&format!("#c{i}"));
            put(&conn, "alice", &c, "", "x").unwrap();
        }
        let extra = Conv::channel("#extra");
        assert_eq!(
            put(&conn, "alice", &extra, "", "x").unwrap(),
            PutOutcome::Full
        );
        // Updating an existing draft still works, and others are unaffected.
        let c0 = Conv::channel("#c0");
        assert!(matches!(
            put(&conn, "alice", &c0, "", "y").unwrap(),
            PutOutcome::Stored(_)
        ));
        assert!(matches!(
            put(&conn, "bob", &extra, "", "x").unwrap(),
            PutOutcome::Stored(_)
        ));
    }

    #[test]
    fn sent_is_own_and_visible() {
        let fx = Fx::new();
        seed(&fx);
        let conn = fx.state.db.lock().unwrap();
        let (rows, more) = sent(&conn, "alice", None, 10).unwrap();
        let ids: Vec<_> = rows.iter().map(|s| s.message.msgid.as_str()).collect();
        assert_eq!(ids, ["c3", "d1", "c1"], "own messages, any author case");
        assert!(!more);
        assert_eq!(rows[1].conv, "@bob");
        assert_eq!(rows[0].message.reply_to.as_deref(), Some("c2"));
        let (page, more) = sent(&conn, "alice", None, 1).unwrap();
        assert!(more);
        let (rest, _) = sent(&conn, "alice", Some(page[0].id), 10).unwrap();
        assert_eq!(rest[0].message.msgid, "d1");

        let (bob, _) = sent(&conn, "bob", None, 10).unwrap();
        let ids: Vec<_> = bob.iter().map(|s| s.message.msgid.as_str()).collect();
        assert_eq!(ids, ["c2"]);
    }

    #[tokio::test]
    async fn draft_routes_are_caller_only() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;

        assert_eq!(fx.get("/v1/drafts", None).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            fx.send("PUT", "/v1/drafts", None, Some(json!({"conv": "#lab", "text": "x"})))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );

        let (s, b) = fx
            .send(
                "PUT",
                "/v1/drafts",
                Some(&alice),
                Some(json!({"conv": "#lab", "text": "half a thought"})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["conv"], "#lab");
        assert_eq!(b["reply_to"], Value::Null);
        assert_eq!(b["text"], "half a thought");
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/drafts",
                Some(&alice),
                Some(json!({"conv": "@bob", "reply_to": "d1", "text": "secret"})),
            )
            .await;
        assert_eq!(s, StatusCode::OK);

        let (s, b) = fx.get("/v1/drafts", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["drafts"].as_array().unwrap().len(), 2);
        let (_, b) = fx.get("/v1/drafts?conv=%40bob&reply_to=d1", Some(&alice)).await;
        assert_eq!(b["drafts"][0]["text"], "secret");

        // Bob shares both conversations, yet sees and changes nothing of alice's.
        let (_, b) = fx.get("/v1/drafts", Some(&bob)).await;
        assert!(b["drafts"].as_array().unwrap().is_empty());
        let (_, b) = fx.get("/v1/drafts?conv=%23lab", Some(&bob)).await;
        assert!(b["drafts"].as_array().unwrap().is_empty());
        let (_, b) = fx.get("/v1/drafts?conv=%40alice&reply_to=d1", Some(&bob)).await;
        assert!(b["drafts"].as_array().unwrap().is_empty());
        assert_eq!(
            fx.send("DELETE", "/v1/drafts?conv=%23lab", Some(&bob), None).await.0,
            StatusCode::NO_CONTENT
        );
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/drafts",
                Some(&bob),
                Some(json!({"conv": "#lab", "text": "bob's own"})),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        let (_, b) = fx.get("/v1/drafts?conv=%23lab", Some(&alice)).await;
        assert_eq!(b["drafts"][0]["text"], "half a thought", "untouched by bob");

        // Empty text deletes; DELETE is idempotent.
        let (s, b) = fx
            .send(
                "PUT",
                "/v1/drafts",
                Some(&alice),
                Some(json!({"conv": "#lab", "text": ""})),
            )
            .await;
        assert_eq!(s, StatusCode::NO_CONTENT, "{b}");
        let (_, b) = fx.get("/v1/drafts?conv=%23lab", Some(&alice)).await;
        assert!(b["drafts"].as_array().unwrap().is_empty());
        for _ in 0..2 {
            assert_eq!(
                fx.send("DELETE", "/v1/drafts?conv=%40bob&reply_to=d1", Some(&alice), None)
                    .await
                    .0,
                StatusCode::NO_CONTENT
            );
        }
        let (_, b) = fx.get("/v1/drafts", Some(&alice)).await;
        assert!(b["drafts"].as_array().unwrap().is_empty());
        let (_, b) = fx.get("/v1/drafts", Some(&bob)).await;
        assert_eq!(b["drafts"][0]["text"], "bob's own");

        // Bad input.
        for body in [
            json!({"text": "no conv"}),
            json!({"conv": "lab", "text": "x"}),
            json!({"conv": "#lab", "reply_to": "a\u{1}b", "text": "x"}),
        ] {
            assert_eq!(
                fx.send("PUT", "/v1/drafts", Some(&alice), Some(body)).await.0,
                StatusCode::BAD_REQUEST
            );
        }
        let big = "x".repeat(MAX_DRAFT_BYTES + 1);
        assert_eq!(
            fx.send(
                "PUT",
                "/v1/drafts",
                Some(&alice),
                Some(json!({"conv": "#lab", "text": big}))
            )
            .await
            .0,
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert_eq!(
            fx.send("DELETE", "/v1/drafts", Some(&alice), None).await.0,
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn sent_route_is_caller_only_and_visibility_checked() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let carol = fx.login("carol").await;
        assert_eq!(fx.get("/v1/sent", None).await.0, StatusCode::UNAUTHORIZED);

        let (s, b) = fx.get("/v1/sent", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        let ids: Vec<_> = b["sent"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["message"]["msgid"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(ids, ["c3", "d1", "c1"]);
        assert_eq!(b["sent"][0]["conv"], "#lab");
        assert_eq!(b["has_more"], false);
        let (_, b) = fx.get("/v1/sent?limit=1", Some(&alice)).await;
        assert_eq!(b["has_more"], true);
        let cur = b["sent"][0]["id"].as_i64().unwrap();
        let (_, b) = fx.get(&format!("/v1/sent?before={cur}&limit=1"), Some(&alice)).await;
        assert_eq!(b["sent"][0]["message"]["msgid"], "d1");
        assert_eq!(
            fx.get("/v1/sent?before=nope", Some(&alice)).await.0,
            StatusCode::BAD_REQUEST
        );

        // Carol only gets her own DM, never alice's or bob's rows.
        let (_, b) = fx.get("/v1/sent", Some(&carol)).await;
        let rows = b["sent"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["message"]["msgid"], "d2");
        assert_eq!(rows[0]["conv"], "@bob");

        // Leaving #lab hides alice's channel rows; rejoining shows them.
        fx.feed(rec("p1", "PART", "alice", "#lab", "", json!({})));
        let (_, b) = fx.get("/v1/sent", Some(&alice)).await;
        let ids: Vec<_> = b["sent"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["message"]["msgid"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(ids, ["d1"]);
        fx.feed(rec("j3", "JOIN", "alice", "#lab", "", json!({})));
        let (_, b) = fx.get("/v1/sent", Some(&alice)).await;
        assert_eq!(b["sent"].as_array().unwrap().len(), 3);

        // Deleted messages drop out.
        fx.feed(rec(
            "x1",
            "TAGMSG",
            "alice",
            "bob",
            "",
            json!({"+dsc/delete": "d1"}),
        ));
        let (_, b) = fx.get("/v1/sent", Some(&alice)).await;
        assert_eq!(b["sent"].as_array().unwrap().len(), 2);
    }
}
