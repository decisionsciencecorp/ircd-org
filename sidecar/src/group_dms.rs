//! Group DMs: metadata for Slack-style multi-person DMs.
//!
//! A group DM is an ordinary private (`+i`) dsc-ircd channel named
//! `#gdm-<id>`. The client creates the channel, JOINs it, and INVITEs the
//! others; the sidecar only stores the display name, the intended member
//! set, and who created it. It never creates IRC channels.
//!
//! Access follows the event-log membership table (`JOIN` grants, `PART` and
//! `KICK` revoke), like every other channel read. One exception keeps a new
//! group DM usable before the client has joined it: while nobody at all is
//! joined to the channel, its creator may still see it.

use std::collections::HashMap;

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{caller, check_name, json_body, with_db, ApiError, ApiResult, Shared};
use crate::clock;
use crate::store::Conv;

/// Channel-name prefix reserved for group DMs (compared ASCII case-insensitively).
pub const PREFIX: &str = "#gdm-";
/// Fewest accounts besides the caller in a new group DM.
pub const MIN_OTHERS: usize = 2;
/// Most accounts besides the caller in a new group DM.
pub const MAX_OTHERS: usize = 8;
/// Longest display name, in characters.
pub const MAX_DISPLAY_NAME: usize = 80;
/// Random bytes in a generated id (hex encoded, so twice as many characters).
const ID_BYTES: usize = 6;
/// Separator inside `member_key`. Never valid in an account name.
const KEY_SEP: char = '\u{1f}';

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS group_dms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conv TEXT NOT NULL UNIQUE,
    display_name TEXT CHECK (display_name IS NULL
                             OR length(display_name) BETWEEN 1 AND 80),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    members TEXT NOT NULL,
    member_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS group_dms_member_key ON group_dms (member_key, id);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// Whether `channel` uses the reserved group-DM prefix (any case).
pub fn is_group_dm_name(channel: &str) -> bool {
    channel
        .get(..PREFIX.len())
        .is_some_and(|p| p.eq_ignore_ascii_case(PREFIX))
}

/// One group DM as returned by the API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GroupDm {
    /// Channel name, `#gdm-<id>`, lowercase.
    pub conv: String,
    /// Custom name, or `null` for the participant-list default.
    pub display_name: Option<String>,
    /// The intended members, creator included, sorted case-insensitively.
    pub members: Vec<String>,
    pub created_by: String,
    pub created_at: String,
    /// `ts` of the newest non-deleted message in the channel, or `null`.
    pub last_ts: Option<String>,
}

/// Lowercased member names joined in sorted order: the reuse lookup key.
fn member_key(members: &[String]) -> String {
    let mut keys: Vec<String> = members.iter().map(|m| m.to_ascii_lowercase()).collect();
    keys.sort();
    keys.join(&KEY_SEP.to_string())
}

/// SQL condition: group DM row `g` is visible to the lowercased account at
/// `?1`. Current event-log members see it; so does the creator while nobody
/// has joined the channel yet.
const VISIBLE: &str = "(EXISTS (SELECT 1 FROM members mb
                                 WHERE mb.channel = g.conv AND mb.account = ?1)
                       OR (lower(g.created_by) = ?1
                           AND NOT EXISTS (SELECT 1 FROM members mb
                                            WHERE mb.channel = g.conv)))";

const ROW_COLS: &str = "g.conv, g.display_name, g.members, g.created_by, g.created_at,
     (SELECT MAX(m.ts) FROM messages m
       WHERE m.conv = 'c:' || g.conv AND m.deleted = 0) AS last_ts";

fn row_to_group_dm(r: &rusqlite::Row<'_>) -> rusqlite::Result<GroupDm> {
    let members: String = r.get(2)?;
    Ok(GroupDm {
        conv: r.get(0)?,
        display_name: r.get(1)?,
        members: serde_json::from_str(&members).unwrap_or_default(),
        created_by: r.get(3)?,
        created_at: r.get(4)?,
        last_ts: r.get(5)?,
    })
}

