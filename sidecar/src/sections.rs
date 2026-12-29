//! Custom sidebar sections: each account's own ordered list of named
//! sections, each holding an ordered list of conversations.
//!
//! The list is read and replaced as a whole (`GET` / `PUT
//! /v1/sidebar/sections`); the client owns the order and sends the full
//! list after every change. Every read and write is scoped to the caller,
//! and no route takes an account name.
//!
//! A stored conversation is only a label: storing `#secret` grants no access
//! to it (every message route still checks membership), and no membership is
//! checked here, so a channel the caller left and later rejoins keeps its
//! place. Conversations are stored as [`Conv::key`] and returned as the
//! caller's labels (`#channel`, `@peer`).

use std::collections::HashSet;

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::routing::get;
use axum::{Json, Router};
use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::{json, Value};

use crate::api::{caller, json_body, with_db, ApiError, ApiResult, Shared};
use crate::clock;
use crate::store::Conv;

/// Most sections one account may keep.
pub const MAX_SECTIONS: usize = 30;
/// Longest section name, in characters (after trimming).
pub const MAX_NAME_CHARS: usize = 60;
/// Most conversations in one section.
pub const MAX_CONVS: usize = 200;
/// Longest section id, in bytes.
pub const MAX_ID_LEN: usize = 64;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS sidebar_sections (
    account TEXT NOT NULL,
    id TEXT NOT NULL,
    position INTEGER NOT NULL,
    name TEXT NOT NULL,
    collapsed INTEGER NOT NULL DEFAULT 0,
    convs TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account, id)
) WITHOUT ROWID;
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// One section, labelled for its owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Section {
    pub id: String,
    pub name: String,
    pub collapsed: bool,
    /// `#channel` or `@peer`, as seen by the owner, in the stored order.
    pub convs: Vec<String>,
}

/// A validated section from a request body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewSection {
    pub id: String,
    pub name: String,
    pub collapsed: bool,
    pub convs: Vec<Conv>,
}

/// A section id: 1 to 64 of `A-Z a-z 0-9 _ -`.
pub fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_ID_LEN
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// The trimmed name if it is 1 to 60 characters with no control characters.
pub fn clean_name(s: &str) -> Option<String> {
    let t = s.trim();
    let n = t.chars().count();
    ((1..=MAX_NAME_CHARS).contains(&n) && !t.chars().any(char::is_control)).then(|| t.to_string())
}

/// Validate a `PUT /v1/sidebar/sections` body for `me`.
pub fn parse_body(body: &Value, me: &str) -> Result<Vec<NewSection>, &'static str> {
    let list = body
        .get("sections")
        .and_then(Value::as_array)
        .ok_or("body must be {\"sections\": [...]}")?;
    if list.len() > MAX_SECTIONS {
        return Err("too many sections (at most 30)");
    }
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    let mut keys = HashSet::new();
    let mut out = Vec::with_capacity(list.len());
    for s in list {
        let obj = s.as_object().ok_or("each section must be an object")?;
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| valid_id(id))
            .ok_or("section id must be 1-64 of A-Z, a-z, 0-9, _ and -")?;
        if !ids.insert(id.to_string()) {
            return Err("section ids must be unique");
        }
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .and_then(clean_name)
            .ok_or("section name must be 1-60 characters")?;
        if !names.insert(name.to_lowercase()) {
            return Err("section names must be unique");
        }
        let collapsed = match obj.get("collapsed") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => return Err("collapsed must be true or false"),
        };
        let raw_convs = match obj.get("convs") {
            None | Some(Value::Null) => &[][..],
            Some(Value::Array(a)) => a.as_slice(),
            Some(_) => return Err("convs must be an array"),
        };
        if raw_convs.len() > MAX_CONVS {
            return Err("too many conversations in a section (at most 200)");
        }
        let mut convs = Vec::with_capacity(raw_convs.len());
        for c in raw_convs {
            let conv = c
                .as_str()
                .and_then(|raw| Conv::parse(raw, me))
                .ok_or("bad conv (use #channel or @peer)")?;
            if !keys.insert(conv.key()) {
                return Err("a conversation can be in only one section");
            }
            convs.push(conv);
        }
        out.push(NewSection {
            id: id.to_string(),
            name,
            collapsed,
            convs,
        });
    }
    Ok(out)
}

