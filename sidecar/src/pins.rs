//! Pinned messages: any member of a conversation may pin or unpin.

use anyhow::Result;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, put};
use axum::{Json, Router};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{caller, check_msgid, parse_conv, with_db, ApiError, ApiResult, Shared};
use crate::{channel_meta, clock};
use crate::store::{self, Conv, Message};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS pins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    msgid TEXT NOT NULL UNIQUE,
    conv TEXT NOT NULL,
    account TEXT NOT NULL,
    ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pins_conv ON pins (conv, id);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

pub fn is_pinned(conn: &Connection, msgid: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM pins WHERE msgid = ?1)",
        params![msgid],
        |r| r.get(0),
    )?)
}

/// Pin `msgid` (in conversation key `conv`). Pinning twice keeps the first.
pub fn pin(conn: &Connection, msgid: &str, conv: &str, account: &str) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO pins (msgid, conv, account, ts) VALUES (?1, ?2, ?3, ?4)",
        params![msgid, conv, account, clock::now_ts()],
    )?;
    Ok(())
}

/// Unpin `msgid`. Also used when a message is deleted.
pub fn unpin(conn: &Connection, msgid: &str) -> Result<()> {
    conn.execute("DELETE FROM pins WHERE msgid = ?1", params![msgid])?;
    Ok(())
}

/// One pinned message.
#[derive(Debug, Clone, Serialize)]
pub struct Pin {
    pub message: Message,
    pub pinned_by: String,
    pub pinned_at: String,
}

