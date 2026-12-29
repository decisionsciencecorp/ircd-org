//! Channel metadata: a description that channel operators edit, and the
//! archive state from the event log (`EVENT-LOG.md` section 4.2).
//!
//! Org mode archives a channel with `MODE #c +A` and unarchives it with
//! `-A`; the daemon writes an `ARCHIVE` or `UNARCHIVE` record (`target` the
//! channel, `account` the operator who acted). The sidecar only records
//! that: there is no API to change `archived`. These records are not
//! membership changes. While a channel is archived the sidecar refuses its
//! own channel mutations (uploads, file deletes, pins, bookmarks, new
//! scheduled messages) with `403 {"error": "channel is archived"}`; reads
//! keep working.
//!
//! Channel and account names are ASCII-lowercased like `members`.

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, put};
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{caller, check_name, json_body, with_db, ApiError, ApiResult, Shared};
use crate::store::{self, Conv};
use crate::{clock, group_dms, ops};

/// Longest description, in characters (after trimming).
pub const MAX_DESCRIPTION_CHARS: usize = 500;
/// Largest accepted `PUT .../meta` body.
const MAX_BODY: usize = 8 * 1024;

/// What every refused mutation in an archived channel answers.
pub const ARCHIVED: ApiError = ApiError::new(StatusCode::FORBIDDEN, "channel is archived");

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS channel_meta (
    channel TEXT PRIMARY KEY,
    description TEXT NOT NULL DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0,
    archived_at TEXT,
    archived_by TEXT
) WITHOUT ROWID;
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

// ---------------------------------------------------------------- ingest

/// Ingest of an `ARCHIVE` record. `by` is the operator who set `+A` (if the
/// record names one); `ts` the record time (now when it is empty).
pub fn on_archive(conn: &Connection, channel: &str, by: Option<&str>, ts: &str) -> Result<()> {
    let ts = if ts.is_empty() {
        clock::now_ts()
    } else {
        ts.to_string()
    };
    conn.execute(
        "INSERT INTO channel_meta (channel, archived, archived_at, archived_by)
         VALUES (?1, 1, ?2, ?3)
         ON CONFLICT (channel) DO UPDATE SET archived = 1,
             archived_at = excluded.archived_at, archived_by = excluded.archived_by",
        params![
            channel.to_ascii_lowercase(),
            ts,
            by.map(str::to_ascii_lowercase)
        ],
    )?;
    Ok(())
}

/// Ingest of an `UNARCHIVE` record: clears the flag, time, and operator.
pub fn on_unarchive(conn: &Connection, channel: &str) -> Result<()> {
    conn.execute(
        "UPDATE channel_meta SET archived = 0, archived_at = NULL, archived_by = NULL
          WHERE channel = ?1",
        params![channel.to_ascii_lowercase()],
    )?;
    Ok(())
}

// ---------------------------------------------------------------- reads

/// Whether `channel` is archived right now.
pub fn is_archived(conn: &Connection, channel: &str) -> Result<bool> {
    let hit: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM channel_meta WHERE channel = ?1 AND archived = 1",
            params![channel.to_ascii_lowercase()],
            |r| r.get(0),
        )
        .optional()?;
    Ok(hit.is_some())
}

/// Whether `conv` is an archived channel (a DM never is).
pub fn conv_archived(conn: &Connection, conv: &Conv) -> Result<bool> {
    match conv {
        Conv::Channel(c) => is_archived(conn, c),
        Conv::Dm(..) => Ok(false),
    }
}

/// One channel's metadata as seen by a member.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Details {
    pub name: String,
    pub archived: bool,
    pub archived_at: Option<String>,
    pub archived_by: Option<String>,
    pub description: String,
    /// The viewer is a channel operator right now (`ops`).
    pub is_op: bool,
}