/// The group DM `conv` if `viewer` may see it.
pub fn get_visible(conn: &Connection, conv: &str, viewer: &str) -> Result<Option<GroupDm>> {
    let sql = format!("SELECT {ROW_COLS} FROM group_dms g WHERE g.conv = ?2 AND {VISIBLE}");
    Ok(conn
        .query_row(
            &sql,
            params![viewer.to_ascii_lowercase(), conv.to_ascii_lowercase()],
            row_to_group_dm,
        )
        .optional()?)
}

/// Group DMs `viewer` may see, most recently active (or created) first.
pub fn list(conn: &Connection, viewer: &str) -> Result<Vec<GroupDm>> {
    let sql = format!(
        "SELECT {ROW_COLS} FROM group_dms g WHERE {VISIBLE}
          ORDER BY COALESCE(last_ts, g.created_at) DESC, g.id DESC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params![viewer.to_ascii_lowercase()], row_to_group_dm)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Result of [`create_or_reuse`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Created {
    pub group_dm: GroupDm,
    /// `false` when an existing unnamed group DM was returned instead.
    pub created: bool,
}

/// A fresh `#gdm-<hex>` name.
fn new_conv() -> Result<String> {
    let mut buf = [0u8; ID_BYTES];
    getrandom::fill(&mut buf).map_err(|e| anyhow::anyhow!("random id: {e}"))?;
    Ok(format!("{PREFIX}{}", crate::auth::hex(&buf)))
}

/// Create a group DM for `creator` plus `others` (already validated), or,
/// when `display_name` is `None` and an unnamed group DM with exactly the
/// same members is visible to `creator`, return that one.
pub fn create_or_reuse(
    conn: &Connection,
    creator: &str,
    others: &[String],
    display_name: Option<&str>,
) -> Result<Created> {
    let mut members: Vec<String> = others.to_vec();
    members.push(creator.to_string());
    members.sort_by_key(|m| m.to_ascii_lowercase());
    let key = member_key(&members);

    if display_name.is_none() {
        let sql = format!(
            "SELECT g.conv FROM group_dms g
              WHERE g.member_key = ?2 AND g.display_name IS NULL AND {VISIBLE}
              ORDER BY g.id LIMIT 1"
        );
        let existing: Option<String> = conn
            .query_row(
                &sql,
                params![creator.to_ascii_lowercase(), key],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(conv) = existing {
            if let Some(group_dm) = get_visible(conn, &conv, creator)? {
                return Ok(Created {
                    group_dm,
                    created: false,
                });
            }
        }
    }

    let members_json = serde_json::to_string(&members)?;
    let now = clock::now_ts();
    for _ in 0..8 {
        let conv = new_conv()?;
        let n = conn.execute(
            "INSERT OR IGNORE INTO group_dms
                 (conv, display_name, created_by, created_at, members, member_key)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![conv, display_name, creator, now, members_json, key],
        )?;
        if n == 1 {
            let group_dm = GroupDm {
                last_ts: last_ts(conn, &conv)?,
                conv,
                display_name: display_name.map(String::from),
                members,
                created_by: creator.to_string(),
                created_at: now,
            };
            return Ok(Created {
                group_dm,
                created: true,
            });
        }
    }
    anyhow::bail!("could not allocate a unique group DM name")
}

fn last_ts(conn: &Connection, conv: &str) -> Result<Option<String>> {
    Ok(conn.query_row(
        "SELECT MAX(ts) FROM messages WHERE conv = ?1 AND deleted = 0",
        params![Conv::channel(conv).key()],
        |r| r.get(0),
    )?)
}

/// Set or clear (`None`) the display name. Returns the updated row, or
/// `None` when `viewer` cannot see the group DM.
pub fn rename(
    conn: &Connection,
    conv: &str,
    viewer: &str,
    display_name: Option<&str>,
) -> Result<Option<GroupDm>> {
    if get_visible(conn, conv, viewer)?.is_none() {
        return Ok(None);
    }
    conn.execute(
        "UPDATE group_dms SET display_name = ?2 WHERE conv = ?1",
        params![conv.to_ascii_lowercase(), display_name],
    )?;
    get_visible(conn, conv, viewer)
}

// ---------------------------------------------------------------- validation

/// Trim a display name; empty means "clear". At most [`MAX_DISPLAY_NAME`]
/// characters, no control characters.
pub(crate) fn normalize_display_name(raw: Option<&str>) -> ApiResult<Option<String>> {
    let Some(name) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if name.chars().count() > MAX_DISPLAY_NAME {
        return Err(ApiError::bad_request("display_name is longer than 80 characters"));
    }
    if name.chars().any(char::is_control) {
        return Err(ApiError::bad_request("display_name has control characters"));
    }
    Ok(Some(name.to_string()))
}

/// Resolve requested member names against the configured accounts. Returns
/// the configured spellings. The caller is added separately and must not be
/// listed.
pub(crate) fn resolve_members(
    raw: &[String],
    me: &str,
    accounts: &[String],
) -> ApiResult<Vec<String>> {
    if raw.len() > MAX_OTHERS {
        return Err(ApiError::bad_request("too many members (at most 8 besides you)"));
    }
    let known: HashMap<String, &String> = accounts
        .iter()
        .map(|a| (a.to_ascii_lowercase(), a))
        .collect();
    let mut out: Vec<String> = Vec::with_capacity(raw.len());
    for name in raw {
        let name = name.trim();
        check_name(name, "bad member name")?;
        let lower = name.to_ascii_lowercase();
        if lower == me.to_ascii_lowercase() {
            return Err(ApiError::bad_request(
                "members lists the other accounts; you are always included",
            ));
        }
        if out.iter().any(|m| m.eq_ignore_ascii_case(name)) {
            return Err(ApiError::bad_request("duplicate member"));
        }
        let Some(canonical) = known.get(&lower) else {
            return Err(ApiError::bad_request("unknown account in members"));
        };
        out.push((*canonical).clone());
    }
    if out.len() < MIN_OTHERS {
        return Err(ApiError::bad_request("too few members (at least 2 besides you)"));
    }
    Ok(out)
}

/// A group DM channel name from a path: bounded, and `#gdm-` prefixed.
/// Anything else cannot be a group DM, so it is reported as not found.
fn path_conv(raw: &str) -> ApiResult<String> {
    check_name(raw, "bad group DM name")?;
    if !is_group_dm_name(raw) {
        return Err(ApiError::not_found());
    }
    Ok(raw.to_ascii_lowercase())
}

// ---------------------------------------------------------------- routes

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/group-dms", get(list_route).post(create_route))
        .route("/v1/group-dms/{conv}", get(get_route).patch(patch_route))
}

#[derive(Deserialize)]
struct CreateBody {
    members: Option<Vec<String>>,
    display_name: Option<String>,
}

async fn create_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<GroupDm>)> {
    let me = caller(&st, &headers)?;
    let req: CreateBody = json_body(&body)?;
    let raw = req
        .members
        .ok_or_else(|| ApiError::bad_request("missing members"))?;
    let others = resolve_members(&raw, &me, &st.accounts.names())?;
    let display_name = normalize_display_name(req.display_name.as_deref())?;
    let made = with_db(&st, move |c| {
        let tx = c.unchecked_transaction()?;
        let made = create_or_reuse(&tx, &me, &others, display_name.as_deref())?;
        tx.commit()?;
        Ok(made)
    })
    .await?;
    let status = if made.created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(made.group_dm)))
}