/// Pins in conversation `conv`, most recently pinned first.
pub fn list(conn: &Connection, conv: &Conv, viewer: &str) -> Result<Vec<Pin>> {
    let mut stmt = conn.prepare(
        "SELECT p.msgid, p.account, p.ts FROM pins p
           JOIN messages m ON m.msgid = p.msgid
          WHERE p.conv = ?1 AND m.deleted = 0
          ORDER BY p.id DESC",
    )?;
    let rows = stmt
        .query_map(params![conv.key()], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut out = Vec::with_capacity(rows.len());
    for (msgid, pinned_by, pinned_at) in rows {
        if let Some(message) = store::get_message_as(conn, &msgid, viewer)? {
            out.push(Pin {
                message,
                pinned_by,
                pinned_at,
            });
        }
    }
    Ok(out)
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/pins", get(list_pins))
        .route("/v1/pins/{msgid}", put(put_pin).delete(delete_pin))
}

#[derive(Deserialize)]
struct ConvQuery {
    conv: Option<String>,
}

async fn list_pins(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<ConvQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let conv = parse_conv(q.conv.as_deref(), &me)?;
    let label = conv.label(&me);
    let pins = with_db(&st, move |c| {
        if !conv.visible_to(c, &me)? {
            return Ok(None);
        }
        list(c, &conv, &me).map(Some)
    })
    .await?
    .ok_or_else(ApiError::not_found)?;
    Ok(Json(json!({ "conv": label, "pins": pins })))
}

async fn put_pin(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(msgid): Path<String>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    check_msgid(&msgid)?;
    let id = msgid.clone();
    let label = with_db(&st, move |c| {
        let Some((conv, m)) = store::visible_message(c, &me, &id)? else {
            return Ok(Err(ApiError::not_found()));
        };
        if m.deleted {
            return Ok(Err(ApiError::not_found()));
        }
        if channel_meta::conv_archived(c, &conv)? {
            return Ok(Err(channel_meta::ARCHIVED));
        }
        pin(c, &id, &conv.key(), &me)?;
        Ok(Ok(conv.label(&me)))
    })
    .await??;
    Ok(Json(
        json!({ "msgid": msgid, "conv": label, "pinned": true }),
    ))
}

async fn delete_pin(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(msgid): Path<String>,
) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    check_msgid(&msgid)?;
    with_db(&st, move |c| {
        let Some((conv, _)) = store::visible_message(c, &me, &msgid)? else {
            return Ok(Err(ApiError::not_found()));
        };
        if channel_meta::conv_archived(c, &conv)? {
            return Ok(Err(channel_meta::ARCHIVED));
        }
        unpin(c, &msgid)?;
        Ok(Ok(()))
    })
    .await??;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};

    fn seed(fx: &Fx) {
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec("c1", "PRIVMSG", "alice", "#lab", "first", json!({})));
        fx.feed(rec("c2", "PRIVMSG", "bob", "#lab", "second", json!({})));
        fx.feed(rec("d1", "PRIVMSG", "alice", "bob", "dm", json!({})));
    }

    #[test]
    fn pin_list_unpin() {
        let fx = Fx::new();
        seed(&fx);
        let conn = fx.state.db.lock().unwrap();
        let lab = Conv::channel("#lab");
        pin(&conn, "c1", &lab.key(), "alice").unwrap();
        pin(&conn, "c2", &lab.key(), "bob").unwrap();
        pin(&conn, "c1", &lab.key(), "bob").unwrap();
        assert!(is_pinned(&conn, "c1").unwrap());
        let pins = list(&conn, &lab, "alice").unwrap();
        assert_eq!(pins.len(), 2);
        assert_eq!(pins[0].message.msgid, "c2");
        assert_eq!(pins[1].pinned_by, "alice");
        assert!(pins[1].message.pinned);
        unpin(&conn, "c1").unwrap();
        assert!(!is_pinned(&conn, "c1").unwrap());
        // Deleted messages are hidden even if a pin row lingers.
        conn.execute("UPDATE messages SET deleted = 1 WHERE msgid = 'c2'", [])
            .unwrap();
        assert!(list(&conn, &lab, "alice").unwrap().is_empty());
    }

    #[tokio::test]
    async fn pin_routes() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;

        let (s, b) = fx.send("PUT", "/v1/pins/c1", Some(&bob), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b, json!({"msgid": "c1", "conv": "#lab", "pinned": true}));
        let (s, b) = fx.send("PUT", "/v1/pins/d1", Some(&bob), None).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["conv"], "@alice");

        let (s, b) = fx.get("/v1/pins?conv=%23lab", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["conv"], "#lab");
        assert_eq!(b["pins"][0]["message"]["msgid"], "c1");
        assert_eq!(b["pins"][0]["message"]["pinned"], true);
        assert_eq!(b["pins"][0]["pinned_by"], "bob");
        let (_, b) = fx.get("/v1/pins?conv=%40bob", Some(&alice)).await;
        assert_eq!(b["pins"][0]["message"]["msgid"], "d1");
        let (_, b) = fx
            .get("/v1/channels/%23lab/tags?msgids=c1,c2", Some(&alice))
            .await;
        assert_eq!(b["messages"][0]["pinned"], true);
        assert_eq!(b["messages"][1]["pinned"], false);

        // Non-members and strangers get 404.
        assert_eq!(
            fx.send("PUT", "/v1/pins/c1", Some(&carol), None).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.send("PUT", "/v1/pins/d1", Some(&carol), None).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.send("DELETE", "/v1/pins/c1", Some(&carol), None).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.get("/v1/pins?conv=%23lab", Some(&carol)).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.send("PUT", "/v1/pins/zz", Some(&alice), None).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.get("/v1/pins", Some(&alice)).await.0,
            StatusCode::BAD_REQUEST
        );

        // Any member can unpin.
        assert_eq!(
            fx.send("DELETE", "/v1/pins/c1", Some(&alice), None).await.0,
            StatusCode::NO_CONTENT
        );
        let (_, b) = fx.get("/v1/pins?conv=%23lab", Some(&bob)).await;
        assert!(b["pins"].as_array().unwrap().is_empty());

        // A deleted message cannot be pinned.
        fx.feed(rec(
            "x1",
            "TAGMSG",
            "bob",
            "#lab",
            "",
            json!({"+dsc/delete": "c2"}),
        ));
        assert_eq!(
            fx.send("PUT", "/v1/pins/c2", Some(&bob), None).await.0,
            StatusCode::NOT_FOUND
        );
    }
}
