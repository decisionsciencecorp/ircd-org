//! Saved messages ("save for later"), private to each account.
//!
//! The saved state is not added to message objects; clients read it from
//! `GET /v1/saves`.

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing;
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{
    caller, check_msgid, clamp_limit, json_body, with_db, ApiError, ApiResult, Shared,
};
use crate::clock;
use crate::store::{self, Conv, Message};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS saves (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account TEXT NOT NULL,
    msgid TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    ts TEXT NOT NULL,
    UNIQUE (account, msgid)
);
CREATE INDEX IF NOT EXISTS saves_msgid ON saves (msgid);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// Save `msgid` for `account`. `done` sets the flag; `None` keeps the
/// current value (false for a new save).
pub fn save(conn: &Connection, account: &str, msgid: &str, done: Option<bool>) -> Result<()> {
    conn.execute(
        "INSERT INTO saves (account, msgid, done, ts) VALUES (?1, ?2, COALESCE(?3, 0), ?4)
         ON CONFLICT (account, msgid) DO UPDATE SET done = COALESCE(?3, done)",
        params![account.to_ascii_lowercase(), msgid, done, clock::now_ts()],
    )?;
    Ok(())
}

pub fn unsave(conn: &Connection, account: &str, msgid: &str) -> Result<()> {
    conn.execute(
        "DELETE FROM saves WHERE account = ?1 AND msgid = ?2",
        params![account.to_ascii_lowercase(), msgid],
    )?;
    Ok(())
}

/// Drop every save of `msgid` (the message was deleted).
pub fn remove_for_message(conn: &Connection, msgid: &str) -> Result<()> {
    conn.execute("DELETE FROM saves WHERE msgid = ?1", params![msgid])?;
    Ok(())
}

/// One saved message.
#[derive(Debug, Clone, Serialize)]
pub struct Saved {
    pub id: i64,
    pub conv: String,
    pub done: bool,
    pub ts: String,
    pub message: Message,
}

fn saved_from(
    conn: &Connection,
    me: &str,
    id: i64,
    msgid: &str,
    done: bool,
    ts: String,
) -> Result<Option<Saved>> {
    let Some(message) = store::get_message_as(conn, msgid, me)? else {
        return Ok(None);
    };
    let conv = Conv::from_key(&message.conv)
        .map(|c| c.label(me))
        .unwrap_or_default();
    Ok(Some(Saved {
        id,
        conv,
        done,
        ts,
        message,
    }))
}