async fn list_route(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let rows = with_db(&st, move |c| list(c, &me)).await?;
    Ok(Json(json!({ "group_dms": rows })))
}

async fn get_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(conv): Path<String>,
) -> ApiResult<Json<GroupDm>> {
    let me = caller(&st, &headers)?;
    let conv = path_conv(&conv)?;
    let row = with_db(&st, move |c| get_visible(c, &conv, &me))
        .await?
        .ok_or_else(ApiError::not_found)?;
    Ok(Json(row))
}

async fn patch_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(conv): Path<String>,
    body: Bytes,
) -> ApiResult<Json<GroupDm>> {
    let me = caller(&st, &headers)?;
    let conv = path_conv(&conv)?;
    let req: Value = json_body(&body)?;
    let display_name = match req.get("display_name") {
        Some(Value::Null) => None,
        Some(Value::String(s)) => normalize_display_name(Some(s))?,
        Some(_) => return Err(ApiError::bad_request("display_name must be a string or null")),
        None => return Err(ApiError::bad_request("missing display_name")),
    };
    let row = with_db(&st, move |c| rename(c, &conv, &me, display_name.as_deref()))
        .await?
        .ok_or_else(ApiError::not_found)?;
    Ok(Json(row))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};

    /// alice, bob, carol plus dave..lena: enough for the 8-other bound.
    fn big_fx() -> Fx {
        let mut toml = String::from(crate::testutil::ACCOUNTS);
        for n in ["dave", "erin", "frank", "gina", "hank", "ivan", "judy", "kate", "lena"] {
            toml.push_str(&format!(
                "[[accounts]]\nname = \"{n}\"\npassword = \"{n}-pw\"\n"
            ));
        }
        Fx::with_accounts(&toml)
    }

    fn post(members: Value) -> Option<Value> {
        Some(json!({ "members": members }))
    }

    fn enc(conv: &str) -> String {
        conv.replace('#', "%23")
    }

    #[test]
    fn names_and_validation() {
        assert!(is_group_dm_name("#gdm-abc"));
        assert!(is_group_dm_name("#GDM-abc"));
        assert!(is_group_dm_name("#Gdm-"));
        assert!(!is_group_dm_name("#gdm"));
        assert!(!is_group_dm_name("#general"));
        assert!(!is_group_dm_name("gdm-abc"));
        assert!(!is_group_dm_name("#gd\u{e9}"));

        assert_eq!(normalize_display_name(None).unwrap(), None);
        assert_eq!(normalize_display_name(Some("  ")).unwrap(), None);
        assert_eq!(
            normalize_display_name(Some(" Launch ")).unwrap().as_deref(),
            Some("Launch")
        );
        let eighty = "\u{e9}".repeat(MAX_DISPLAY_NAME);
        assert_eq!(
            normalize_display_name(Some(&eighty)).unwrap().as_deref(),
            Some(eighty.as_str()),
            "the limit counts characters, not bytes"
        );
        assert!(normalize_display_name(Some(&"x".repeat(81))).is_err());
        assert!(normalize_display_name(Some("a\u{7}b")).is_err());

        let accounts: Vec<String> = ["Alice", "Bob", "Carol", "dave"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let v = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            resolve_members(&v(&["bob", "CAROL"]), "alice", &accounts).unwrap(),
            ["Bob", "Carol"]
        );
        for bad in [
            v(&[]),
            v(&["bob"]),
            v(&["bob", "bob"]),
            v(&["bob", "BOB"]),
            v(&["bob", "ALICE"]),
            v(&["bob", "zed"]),
            v(&["bob", ""]),
        ] {
            let e = resolve_members(&bad, "alice", &accounts).unwrap_err();
            assert_eq!(e.status, StatusCode::BAD_REQUEST, "{bad:?}");
        }
        assert_eq!(member_key(&v(&["Bob", "alice"])), member_key(&v(&["ALICE", "bob"])));
    }

    #[test]
    fn schema_is_idempotent() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        migrate(&conn).unwrap();
        migrate(&conn).unwrap();
        let made = create_or_reuse(
            &conn,
            "alice",
            &["bob".to_string(), "carol".to_string()],
            None,
        ).unwrap();
        migrate(&conn).unwrap();
        assert_eq!(
            get_visible(&conn, &made.group_dm.conv, "alice").unwrap(),
            Some(made.group_dm)
        );
        // Reopening the same file runs every migration step again.
        let path = fx._dir.path().join("db").join("h.sqlite3");
        drop(conn);
        crate::store::open(&path).unwrap();
        crate::store::open(&path).unwrap();
    }

    #[tokio::test]
    async fn create_includes_caller_and_reuses_unnamed() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let (s, b) = fx
            .send("POST", "/v1/group-dms", Some(&alice), post(json!(["bob", "Carol"])))
            .await;
        assert_eq!(s, StatusCode::CREATED, "{b}");
        let conv = b["conv"].as_str().unwrap().to_string();
        let id = conv.strip_prefix(PREFIX).unwrap();
        assert_eq!(id.len(), ID_BYTES * 2);
        assert!(id.bytes().all(|c| c.is_ascii_digit() || c.is_ascii_lowercase()));
        assert_eq!(b["members"], json!(["alice", "bob", "carol"]));
        assert_eq!(b["display_name"], Value::Null);
        assert_eq!(b["created_by"], "alice");
        assert_eq!(b["last_ts"], Value::Null);

        // Same set, any order or case: the same group DM comes back.
        let (s, again) = fx
            .send("POST", "/v1/group-dms", Some(&alice), post(json!(["CAROL", "bob"])))
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(again, b);

        // Still reused once alice has joined the channel.
        fx.feed(rec("j1", "JOIN", "alice", &conv, "", json!({})));
        let (s, again) = fx
            .send("POST", "/v1/group-dms", Some(&alice), post(json!(["bob", "carol"])))
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(again["conv"], conv.as_str());

        // Bob is listed but has not joined: not a member, so he gets his own.
        let bob = fx.login("bob").await;
        let (s, other) = fx
            .send("POST", "/v1/group-dms", Some(&bob), post(json!(["alice", "carol"])))
            .await;
        assert_eq!(s, StatusCode::CREATED);
        assert_ne!(other["conv"], conv.as_str());

        // A different set, or a named request, is a new group DM.
        let (s, _) = fx
            .send("POST", "/v1/group-dms", Some(&alice), post(json!(["bob", "carol", "x"])))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "unknown account");
        let (s, named) = fx
            .send(
                "POST",
                "/v1/group-dms",
                Some(&alice),
                Some(json!({"members": ["bob", "carol"], "display_name": "Launch"})),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED);
        assert_eq!(named["display_name"], "Launch");
        assert_ne!(named["conv"], conv.as_str());

        // Once the original is named, it is no longer reused.
        let (s, _) = fx
            .send(
                "PATCH",
                &format!("/v1/group-dms/{}", enc(&conv)),
                Some(&alice),
                Some(json!({"display_name": "Crew"})),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        let (s, fresh) = fx
            .send("POST", "/v1/group-dms", Some(&alice), post(json!(["bob", "carol"])))
            .await;
        assert_eq!(s, StatusCode::CREATED);
        assert_ne!(fresh["conv"], conv.as_str());
        assert_ne!(fresh["conv"], named["conv"]);
    }

    #[tokio::test]
    async fn member_validation_and_bounds() {
        let fx = big_fx();
        let alice = fx.login("alice").await;
        let cases: Vec<(Option<Value>, StatusCode)> = vec![
            (post(json!(["bob", "carol"])), StatusCode::CREATED),
            (
                post(json!(["bob", "carol", "dave", "erin", "frank", "gina", "hank", "ivan"])),
                StatusCode::CREATED,
            ),
            (
                post(json!([
                    "bob", "carol", "dave", "erin", "frank", "gina", "hank", "ivan", "judy"
                ])),
                StatusCode::BAD_REQUEST,
            ),
            (post(json!(["bob"])), StatusCode::BAD_REQUEST),
            (post(json!([])), StatusCode::BAD_REQUEST),
            (post(json!(["bob", "bob"])), StatusCode::BAD_REQUEST),
            (post(json!(["bob", "BOB", "carol"])), StatusCode::BAD_REQUEST),
            (post(json!(["bob", "nobody"])), StatusCode::BAD_REQUEST),
            (post(json!(["bob", "alice"])), StatusCode::BAD_REQUEST),
            (post(json!(["bob", ""])), StatusCode::BAD_REQUEST),
            (post(json!("bob,carol")), StatusCode::BAD_REQUEST),
            (post(json!([1, 2])), StatusCode::BAD_REQUEST),
            (Some(json!({})), StatusCode::BAD_REQUEST),
            (None, StatusCode::BAD_REQUEST),
            (
                Some(json!({"members": ["bob", "carol"], "display_name": "x".repeat(81)})),
                StatusCode::BAD_REQUEST,
            ),
        ];
        for (body, want) in cases {
            let shown = format!("{body:?}");
            let (s, b) = fx.send("POST", "/v1/group-dms", Some(&alice), body).await;
            assert_eq!(s, want, "{shown}: {b}");
            if s == StatusCode::BAD_REQUEST {
                assert!(b["error"].is_string());
            }
        }
        let (s, b) = fx
            .send(
                "POST",
                "/v1/group-dms",
                Some(&alice),
                post(json!(["bob", "carol", "dave", "erin", "frank", "gina", "hank", "ivan"])),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "8 others reused");
        assert_eq!(b["members"].as_array().unwrap().len(), 9);
        assert_eq!(
            fx.send("POST", "/v1/group-dms", None, post(json!(["bob", "carol"])))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn rename_and_clear() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let (_, b) = fx
            .send("POST", "/v1/group-dms", Some(&alice), post(json!(["bob", "carol"])))
            .await;
        let conv = b["conv"].as_str().unwrap().to_string();
        let uri = format!("/v1/group-dms/{}", enc(&conv));
        let upper = format!("/v1/group-dms/{}", enc(&conv.to_ascii_uppercase()));
        let patch = |name: Value| Some(json!({ "display_name": name }));

        let (s, b) = fx
            .send("PATCH", &upper, Some(&alice), patch(json!("  Launch crew ")))
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["conv"], conv.as_str());
        assert_eq!(b["display_name"], "Launch crew");
        let (_, b) = fx.get(&uri, Some(&alice)).await;
        assert_eq!(b["display_name"], "Launch crew");

        let eighty = "\u{e9}".repeat(MAX_DISPLAY_NAME);
        let (s, b) = fx.send("PATCH", &uri, Some(&alice), patch(json!(eighty))).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["display_name"], eighty.as_str());
        let (s, _) = fx
            .send("PATCH", &uri, Some(&alice), patch(json!("x".repeat(81))))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let (_, b) = fx.get(&uri, Some(&alice)).await;
        assert_eq!(b["display_name"], eighty.as_str(), "unchanged by a bad rename");

        for clear in [json!(""), json!("   "), Value::Null] {
            fx.send("PATCH", &uri, Some(&alice), patch(json!("named"))).await;
            let (s, b) = fx.send("PATCH", &uri, Some(&alice), patch(clear.clone())).await;
            assert_eq!(s, StatusCode::OK, "{clear}");
            assert_eq!(b["display_name"], Value::Null, "{clear}");
        }

        for body in [None, Some(json!({})), patch(json!(5)), Some(json!([]))] {
            let shown = format!("{body:?}");
            assert_eq!(
                fx.send("PATCH", &uri, Some(&alice), body).await.0,
                StatusCode::BAD_REQUEST,
                "{shown}"
            );
        }
        assert_eq!(
            fx.send("PATCH", &uri, None, patch(json!("x"))).await.0,
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn membership_controls_access() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;
        let (_, b) = fx
            .send("POST", "/v1/group-dms", Some(&alice), post(json!(["bob", "carol"])))
            .await;
        let conv = b["conv"].as_str().unwrap().to_string();
        let uri = format!("/v1/group-dms/{}", enc(&conv));
        let rename = Some(json!({"display_name": "x"}));
        let count = |v: &Value| v["group_dms"].as_array().unwrap().len();

        // Before anyone joins, only the creator sees it.
        assert_eq!(fx.get(&uri, Some(&alice)).await.0, StatusCode::OK);
        for who in [&bob, &carol] {
            assert_eq!(fx.get(&uri, Some(who)).await.0, StatusCode::NOT_FOUND);
            assert_eq!(
                fx.send("PATCH", &uri, Some(who), rename.clone()).await.0,
                StatusCode::NOT_FOUND
            );
            assert_eq!(count(&fx.get("/v1/group-dms", Some(who)).await.1), 0);
        }

        // JOIN grants.
        fx.feed(rec("j1", "JOIN", "alice", &conv, "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", &conv, "", json!({})));
        let (s, b) = fx.get(&uri, Some(&bob)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["members"], json!(["alice", "bob", "carol"]));
        assert_eq!(
            fx.send("PATCH", &uri, Some(&bob), rename.clone()).await.0,
            StatusCode::OK
        );
        assert_eq!(fx.get(&uri, Some(&carol)).await.0, StatusCode::NOT_FOUND);

        // last_ts follows channel messages.
        fx.feed(rec("m1", "PRIVMSG", "bob", &conv, "hi all", json!({})));
        let (_, list) = fx.get("/v1/group-dms", Some(&alice)).await;
        assert_eq!(count(&list), 1);
        assert_eq!(list["group_dms"][0]["conv"], conv.as_str());
        assert_eq!(list["group_dms"][0]["last_ts"], "2026-12-28T15:04:05.123Z");
        assert_eq!(list["group_dms"][0]["display_name"], "x");

        // PART and KICK revoke, including for the creator.
        fx.feed(rec("p1", "PART", "alice", &conv, "", json!({})));
        assert_eq!(fx.get(&uri, Some(&alice)).await.0, StatusCode::NOT_FOUND);
        assert_eq!(count(&fx.get("/v1/group-dms", Some(&alice)).await.1), 0);
        fx.feed(rec("j3", "JOIN", "carol", &conv, "", json!({})));
        assert_eq!(fx.get(&uri, Some(&carol)).await.0, StatusCode::OK);
        fx.feed(rec("k1", "KICK", "carol", &conv, "", json!({})));
        assert_eq!(fx.get(&uri, Some(&carol)).await.0, StatusCode::NOT_FOUND);
        assert_eq!(
            fx.send("PATCH", &uri, Some(&carol), rename.clone()).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(fx.get(&uri, Some(&bob)).await.0, StatusCode::OK);

        // Unknown group DMs and ordinary channels are not found; junk is 400.
        fx.feed(rec("j4", "JOIN", "bob", "#lab", "", json!({})));
        for path in ["/v1/group-dms/%23gdm-nope", "/v1/group-dms/%23lab"] {
            assert_eq!(fx.get(path, Some(&bob)).await.0, StatusCode::NOT_FOUND, "{path}");
        }
        let long = format!("/v1/group-dms/%23gdm-{}", "a".repeat(300));
        assert_eq!(fx.get(&long, Some(&bob)).await.0, StatusCode::BAD_REQUEST);
        assert_eq!(fx.get(&uri, None).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(fx.get("/v1/group-dms", None).await.0, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn group_dm_channels_are_hidden_from_channel_list() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let (_, b) = fx
            .send("POST", "/v1/group-dms", Some(&alice), post(json!(["bob", "carol"])))
            .await;
        let conv = b["conv"].as_str().unwrap().to_string();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "alice", &conv, "", json!({})));
        fx.feed(rec("j3", "JOIN", "alice", "#GDM-Legacy", "", json!({})));
        fx.feed(rec("j4", "JOIN", "alice", "#gdmx", "", json!({})));
        let (s, b) = fx.get("/v1/channels", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b, json!({"channels": ["#gdmx", "#lab"]}));
        // Still readable as a conversation by members.
        let (s, _) = fx
            .get(&format!("/v1/messages?conv={}", enc(&conv)), Some(&alice))
            .await;
        assert_eq!(s, StatusCode::OK);
        let (_, list) = fx.get("/v1/group-dms", Some(&alice)).await;
        assert_eq!(list["group_dms"][0]["conv"], conv.as_str());
    }
}