/// `channel`'s metadata for `viewer`. A channel without a row reads as not
/// archived with an empty description.
pub fn details(conn: &Connection, channel: &str, viewer: &str) -> Result<Details> {
    let name = channel.to_ascii_lowercase();
    let row: Option<(String, bool, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT description, archived, archived_at, archived_by
               FROM channel_meta WHERE channel = ?1",
            params![name],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let (description, archived, archived_at, archived_by) =
        row.unwrap_or((String::new(), false, None, None));
    let is_op = ops::is_op(conn, &name, viewer)?;
    Ok(Details {
        name,
        archived,
        archived_at,
        archived_by,
        description,
        is_op,
    })
}

/// Details of the channels `GET /v1/channels` lists for `viewer`: current
/// memberships, sorted, without group DMs.
pub fn list_details(conn: &Connection, viewer: &str) -> Result<Vec<Details>> {
    let mut out = Vec::new();
    for ch in store::channels_of(conn, viewer)? {
        if group_dms::is_group_dm_name(&ch) {
            continue;
        }
        out.push(details(conn, &ch, viewer)?);
    }
    Ok(out)
}

/// One member of a channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Member {
    pub account: String,
    pub is_op: bool,
}

/// Current members of `channel` (online or not), sorted, with operator
/// status.
pub fn members(conn: &Connection, channel: &str) -> Result<Vec<Member>> {
    let mut out = Vec::new();
    for account in store::members_of(conn, channel)? {
        let is_op = ops::is_op(conn, channel, &account)?;
        out.push(Member { account, is_op });
    }
    Ok(out)
}

// ---------------------------------------------------------------- writes

/// A description is bad: over [`MAX_DESCRIPTION_CHARS`] or has a control
/// character other than newline.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BadDescription;

/// Trim and check a description. Empty is allowed (it clears it).
pub fn check_description(raw: &str) -> std::result::Result<String, BadDescription> {
    let text = raw.trim();
    if text.chars().count() > MAX_DESCRIPTION_CHARS
        || text.chars().any(|c| c.is_control() && c != '\n')
    {
        return Err(BadDescription);
    }
    Ok(text.to_string())
}

/// Store `channel`'s description (already checked).
pub fn set_description(conn: &Connection, channel: &str, description: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO channel_meta (channel, description) VALUES (?1, ?2)
         ON CONFLICT (channel) DO UPDATE SET description = excluded.description",
        params![channel.to_ascii_lowercase(), description],
    )?;
    Ok(())
}

// ---------------------------------------------------------------- API

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/channels/details", get(list_route))
        .route(
            "/v1/channels/{channel}/meta",
            put(put_meta).layer(DefaultBodyLimit::max(MAX_BODY)),
        )
        .route("/v1/channels/{channel}/members", get(members_route))
}

/// A `{channel}` path value, parsed like `/v1/channels/{channel}/tags`.
fn path_channel(channel: &str) -> ApiResult<()> {
    check_name(channel, "bad channel")?;
    if !channel.starts_with('#') {
        return Err(ApiError::bad_request("channel must start with #"));
    }
    Ok(())
}

async fn list_route(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let list = with_db(&st, move |c| list_details(c, &me)).await?;
    Ok(Json(json!({ "channels": list })))
}

#[derive(Deserialize)]
struct MetaBody {
    description: Option<String>,
    /// Set by the IRC server (`MODE +A`), never through this API.
    archived: Option<Value>,
}

enum MetaOutcome {
    Done(Details),
    NotFound,
    Forbidden,
}

async fn put_meta(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(channel): Path<String>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    path_channel(&channel)?;
    let req: MetaBody = json_body(&body)?;
    if req.archived.is_some() {
        return Err(ApiError::bad_request(
            "archived is set on IRC (MODE +A / -A), not here",
        ));
    }
    let raw = req
        .description
        .ok_or_else(|| ApiError::bad_request("missing description"))?;
    let description = check_description(&raw).map_err(|_| {
        ApiError::bad_request(
            "description must be at most 500 characters with no control characters but newline",
        )
    })?;
    let out = with_db(&st, move |c| {
        if !store::is_member(c, &channel, &me)? {
            return Ok(MetaOutcome::NotFound);
        }
        if !ops::is_op(c, &channel, &me)? {
            return Ok(MetaOutcome::Forbidden);
        }
        set_description(c, &channel, &description)?;
        Ok(MetaOutcome::Done(details(c, &channel, &me)?))
    })
    .await?;
    match out {
        MetaOutcome::Done(d) => Ok(Json(json!(d))),
        MetaOutcome::NotFound => Err(ApiError::not_found()),
        MetaOutcome::Forbidden => Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "only a channel operator can change the description",
        )),
    }
}