/// Replace `account`'s whole list with `sections` (already validated).
pub fn replace(conn: &Connection, account: &str, sections: &[NewSection]) -> Result<()> {
    let me = account.to_ascii_lowercase();
    let now = clock::now_ts();
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM sidebar_sections WHERE account = ?1", params![me])?;
    {
        let mut stmt = tx.prepare(
            "INSERT INTO sidebar_sections (account, id, position, name, collapsed, convs, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )?;
        for (i, s) in sections.iter().enumerate() {
            let keys: Vec<String> = s.convs.iter().map(Conv::key).collect();
            stmt.execute(params![
                me,
                s.id,
                i as i64,
                s.name,
                s.collapsed,
                serde_json::to_string(&keys)?,
                now
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// `account`'s sections in stored order. Unreadable stored entries are
/// skipped.
pub fn list(conn: &Connection, account: &str) -> Result<Vec<Section>> {
    let me = account.to_ascii_lowercase();
    let mut stmt = conn.prepare(
        "SELECT id, name, collapsed, convs FROM sidebar_sections WHERE account = ?1
          ORDER BY position, id",
    )?;
    let rows = stmt
        .query_map(params![me], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, bool>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .map(|(id, name, collapsed, raw)| {
            let keys: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
            let convs = keys
                .iter()
                .filter_map(|k| Conv::from_key(k))
                .map(|c| c.label(&me))
                .collect();
            Section {
                id,
                name,
                collapsed,
                convs,
            }
        })
        .collect())
}

// ---------------------------------------------------------------- routes

pub fn routes() -> Router<Shared> {
    Router::new().route("/v1/sidebar/sections", get(get_route).put(put_route))
}

async fn get_route(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let sections = with_db(&st, move |c| list(c, &me)).await?;
    Ok(Json(json!({ "sections": sections })))
}

async fn put_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let body: Value = json_body(&body)?;
    let parsed = parse_body(&body, &me).map_err(ApiError::bad_request)?;
    let sections = with_db(&st, move |c| {
        replace(c, &me, &parsed)?;
        list(c, &me)
    })
    .await?;
    Ok(Json(json!({ "sections": sections })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};
    use axum::http::StatusCode;

    const URI: &str = "/v1/sidebar/sections";

    fn sec(id: &str, name: &str, convs: &[&str]) -> Value {
        json!({"id": id, "name": name, "collapsed": false, "convs": convs})
    }

    #[test]
    fn migrate_is_idempotent() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        migrate(&conn).unwrap();
        migrate(&conn).unwrap();
    }

    #[test]
    fn ids_and_names() {
        assert!(valid_id("s1") && valid_id("a_B-9") && valid_id(&"x".repeat(64)));
        let long = "x".repeat(MAX_ID_LEN + 1);
        for bad in ["", "a b", "é", "a/b", long.as_str()] {
            assert!(!valid_id(bad), "{bad}");
        }
        assert_eq!(clean_name("  Projects ").as_deref(), Some("Projects"));
        assert_eq!(clean_name(&"é".repeat(60)).map(|s| s.chars().count()), Some(60));
        let long = "x".repeat(MAX_NAME_CHARS + 1);
        for bad in ["", "   ", "a\u{7}b", long.as_str()] {
            assert_eq!(clean_name(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn parse_accepts_and_normalizes() {
        let body = json!({"sections": [
            {"id": "a", "name": " Work ", "collapsed": true, "convs": ["#Lab", "@Bob", "#gdm-x1"]},
            {"id": "b", "name": "Later", "collapsed": null, "convs": null, "extra": 1},
            {"id": "c", "name": "Empty"}
        ]});
        let got = parse_body(&body, "alice").unwrap();
        assert_eq!(got.len(), 3);
        assert_eq!((got[0].name.as_str(), got[0].collapsed), ("Work", true));
        assert_eq!(
            got[0].convs,
            vec![Conv::channel("#lab"), Conv::dm("alice", "bob"), Conv::channel("#gdm-x1")]
        );
        assert!(!got[1].collapsed && got[1].convs.is_empty() && got[2].convs.is_empty());
        assert!(parse_body(&json!({"sections": []}), "alice").unwrap().is_empty());
    }

    #[test]
    fn parse_rejects_bad_bodies() {
        let many: Vec<Value> = (0..=MAX_SECTIONS).map(|i| sec(&format!("s{i}"), &format!("n{i}"), &[])).collect();
        let convs: Vec<String> = (0..=MAX_CONVS).map(|i| format!("#c{i}")).collect();
        let cases = [
            json!({}),
            json!([]),
            json!({"sections": {}}),
            json!({"sections": many}),
            json!({"sections": [1]}),
            json!({"sections": [{"name": "x"}]}),
            json!({"sections": [{"id": "a b", "name": "x"}]}),
            json!({"sections": [sec("a", "x", &[]), sec("a", "y", &[])]}),
            json!({"sections": [{"id": "a"}]}),
            json!({"sections": [{"id": "a", "name": 5}]}),
            json!({"sections": [sec("a", "  ", &[])]}),
            json!({"sections": [sec("a", &"n".repeat(61), &[])]}),
            json!({"sections": [sec("a", "Work", &[]), sec("b", "work", &[])]}),
            json!({"sections": [{"id": "a", "name": "x", "collapsed": "yes"}]}),
            json!({"sections": [{"id": "a", "name": "x", "convs": "#lab"}]}),
            json!({"sections": [{"id": "a", "name": "x", "convs": convs}]}),
            json!({"sections": [sec("a", "x", &["lab"])]}),
            json!({"sections": [{"id": "a", "name": "x", "convs": [7]}]}),
            json!({"sections": [sec("a", "x", &["@a@b"])]}),
            json!({"sections": [sec("a", "x", &["#lab", "#LAB"])]}),
            json!({"sections": [sec("a", "x", &["#lab"]), sec("b", "y", &["#Lab"])]}),
        ];
        for bad in cases {
            assert!(parse_body(&bad, "alice").is_err(), "{bad}");
        }
        // At the limits is fine.
        let max: Vec<Value> = (0..MAX_SECTIONS).map(|i| sec(&format!("s{i}"), &format!("n{i}"), &[])).collect();
        assert_eq!(parse_body(&json!({"sections": max}), "alice").unwrap().len(), MAX_SECTIONS);
        let convs: Vec<String> = (0..MAX_CONVS).map(|i| format!("#c{i}")).collect();
        let one = json!({"sections": [{"id": "a", "name": "x", "convs": convs}]});
        assert_eq!(parse_body(&one, "alice").unwrap()[0].convs.len(), MAX_CONVS);
    }

    #[test]
    fn replace_and_list_are_per_account() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        assert!(list(&conn, "alice").unwrap().is_empty());
        let body = json!({"sections": [
            sec("b", "Second", &["@bob", "#lab"]),
            {"id": "a", "name": "First", "collapsed": true, "convs": ["#ops"]}
        ]});
        replace(&conn, "Alice", &parse_body(&body, "alice").unwrap()).unwrap();
        let got = list(&conn, "alice").unwrap();
        assert_eq!(
            got,
            vec![
                Section { id: "b".into(), name: "Second".into(), collapsed: false, convs: vec!["@bob".into(), "#lab".into()] },
                Section { id: "a".into(), name: "First".into(), collapsed: true, convs: vec!["#ops".into()] },
            ],
            "stored order, not id order"
        );
        assert!(list(&conn, "bob").unwrap().is_empty());
        // bob's own list does not touch alice's.
        replace(&conn, "bob", &parse_body(&json!({"sections": [sec("a", "Mine", &["@alice"])]}), "bob").unwrap()).unwrap();
        assert_eq!(list(&conn, "alice").unwrap().len(), 2);
        assert_eq!(list(&conn, "bob").unwrap()[0].convs, vec!["@alice".to_string()]);
        // Replacing with fewer drops the rest; an empty list clears.
        replace(&conn, "alice", &parse_body(&json!({"sections": [sec("a", "Only", &[])]}), "alice").unwrap()).unwrap();
        assert_eq!(list(&conn, "alice").unwrap().len(), 1);
        replace(&conn, "alice", &[]).unwrap();
        assert!(list(&conn, "alice").unwrap().is_empty());
        assert_eq!(list(&conn, "bob").unwrap().len(), 1);
    }

    #[test]
    fn unreadable_stored_convs_are_skipped() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        conn.execute(
            "INSERT INTO sidebar_sections (account, id, position, name, convs, updated_at)
             VALUES ('alice', 'a', 0, 'A', '[\"c:#lab\", \"junk\"]', 'x'),
                    ('alice', 'b', 1, 'B', 'not json', 'x')",
            [],
        )
        .unwrap();
        let got = list(&conn, "alice").unwrap();
        assert_eq!(got[0].convs, vec!["#lab".to_string()]);
        assert!(got[1].convs.is_empty());
    }

    #[tokio::test]
    async fn routes_round_trip_and_are_caller_only() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "bob", "#secret", "", json!({})));
        fx.feed(rec("m1", "PRIVMSG", "bob", "#secret", "hidden", json!({})));
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;

        let (s, b) = fx.get(URI, Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b, json!({"sections": []}));

        let put = json!({"sections": [
            {"id": "s1", "name": " Projects ", "collapsed": true, "convs": ["#Secret", "@Bob"]},
            {"id": "s2", "name": "Friends", "convs": []}
        ]});
        let (s, b) = fx.send("PUT", URI, Some(&alice), Some(put)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        let want = json!({"sections": [
            {"id": "s1", "name": "Projects", "collapsed": true, "convs": ["#secret", "@bob"]},
            {"id": "s2", "name": "Friends", "collapsed": false, "convs": []}
        ]});
        assert_eq!(b, want);
        assert_eq!(fx.get(URI, Some(&alice)).await.1, want);

        // bob sees none of it and his PUT changes only his list.
        assert_eq!(fx.get(URI, Some(&bob)).await.1, json!({"sections": []}));
        let (s, _) = fx.send("PUT", URI, Some(&bob), Some(json!({"sections": []}))).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(fx.get(URI, Some(&alice)).await.1, want);

        // Storing #secret granted alice nothing.
        let (s, _) = fx.get("/v1/messages?conv=%23secret", Some(&alice)).await;
        assert_eq!(s, StatusCode::NOT_FOUND);

        // Bad bodies leave the stored list alone.
        for bad in [
            Some(json!({"sections": [{"id": "x", "name": ""}]})),
            Some(json!({"sections": [sec("a", "A", &["#lab"]), sec("b", "B", &["#lab"])]})),
            Some(json!({"nope": 1})),
            None,
        ] {
            let (s, _) = fx.send("PUT", URI, Some(&alice), bad.clone()).await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{bad:?}");
        }
        let (s, _) = fx
            .request("PUT", URI, Some(&alice), axum::body::Body::from("{not json"))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        assert_eq!(fx.get(URI, Some(&alice)).await.1, want);

        assert_eq!(fx.get(URI, None).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            fx.send("PUT", URI, None, Some(json!({"sections": []}))).await.0,
            StatusCode::UNAUTHORIZED
        );
    }
}