/// `me`'s save of `msgid`, if any.
pub fn get(conn: &Connection, me: &str, msgid: &str) -> Result<Option<Saved>> {
    let row: Option<(i64, bool, String)> = conn
        .query_row(
            "SELECT id, done, ts FROM saves WHERE account = ?1 AND msgid = ?2",
            params![me.to_ascii_lowercase(), msgid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    match row {
        Some((id, done, ts)) => saved_from(conn, me, id, msgid, done, ts),
        None => Ok(None),
    }
}

/// `me`'s saves, newest first, older than save id `before`. Saves in
/// conversations `me` can no longer see, and of deleted messages, are hidden.
pub fn list(
    conn: &Connection,
    me: &str,
    before: Option<i64>,
    limit: u32,
) -> Result<(Vec<Saved>, bool)> {
    let me_key = me.to_ascii_lowercase();
    let sql = format!(
        "SELECT s.id, s.msgid, s.done, s.ts FROM saves s
           JOIN messages m ON m.msgid = s.msgid
          WHERE s.account = ?1 AND s.id < ?2 AND m.deleted = 0 AND {}
          ORDER BY s.id DESC LIMIT ?3",
        store::visible_sql("?1")
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(
            params![me_key, before.unwrap_or(i64::MAX), i64::from(limit) + 1],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                    r.get::<_, String>(3)?,
                ))
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let has_more = rows.len() > limit as usize;
    let mut out = Vec::new();
    for (id, msgid, done, ts) in rows.into_iter().take(limit as usize) {
        out.extend(saved_from(conn, me, id, &msgid, done, ts)?);
    }
    Ok((out, has_more))
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/saves", routing::get(list_saves))
        .route(
            "/v1/saves/{msgid}",
            routing::put(put_save).delete(delete_save),
        )
}

#[derive(Deserialize)]
struct ListQuery {
    before: Option<String>,
    limit: Option<String>,
}

async fn list_saves(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<ListQuery>,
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
    let (saves, has_more) = with_db(&st, move |c| list(c, &me, before, limit)).await?;
    Ok(Json(json!({ "saves": saves, "has_more": has_more })))
}

#[derive(Deserialize, Default)]
struct SaveBody {
    done: Option<bool>,
}

async fn put_save(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(msgid): Path<String>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    check_msgid(&msgid)?;
    let body: SaveBody = json_body(&body)?;
    let saved = with_db(&st, move |c| {
        match store::visible_message(c, &me, &msgid)? {
            Some((_, m)) if !m.deleted => {}
            _ => return Ok(None),
        }
        save(c, &me, &msgid, body.done)?;
        get(c, &me, &msgid)
    })
    .await?
    .ok_or_else(ApiError::not_found)?;
    Ok(Json(json!(saved)))
}

async fn delete_save(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(msgid): Path<String>,
) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    check_msgid(&msgid)?;
    let found = with_db(&st, move |c| {
        if store::visible_message(c, &me, &msgid)?.is_none() {
            return Ok(false);
        }
        unsave(c, &me, &msgid)?;
        Ok(true)
    })
    .await?;
    if found {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};
    use axum::body::Body;

    fn seed(fx: &Fx) {
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec(
            "c1",
            "PRIVMSG",
            "bob",
            "#lab",
            "remember this",
            json!({}),
        ));
        fx.feed(rec("c2", "PRIVMSG", "bob", "#lab", "and this", json!({})));
        fx.feed(rec("d1", "PRIVMSG", "bob", "alice", "dm", json!({})));
    }

    #[test]
    fn save_flags_and_listing() {
        let fx = Fx::new();
        seed(&fx);
        let conn = fx.state.db.lock().unwrap();
        save(&conn, "Alice", "c1", None).unwrap();
        save(&conn, "alice", "c2", Some(true)).unwrap();
        save(&conn, "alice", "d1", None).unwrap();
        save(&conn, "alice", "c2", None).unwrap();
        assert!(
            get(&conn, "alice", "c2").unwrap().unwrap().done,
            "None keeps done"
        );
        save(&conn, "alice", "c2", Some(false)).unwrap();
        assert!(!get(&conn, "alice", "c2").unwrap().unwrap().done);
        assert!(get(&conn, "bob", "c2").unwrap().is_none());

        let (all, more) = list(&conn, "alice", None, 10).unwrap();
        let ids: Vec<_> = all.iter().map(|s| s.message.msgid.as_str()).collect();
        assert_eq!(ids, ["d1", "c2", "c1"]);
        assert!(!more);
        assert_eq!(all[0].conv, "@bob");
        let (page, more) = list(&conn, "alice", None, 2).unwrap();
        assert_eq!(page.len(), 2);
        assert!(more);
        let (rest, _) = list(&conn, "alice", Some(page[1].id), 2).unwrap();
        assert_eq!(rest[0].message.msgid, "c1");

        unsave(&conn, "ALICE", "c1").unwrap();
        remove_for_message(&conn, "c2").unwrap();
        let (all, _) = list(&conn, "alice", None, 10).unwrap();
        assert_eq!(all.len(), 1);
    }

    #[tokio::test]
    async fn save_routes_and_visibility() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let carol = fx.login("carol").await;

        let (s, b) = fx.send("PUT", "/v1/saves/c1", Some(&alice), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["done"], false);
        assert_eq!(b["conv"], "#lab");
        assert_eq!(b["message"]["text"], "remember this");
        let (_, b) = fx
            .send(
                "PUT",
                "/v1/saves/c1",
                Some(&alice),
                Some(json!({"done": true})),
            )
            .await;
        assert_eq!(b["done"], true);
        let (s, _) = fx
            .request("PUT", "/v1/saves/d1", Some(&alice), Body::from("not json"))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let (s, _) = fx
            .send("PUT", "/v1/saves/d1", Some(&alice), Some(json!({})))
            .await;
        assert_eq!(s, StatusCode::OK);

        let (s, b) = fx.get("/v1/saves", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["saves"].as_array().unwrap().len(), 2);
        assert_eq!(b["saves"][0]["message"]["msgid"], "d1");
        assert_eq!(b["saves"][1]["done"], true);
        assert_eq!(b["has_more"], false);
        let (_, b) = fx.get("/v1/saves?limit=1", Some(&alice)).await;
        assert_eq!(b["has_more"], true);
        let cursor = b["saves"][0]["id"].as_i64().unwrap();
        let (_, b) = fx
            .get(&format!("/v1/saves?before={cursor}"), Some(&alice))
            .await;
        assert_eq!(b["saves"][0]["message"]["msgid"], "c1");
        assert_eq!(
            fx.get("/v1/saves?before=x", Some(&alice)).await.0,
            StatusCode::BAD_REQUEST
        );

        // Strangers cannot save, and a save is private.
        for id in ["c1", "d1", "zz"] {
            let uri = format!("/v1/saves/{id}");
            assert_eq!(
                fx.send("PUT", &uri, Some(&carol), None).await.0,
                StatusCode::NOT_FOUND
            );
            assert_eq!(
                fx.send("DELETE", &uri, Some(&carol), None).await.0,
                StatusCode::NOT_FOUND
            );
        }
        let (_, b) = fx.get("/v1/saves", Some(&carol)).await;
        assert!(b["saves"].as_array().unwrap().is_empty());

        // Leaving the channel hides the save; rejoining shows it again.
        fx.feed(rec("p1", "PART", "alice", "#lab", "", json!({})));
        let (_, b) = fx.get("/v1/saves", Some(&alice)).await;
        assert_eq!(b["saves"].as_array().unwrap().len(), 1);
        fx.feed(rec("j3", "JOIN", "alice", "#lab", "", json!({})));
        let (_, b) = fx.get("/v1/saves", Some(&alice)).await;
        assert_eq!(b["saves"].as_array().unwrap().len(), 2);

        assert_eq!(
            fx.send("DELETE", "/v1/saves/c1", Some(&alice), None)
                .await
                .0,
            StatusCode::NO_CONTENT
        );
        // Deleting the message drops the remaining save.
        fx.feed(rec(
            "x1",
            "TAGMSG",
            "bob",
            "alice",
            "",
            json!({"+dsc/delete": "d1"}),
        ));
        let (_, b) = fx.get("/v1/saves", Some(&alice)).await;
        assert!(b["saves"].as_array().unwrap().is_empty());
        assert_eq!(
            fx.send("PUT", "/v1/saves/d1", Some(&alice), None).await.0,
            StatusCode::NOT_FOUND
        );
    }
}