async fn members_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(channel): Path<String>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    path_channel(&channel)?;
    let name = channel.to_ascii_lowercase();
    let list = with_db(&st, move |c| {
        if !store::is_member(c, &channel, &me)? {
            return Ok(None);
        }
        members(c, &channel).map(Some)
    })
    .await?
    .ok_or_else(ApiError::not_found)?;
    Ok(Json(json!({ "channel": name, "members": list })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingest::Applied;
    use crate::testutil::{rec, Fx};
    use axum::body::Body;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n rest of image";

    /// An `ARCHIVE` / `UNARCHIVE` record: `account` is the operator.
    fn arch(msgid: &str, command: &str, by: &str, channel: &str) -> Value {
        let mut v = rec(msgid, command, by, channel, "", json!({}));
        v["ts"] = Value::from(format!("2026-12-29T10:00:0{}.000Z", msgid.len() % 10));
        v
    }

    /// alice (op) and bob in #lab with two messages; carol in #side only;
    /// a #gdm- channel for alice; a DM between alice and bob.
    fn seed(fx: &Fx) {
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({"dsc/op": "1"})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({"dsc/op": "0"})));
        fx.feed(rec("j3", "JOIN", "carol", "#side", "", json!({})));
        fx.feed(rec("j4", "JOIN", "alice", "#gdm-0123456789ab", "", json!({})));
        fx.feed(rec("c1", "PRIVMSG", "alice", "#lab", "deploy notes", json!({})));
        fx.feed(rec("c2", "PRIVMSG", "bob", "#lab", "more deploy", json!({})));
        fx.feed(rec("d1", "PRIVMSG", "alice", "bob", "dm", json!({})));
    }

    fn lab_members(fx: &Fx) -> Vec<String> {
        let conn = fx.state.db.lock().unwrap();
        store::members_of(&conn, "#lab").unwrap()
    }

    #[test]
    fn archive_ingest_is_idempotent_and_not_membership() {
        let fx = Fx::new();
        seed(&fx);
        let before = lab_members(&fx);
        assert_eq!(fx.feed(arch("a1", "ARCHIVE", "Alice", "#LAB")), Applied::Archived);
        assert_eq!(fx.feed(arch("a1", "ARCHIVE", "alice", "#lab")), Applied::Duplicate);
        assert_eq!(lab_members(&fx), before, "the operator is not re-joined or removed");
        {
            let conn = fx.state.db.lock().unwrap();
            assert!(is_archived(&conn, "#Lab").unwrap());
            assert!(conv_archived(&conn, &Conv::channel("#lab")).unwrap());
            assert!(!conv_archived(&conn, &Conv::dm("alice", "bob")).unwrap());
            let d = details(&conn, "#lab", "bob").unwrap();
            assert!(d.archived);
            assert_eq!(d.archived_by.as_deref(), Some("alice"));
            assert_eq!(d.archived_at.as_deref(), Some("2026-12-29T10:00:02.000Z"));
            assert!(!d.is_op);
        }
        // An ARCHIVE naming someone who is not a member changes no membership.
        assert_eq!(fx.feed(arch("a22", "ARCHIVE", "carol", "#lab")), Applied::Archived);
        assert_eq!(lab_members(&fx), before);
        assert!(!fx
            .state
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM members WHERE account = 'carol' AND channel = '#lab')",
                [],
                |r| r.get::<_, bool>(0)
            )
            .unwrap());

        assert_eq!(fx.feed(arch("u1", "UNARCHIVE", "bob", "#lab")), Applied::Archived);
        assert_eq!(fx.feed(arch("u1", "UNARCHIVE", "bob", "#lab")), Applied::Duplicate);
        assert_eq!(lab_members(&fx), before);
        {
            let conn = fx.state.db.lock().unwrap();
            let d = details(&conn, "#lab", "alice").unwrap();
            assert!(!d.archived);
            assert_eq!((d.archived_at, d.archived_by), (None, None));
            assert!(d.is_op);
        }
        // A replayed ARCHIVE (same msgid) does not archive it again.
        assert_eq!(fx.feed(arch("a1", "ARCHIVE", "alice", "#lab")), Applied::Duplicate);
        assert!(!is_archived(&fx.state.db.lock().unwrap(), "#lab").unwrap());

        // UNARCHIVE of a channel with no row is harmless; no account and no
        // ts still archive (time defaults to now, operator unknown).
        assert_eq!(fx.feed(arch("u2", "UNARCHIVE", "bob", "#none")), Applied::Archived);
        let mut anon = arch("a3", "ARCHIVE", "x", "#other");
        anon["account"] = Value::Null;
        anon["ts"] = Value::from("");
        assert_eq!(fx.feed(anon), Applied::Archived);
        {
            let conn = fx.state.db.lock().unwrap();
            let d = details(&conn, "#other", "x").unwrap();
            assert!(d.archived);
            assert!(d.archived_by.is_none());
            assert!(d.archived_at.is_some_and(|t| !t.is_empty()));
            assert!(!is_archived(&conn, "#none").unwrap());
        }
        // Not a channel: dropped. Records without a msgid still apply.
        assert_eq!(fx.feed(arch("a4", "ARCHIVE", "alice", "bob")), Applied::Dropped);
        let mut no_id = arch("", "ARCHIVE", "alice", "#lab");
        no_id["msgid"] = Value::from("");
        assert_eq!(fx.feed(no_id), Applied::Archived);
        assert!(is_archived(&fx.state.db.lock().unwrap(), "#lab").unwrap());
        migrate(&fx.state.db.lock().unwrap()).unwrap();
    }

    #[test]
    fn descriptions() {
        assert_eq!(check_description("  hello\nworld  ").unwrap(), "hello\nworld");
        assert_eq!(check_description("   ").unwrap(), "");
        assert!(check_description(&"é".repeat(MAX_DESCRIPTION_CHARS)).is_ok(), "chars");
        assert!(check_description(&format!("  {}  ", "x".repeat(500))).is_ok(), "trimmed first");
        for bad in [
            "x".repeat(MAX_DESCRIPTION_CHARS + 1),
            "a\tb".to_string(),
            "a\rb".to_string(),
            "a\u{0}b".to_string(),
            "a\u{1b}[31mb".to_string(),
            "a\u{7f}b".to_string(),
        ] {
            assert_eq!(check_description(&bad), Err(BadDescription), "{bad:?}");
        }
    }

    #[tokio::test]
    async fn details_route_and_authz() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let carol = fx.login("carol").await;
        assert_eq!(
            fx.get("/v1/channels/details", None).await.0,
            StatusCode::UNAUTHORIZED
        );
        let (s, b) = fx.get("/v1/channels/details", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(
            b,
            json!({"channels": [{
                "name": "#lab", "archived": false, "archived_at": null,
                "archived_by": null, "description": "", "is_op": true
            }]}),
            "same channels as /v1/channels: no group DM, no #side"
        );
        let (_, plain) = fx.get("/v1/channels", Some(&alice)).await;
        assert_eq!(plain, json!({"channels": ["#lab"]}), "unchanged");
        let (_, b) = fx.get("/v1/channels/details", Some(&carol)).await;
        assert_eq!(b["channels"][0]["name"], "#side");
        assert_eq!(b["channels"][0]["is_op"], false);
        assert_eq!(b["channels"].as_array().unwrap().len(), 1);

        fx.feed(arch("a1", "ARCHIVE", "alice", "#lab"));
        let (_, b) = fx.get("/v1/channels/details", Some(&alice)).await;
        assert_eq!(b["channels"][0]["archived"], true);
        assert_eq!(b["channels"][0]["archived_by"], "alice");
    }

    #[tokio::test]
    async fn description_is_op_only_and_validated() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;
        let put_desc = |token: String, ch: &'static str, body: Value| {
            let fx = &fx;
            async move {
                fx.send("PUT", &format!("/v1/channels/{ch}/meta"), Some(&token), Some(body))
                    .await
            }
        };
        let (s, b) = put_desc(alice.clone(), "%23LAB", json!({"description": "  Lab work\nand more "}))
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(
            b,
            json!({"name": "#lab", "archived": false, "archived_at": null,
                   "archived_by": null, "description": "Lab work\nand more", "is_op": true})
        );
        let (_, b) = fx.get("/v1/channels/details", Some(&bob)).await;
        assert_eq!(b["channels"][0]["description"], "Lab work\nand more");
        assert_eq!(b["channels"][0]["is_op"], false);

        // A member who is not an operator: 403; a non-member: 404.
        let (s, b) = put_desc(bob.clone(), "%23lab", json!({"description": "mine"})).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{b}");
        let (s, _) = put_desc(carol.clone(), "%23lab", json!({"description": "x"})).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        let (s, _) = put_desc(carol.clone(), "%23nowhere", json!({"description": "x"})).await;
        assert_eq!(s, StatusCode::NOT_FOUND);

        // Validation.
        for body in [
            json!({"description": "x".repeat(501)}),
            json!({"description": "bell\u{7}"}),
            json!({"description": "tab\there"}),
            json!({}),
            json!({"description": 5}),
            json!({"description": "ok", "archived": false}),
            json!({"archived": true}),
        ] {
            let (s, _) = put_desc(alice.clone(), "%23lab", body.clone()).await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{body}");
        }
        let (s, _) = put_desc(alice.clone(), "lab", json!({"description": "x"})).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "no #");
        let (s, _) = fx
            .request("PUT", "/v1/channels/%23lab/meta", Some(&alice), Body::from("{nope"))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let (s, _) = fx
            .send("PUT", "/v1/channels/%23lab/meta", None, Some(json!({"description": "x"})))
            .await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
        let (_, b) = fx.get("/v1/channels/details", Some(&alice)).await;
        assert_eq!(b["channels"][0]["description"], "Lab work\nand more", "unchanged");

        // Empty clears; still allowed while archived; archive state kept.
        fx.feed(arch("a1", "ARCHIVE", "alice", "#lab"));
        let (s, b) = put_desc(alice.clone(), "%23lab", json!({"description": "  "})).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["description"], "");
        assert_eq!(b["archived"], true);
        // OP from the log lets bob edit too.
        let mut op = rec("o1", "OP", "bob", "#lab", "", json!({}));
        op["prefix"] = Value::from("alice!u@h");
        fx.feed(op);
        let (s, b) = put_desc(bob.clone(), "%23lab", json!({"description": "bob's"})).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["is_op"], true);
    }

    #[tokio::test]
    async fn members_route_lists_offline_members() {
        let fx = Fx::new();
        seed(&fx);
        fx.feed(rec("j5", "JOIN", "Carol", "#lab", "", json!({})));
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;
        let (s, b) = fx.get("/v1/channels/%23LAB/members", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(
            b,
            json!({"channel": "#lab", "members": [
                {"account": "alice", "is_op": true},
                {"account": "bob", "is_op": false},
                {"account": "carol", "is_op": false},
            ]})
        );
        // Kicked (offline kick included): no longer listed, and no longer
        // allowed to list.
        let mut kick = rec("k1", "KICK", "carol", "#lab", "", json!({}));
        kick["prefix"] = Value::from("alice!u@h");
        fx.feed(kick);
        let (_, b) = fx.get("/v1/channels/%23lab/members", Some(&bob)).await;
        assert_eq!(b["members"].as_array().unwrap().len(), 2);
        for (uri, want) in [
            ("/v1/channels/%23lab/members", StatusCode::NOT_FOUND),
            ("/v1/channels/%23nowhere/members", StatusCode::NOT_FOUND),
            ("/v1/channels/lab/members", StatusCode::BAD_REQUEST),
        ] {
            assert_eq!(fx.get(uri, Some(&carol)).await.0, want, "{uri}");
        }
        assert_eq!(
            fx.get("/v1/channels/%23lab/members", None).await.0,
            StatusCode::UNAUTHORIZED
        );
        // Archiving changes nobody's membership.
        fx.feed(arch("a1", "ARCHIVE", "alice", "#lab"));
        let (_, b) = fx.get("/v1/channels/%23lab/members", Some(&bob)).await;
        assert_eq!(b["members"].as_array().unwrap().len(), 2);
    }

    async fn upload(fx: &Fx, token: &str) -> (StatusCode, Value) {
        fx.request(
            "POST",
            "/v1/files?conv=%23lab&name=a.png",
            Some(token),
            Body::from(PNG.to_vec()),
        )
        .await
    }

    async fn add_bookmark(fx: &Fx, token: &str) -> (StatusCode, Value) {
        fx.send(
            "POST",
            "/v1/bookmarks",
            Some(token),
            Some(json!({"conv": "#lab", "title": "Runbook", "url": "https://e.example/"})),
        )
        .await
    }

    async fn schedule(fx: &Fx, token: &str, conv: &str) -> (StatusCode, Value) {
        let soon = clock::format_ts(crate::scheduled::now_ms() + 600_000);
        fx.send(
            "POST",
            "/v1/scheduled",
            Some(token),
            Some(json!({"conv": conv, "text": "later", "send_at": soon})),
        )
        .await
    }

    fn archived_error(b: &Value) -> bool {
        *b == json!({"error": "channel is archived"})
    }

    #[tokio::test]
    async fn archived_channels_are_read_only() {
        let fx = Fx::with_scheduled();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;
        // Before archiving: one file, one pin, one bookmark to remove later.
        let (s, f) = upload(&fx, &bob).await;
        assert_eq!(s, StatusCode::CREATED, "{f}");
        let file = f["id"].as_str().unwrap().to_string();
        assert_eq!(fx.send("PUT", "/v1/pins/c1", Some(&bob), None).await.0, StatusCode::OK);
        let (s, b) = add_bookmark(&fx, &bob).await;
        assert_eq!(s, StatusCode::CREATED);
        let mark = b["id"].as_i64().unwrap();
        fx.feed(rec("u1", "PRIVMSG", "bob", "#lab", "read me", json!({})));

        fx.feed(arch("a1", "ARCHIVE", "alice", "#lab"));

        // Every blocked mutation: 403 "channel is archived", ops included.
        let (s, b) = upload(&fx, &alice).await;
        assert_eq!(s, StatusCode::FORBIDDEN);
        assert!(archived_error(&b), "{b}");
        let (s, b) = fx.send("DELETE", &format!("/v1/files/{file}"), Some(&bob), None).await;
        assert!(s == StatusCode::FORBIDDEN && archived_error(&b), "{s} {b}");
        let (s, b) = fx.send("PUT", "/v1/pins/c2", Some(&alice), None).await;
        assert!(s == StatusCode::FORBIDDEN && archived_error(&b), "{s} {b}");
        let (s, b) = fx.send("DELETE", "/v1/pins/c1", Some(&bob), None).await;
        assert!(s == StatusCode::FORBIDDEN && archived_error(&b), "{s} {b}");
        let (s, b) = add_bookmark(&fx, &alice).await;
        assert!(s == StatusCode::FORBIDDEN && archived_error(&b), "{s} {b}");
        let (s, b) = fx
            .send("DELETE", &format!("/v1/bookmarks/{mark}"), Some(&alice), None)
            .await;
        assert!(s == StatusCode::FORBIDDEN && archived_error(&b), "{s} {b}");
        let (s, b) = schedule(&fx, &alice, "#lab").await;
        assert!(s == StatusCode::FORBIDDEN && archived_error(&b), "{s} {b}");

        // Non-members still get 404, never a hint that the channel is archived.
        let (s, _) = upload(&fx, &carol).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        for (method, uri) in [
            ("DELETE", format!("/v1/files/{file}")),
            ("PUT", "/v1/pins/c2".to_string()),
            ("DELETE", "/v1/pins/c1".to_string()),
            ("DELETE", format!("/v1/bookmarks/{mark}")),
        ] {
            assert_eq!(
                fx.send(method, &uri, Some(&carol), None).await.0,
                StatusCode::NOT_FOUND,
                "{method} {uri}"
            );
        }
        assert_eq!(add_bookmark(&fx, &carol).await.0, StatusCode::NOT_FOUND);
        assert_eq!(schedule(&fx, &carol, "#lab").await.0, StatusCode::NOT_FOUND);

        // DMs and other channels are not affected.
        assert_eq!(schedule(&fx, &alice, "@bob").await.0, StatusCode::CREATED);
        assert_eq!(fx.send("PUT", "/v1/pins/d1", Some(&alice), None).await.0, StatusCode::OK);

        // Reads keep working.
        for uri in [
            "/v1/messages?conv=%23lab".to_string(),
            "/v1/messages/c1/context".to_string(),
            "/v1/threads/c1".to_string(),
            "/v1/search?q=deploy%20in%3A%23lab".to_string(),
            "/v1/pins?conv=%23lab".to_string(),
            "/v1/bookmarks?conv=%23lab".to_string(),
            "/v1/files?conv=%23lab".to_string(),
            format!("/v1/files/{file}"),
            "/v1/channels/%23lab/members".to_string(),
            "/v1/unread".to_string(),
        ] {
            assert_eq!(fx.get(&uri, Some(&bob)).await.0, StatusCode::OK, "{uri}");
        }
        let (_, b) = fx.get("/v1/search?q=deploy%20in%3A%23lab", Some(&bob)).await;
        assert_eq!(b["results"].as_array().unwrap().len(), 2);
        let (_, b) = fx.get("/v1/pins?conv=%23lab", Some(&bob)).await;
        assert_eq!(b["pins"].as_array().unwrap().len(), 1);
        for (method, uri, body) in [
            ("POST", "/v1/read", json!({"conv": "#lab", "msgid": "u1"})),
            ("PUT", "/v1/mutes/%23lab", json!({})),
            ("PUT", "/v1/saves/c1", json!({})),
        ] {
            let (s, b) = fx.send(method, uri, Some(&bob), Some(body)).await;
            assert!(s.is_success(), "{method} {uri}: {s} {b}");
        }

        // UNARCHIVE: every mutation works again.
        fx.feed(arch("u9", "UNARCHIVE", "alice", "#lab"));
        assert_eq!(upload(&fx, &alice).await.0, StatusCode::CREATED);
        assert_eq!(fx.send("PUT", "/v1/pins/c2", Some(&alice), None).await.0, StatusCode::OK);
        assert_eq!(
            fx.send("DELETE", "/v1/pins/c1", Some(&bob), None).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(add_bookmark(&fx, &alice).await.0, StatusCode::CREATED);
        assert_eq!(
            fx.send("DELETE", &format!("/v1/bookmarks/{mark}"), Some(&alice), None)
                .await
                .0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            fx.send("DELETE", &format!("/v1/files/{file}"), Some(&bob), None)
                .await
                .0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(schedule(&fx, &alice, "#lab").await.0, StatusCode::CREATED);
    }

    #[tokio::test]
    async fn kicked_member_loses_history_and_search() {
        let fx = Fx::new();
        seed(&fx);
        fx.feed(arch("a1", "ARCHIVE", "alice", "#lab"));
        let bob = fx.login("bob").await;
        let (_, b) = fx.get("/v1/search?q=deploy", Some(&bob)).await;
        assert_eq!(b["results"].as_array().unwrap().len(), 2);
        // Offline kick: an ordinary KICK record for bob.
        let mut kick = rec("k1", "KICK", "bob", "#lab", "", json!({}));
        kick["prefix"] = Value::from("alice!u@h");
        assert_eq!(fx.feed(kick), Applied::Left);
        for uri in [
            "/v1/messages?conv=%23lab",
            "/v1/messages/c1/context",
            "/v1/channels/%23lab/members",
            "/v1/pins?conv=%23lab",
            "/v1/search?q=deploy%20in%3A%23lab",
        ] {
            assert_eq!(fx.get(uri, Some(&bob)).await.0, StatusCode::NOT_FOUND, "{uri}");
        }
        let (s, b) = fx.get("/v1/search?q=deploy", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK);
        assert!(b["results"].as_array().unwrap().is_empty(), "{b}");
        let (_, b) = fx.get("/v1/channels/details", Some(&bob)).await;
        assert_eq!(b, json!({"channels": []}));
    }
}
