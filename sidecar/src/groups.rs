//! User groups: `@handle` mentions that notify a list of accounts.
//!
//! - A handle matches `[A-Za-z0-9_-]{1,32}` (the mention charset), is stored
//!   lowercased, and is never a broadcast word (`channel`, `everyone`,
//!   `here`) or a configured login account name.
//! - Groups come from the config file (`[[groups]]`, synced at startup and
//!   read-only over the API) or from `PUT /v1/groups/{handle}` by an account
//!   listed in `group_admins`. The event log does not carry channel modes,
//!   so the sidecar cannot see IRC channel operators; `group_admins` is the
//!   only management right.
//! - Ingest expands `@handle` into Activity `mention` items for group
//!   members who can see the conversation (`activity` module). Membership in
//!   a group grants no access to anything.
//! - Every signed-in account may list groups, so the client can offer the
//!   handles in `@` autocomplete.

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, put};
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::activity::{is_broadcast_word, BROADCAST_WORDS};
use crate::api::{caller, json_body, with_db, ApiError, ApiResult, Shared};
use crate::clock;
use crate::config::GroupConfig;

/// Longest group handle, in bytes.
pub const MAX_HANDLE: usize = 32;
/// Longest member account name, in bytes.
pub const MAX_MEMBER: usize = 64;
/// Most members in one group.
pub const MAX_MEMBERS: usize = 500;
/// Most groups in total.
pub const MAX_GROUPS: i64 = 200;
/// Longest description, in characters.
pub const MAX_DESCRIPTION: usize = 200;
/// Default member count at which the client asks before `@channel` /
/// `@everyone`.
pub const DEFAULT_CONFIRM_THRESHOLD: u32 = 20;
/// Largest accepted `PUT` body.
const MAX_BODY: usize = 64 * 1024;

pub const SOURCE_CONFIG: &str = "config";
pub const SOURCE_API: &str = "api";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS user_groups (
    handle TEXT PRIMARY KEY,
    description TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'api',
    updated_by TEXT,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS user_group_members (
    handle TEXT NOT NULL,
    account TEXT NOT NULL,
    PRIMARY KEY (handle, account)
) WITHOUT ROWID;
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// Group settings from the config file.
#[derive(Debug, Clone)]
pub struct Settings {
    /// Lowercased accounts that may create, change, and delete groups.
    admins: Vec<String>,
    /// Member count at which the client confirms `@channel` / `@everyone`;
    /// 0 turns the prompt off.
    pub confirm_threshold: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            admins: Vec::new(),
            confirm_threshold: DEFAULT_CONFIRM_THRESHOLD,
        }
    }
}

impl Settings {
    pub fn new(admins: &[String], confirm_threshold: u32) -> Self {
        let mut admins: Vec<String> = admins.iter().map(|a| a.to_ascii_lowercase()).collect();
        admins.sort();
        admins.dedup();
        Self {
            admins,
            confirm_threshold,
        }
    }

    pub fn from_config(cfg: &crate::Config) -> Self {
        Self::new(&cfg.group_admins, cfg.broadcast_confirm_threshold)
    }

    pub fn is_admin(&self, account: &str) -> bool {
        let account = account.to_ascii_lowercase();
        self.admins.contains(&account)
    }
}

/// Whether `handle` has the mention charset and length (any case).
pub fn valid_handle(handle: &str) -> bool {
    (1..=MAX_HANDLE).contains(&handle.len())
        && handle
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// The lowercased handle, or why it cannot be a group handle.
pub fn check_handle(handle: &str) -> Result<String, &'static str> {
    if !valid_handle(handle) {
        return Err("bad group handle (use 1-32 of A-Z a-z 0-9 _ -)");
    }
    let lower = handle.to_ascii_lowercase();
    if is_broadcast_word(&lower) {
        return Err("group handle is a reserved broadcast word");
    }
    Ok(lower)
}

fn valid_member(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_MEMBER
        && !name
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, ',' | '@' | '#' | '!' | ':'))
}

/// Lowercased, sorted, de-duplicated members, or why the list is refused.
pub fn normalize_members(members: &[String]) -> Result<Vec<String>, &'static str> {
    if members.len() > MAX_MEMBERS {
        return Err("too many group members");
    }
    let mut out = Vec::with_capacity(members.len());
    for m in members {
        if !valid_member(m) {
            return Err("bad group member account name");
        }
        out.push(m.to_ascii_lowercase());
    }
    out.sort();
    out.dedup();
    Ok(out)
}

fn check_description(d: &str) -> Result<(), &'static str> {
    if d.chars().count() > MAX_DESCRIPTION || d.chars().any(char::is_control) {
        return Err("bad group description");
    }
    Ok(())
}

/// Check one `[[groups]]` entry from the config file.
pub fn check_config(g: &GroupConfig) -> Result<(String, Vec<String>), &'static str> {
    let handle = check_handle(&g.handle)?;
    let members = normalize_members(&g.members)?;
    check_description(&g.description)?;
    Ok((handle, members))
}

/// A group as returned by the API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Group {
    pub handle: String,
    pub description: String,
    pub members: Vec<String>,
    /// `config` (read-only over the API) or `api`.
    pub source: String,
    pub updated_by: Option<String>,
    pub updated_at: String,
}

fn members_rows(conn: &Connection, handle: &str) -> Result<Vec<String>> {
    let mut stmt = conn
        .prepare("SELECT account FROM user_group_members WHERE handle = ?1 ORDER BY account")?;
    let rows = stmt
        .query_map(params![handle], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(rows)
}

/// Members of group `handle` (any case), or `None` when there is no such
/// group. Used by ingest for every `@name` in a message, so a name that
/// cannot be a handle returns at once.
pub fn members_of(conn: &Connection, handle: &str) -> Result<Option<Vec<String>>> {
    if !valid_handle(handle) {
        return Ok(None);
    }
    let handle = handle.to_ascii_lowercase();
    let exists: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM user_groups WHERE handle = ?1)",
        params![handle],
        |r| r.get(0),
    )?;
    if !exists {
        return Ok(None);
    }
    members_rows(conn, &handle).map(Some)
}

/// One group by lowercased handle.
pub fn load(conn: &Connection, handle: &str) -> Result<Option<Group>> {
    let row = conn
        .query_row(
            "SELECT handle, description, source, updated_by, updated_at
               FROM user_groups WHERE handle = ?1",
            params![handle],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, String>(4)?,
                ))
            },
        )
        .optional()?;
    let Some((handle, description, source, updated_by, updated_at)) = row else {
        return Ok(None);
    };
    let members = members_rows(conn, &handle)?;
    Ok(Some(Group {
        handle,
        description,
        members,
        source,
        updated_by,
        updated_at,
    }))
}

/// Every group, by handle.
pub fn list(conn: &Connection) -> Result<Vec<Group>> {
    let mut stmt = conn.prepare("SELECT handle FROM user_groups ORDER BY handle")?;
    let handles = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut out = Vec::with_capacity(handles.len());
    for h in handles {
        if let Some(g) = load(conn, &h)? {
            out.push(g);
        }
    }
    Ok(out)
}

/// Create or replace group `handle` (already checked and lowercased).
pub fn upsert(
    conn: &Connection,
    handle: &str,
    description: &str,
    members: &[String],
    source: &str,
    by: Option<&str>,
) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO user_groups (handle, description, source, updated_by, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![handle, description, source, by, clock::now_ts()],
    )?;
    conn.execute(
        "DELETE FROM user_group_members WHERE handle = ?1",
        params![handle],
    )?;
    let mut stmt = conn.prepare(
        "INSERT OR IGNORE INTO user_group_members (handle, account) VALUES (?1, ?2)",
    )?;
    for m in members {
        stmt.execute(params![handle, m])?;
    }
    Ok(())
}

/// Delete group `handle`. Returns whether it existed.
pub fn remove(conn: &Connection, handle: &str) -> Result<bool> {
    conn.execute(
        "DELETE FROM user_group_members WHERE handle = ?1",
        params![handle],
    )?;
    Ok(conn.execute("DELETE FROM user_groups WHERE handle = ?1", params![handle])? > 0)
}

/// Make the database match the config file's `[[groups]]`: config groups
/// are created or replaced (taking over an API group of the same handle),
/// and config groups no longer in the file are deleted. API groups are left
/// alone. Entries are already validated by `Config`.
pub fn sync_config(conn: &Connection, groups: &[GroupConfig]) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    let mut keep = Vec::with_capacity(groups.len());
    for g in groups {
        let (handle, members) = check_config(g).map_err(|e| anyhow::anyhow!("[[groups]]: {e}"))?;
        upsert(&tx, &handle, &g.description, &members, SOURCE_CONFIG, None)?;
        keep.push(handle);
    }
    let mut stmt = tx.prepare("SELECT handle FROM user_groups WHERE source = ?1")?;
    let stale = stmt
        .query_map(params![SOURCE_CONFIG], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    for h in stale {
        if !keep.contains(&h) {
            remove(&tx, &h)?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub fn routes() -> Router<Shared> {
    Router::new().route("/v1/groups", get(list_groups)).route(
        "/v1/groups/{handle}",
        put(put_group)
            .delete(delete_group)
            .layer(DefaultBodyLimit::max(MAX_BODY)),
    )
}

async fn list_groups(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let groups = with_db(&st, list).await?;
    Ok(Json(json!({
        "groups": groups,
        "can_manage": st.groups.is_admin(&me),
        "broadcast_words": BROADCAST_WORDS,
        "broadcast_confirm_threshold": st.groups.confirm_threshold,
    })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PutBody {
    members: Vec<String>,
    #[serde(default)]
    description: String,
}

fn forbidden() -> ApiError {
    ApiError::new(StatusCode::FORBIDDEN, "only group admins can change groups")
}

fn config_owned() -> ApiError {
    ApiError::new(
        StatusCode::CONFLICT,
        "group is defined in the config file; edit [[groups]] there",
    )
}

enum Put {
    Created(Group),
    Replaced(Group),
    ConfigOwned,
    TooMany,
}

async fn put_group(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(raw): Path<String>,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let me = caller(&st, &headers)?;
    if !st.groups.is_admin(&me) {
        return Err(forbidden());
    }
    let handle = check_handle(&raw).map_err(ApiError::bad_request)?;
    if st
        .accounts
        .names()
        .iter()
        .any(|n| n.eq_ignore_ascii_case(&handle))
    {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "group handle is an account name",
        ));
    }
    let req: PutBody = json_body(&body)?;
    let members = normalize_members(&req.members).map_err(ApiError::bad_request)?;
    check_description(&req.description).map_err(ApiError::bad_request)?;
    let outcome = with_db(&st, move |c| {
        let existing = load(c, &handle)?;
        match &existing {
            Some(g) if g.source == SOURCE_CONFIG => return Ok(Put::ConfigOwned),
            None => {
                let n: i64 = c.query_row("SELECT COUNT(*) FROM user_groups", [], |r| r.get(0))?;
                if n >= MAX_GROUPS {
                    return Ok(Put::TooMany);
                }
            }
            Some(_) => {}
        }
        upsert(c, &handle, &req.description, &members, SOURCE_API, Some(me.as_str()))?;
        let g = load(c, &handle)?.ok_or_else(|| anyhow::anyhow!("group vanished"))?;
        Ok(if existing.is_some() {
            Put::Replaced(g)
        } else {
            Put::Created(g)
        })
    })
    .await?;
    match outcome {
        Put::Created(g) => Ok((StatusCode::CREATED, Json(json!(g)))),
        Put::Replaced(g) => Ok((StatusCode::OK, Json(json!(g)))),
        Put::ConfigOwned => Err(config_owned()),
        Put::TooMany => Err(ApiError::new(StatusCode::CONFLICT, "too many groups")),
    }
}

enum Delete {
    Done,
    NotFound,
    ConfigOwned,
}

async fn delete_group(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(raw): Path<String>,
) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    if !st.groups.is_admin(&me) {
        return Err(forbidden());
    }
    if !valid_handle(&raw) {
        return Err(ApiError::not_found());
    }
    let handle = raw.to_ascii_lowercase();
    let outcome = with_db(&st, move |c| {
        match load(c, &handle)? {
            None => return Ok(Delete::NotFound),
            Some(g) if g.source == SOURCE_CONFIG => return Ok(Delete::ConfigOwned),
            Some(_) => {}
        }
        remove(c, &handle)?;
        Ok(Delete::Done)
    })
    .await?;
    match outcome {
        Delete::Done => Ok(StatusCode::NO_CONTENT),
        Delete::NotFound => Err(ApiError::not_found()),
        Delete::ConfigOwned => Err(config_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::activity::{feed, MENTION};
    use crate::testutil::{rec, Fx};

    fn cfg_group(handle: &str, members: &[&str]) -> GroupConfig {
        GroupConfig {
            handle: handle.into(),
            members: members.iter().map(|m| m.to_string()).collect(),
            description: String::new(),
        }
    }

    #[test]
    fn handles_and_members() {
        assert_eq!(check_handle("On-Call_1"), Ok("on-call_1".into()));
        let long = "x".repeat(MAX_HANDLE + 1);
        for bad in ["", "a b", "a.b", "é", "x@y", long.as_str()] {
            assert!(check_handle(bad).is_err(), "{bad}");
        }
        for reserved in ["channel", "Everyone", "HERE"] {
            assert_eq!(
                check_handle(reserved),
                Err("group handle is a reserved broadcast word")
            );
        }
        let m = normalize_members(&["Bob".into(), "alice".into(), "bob".into()]).unwrap();
        assert_eq!(m, ["alice", "bob"]);
        for bad in ["", "a b", "a@b", "#x", "a,b"] {
            assert!(normalize_members(&[bad.into()]).is_err(), "{bad}");
        }
        let many: Vec<String> = (0..=MAX_MEMBERS).map(|i| format!("u{i}")).collect();
        assert!(normalize_members(&many).is_err());
        let s = Settings::new(&["Alice".into()], 5);
        assert!(s.is_admin("ALICE"));
        assert!(!s.is_admin("bob"));
        assert_eq!(Settings::default().confirm_threshold, DEFAULT_CONFIRM_THRESHOLD);
    }

    #[test]
    fn config_sync_creates_replaces_and_prunes() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        upsert(&conn, "design", "", &["carol".into()], SOURCE_API, Some("alice")).unwrap();
        upsert(&conn, "oncall", "", &["carol".into()], SOURCE_API, Some("alice")).unwrap();
        sync_config(&conn, &[cfg_group("OnCall", &["Bob", "alice"]), cfg_group("ops", &[])])
            .unwrap();
        let g = load(&conn, "oncall").unwrap().unwrap();
        assert_eq!(g.source, SOURCE_CONFIG, "config takes over the handle");
        assert_eq!(g.members, ["alice", "bob"]);
        assert!(g.updated_by.is_none());
        assert_eq!(members_of(&conn, "OPS").unwrap(), Some(vec![]));
        // Dropped from the file: config group deleted, API group kept.
        sync_config(&conn, &[cfg_group("oncall", &["bob"])]).unwrap();
        assert!(load(&conn, "ops").unwrap().is_none());
        assert_eq!(load(&conn, "design").unwrap().unwrap().source, SOURCE_API);
        let handles: Vec<String> = list(&conn).unwrap().into_iter().map(|g| g.handle).collect();
        assert_eq!(handles, ["design", "oncall"]);
        assert!(members_of(&conn, "nope").unwrap().is_none());
        assert!(members_of(&conn, "not a handle").unwrap().is_none());
        assert!(sync_config(&conn, &[cfg_group("here", &[])]).is_err());
    }

    #[test]
    fn group_mentions_notify_members_who_can_see_the_conversation() {
        let fx = Fx::new();
        {
            let conn = fx.state.db.lock().unwrap();
            upsert(
                &conn,
                "design",
                "",
                &["alice".into(), "bob".into(), "carol".into()],
                SOURCE_API,
                None,
            )
            .unwrap();
        }
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        // carol is in the group but not in #lab; alice is the sender.
        fx.feed(rec("c1", "PRIVMSG", "alice", "#lab", "ping @Design and @bob", json!({})));
        // @design together with @channel: bob gets one item, the mention.
        fx.feed(rec("j3", "JOIN", "carol", "#lab", "", json!({})));
        fx.feed(rec("c2", "PRIVMSG", "alice", "#lab", "@channel @design", json!({})));
        // In a DM only the parties can be notified.
        fx.feed(rec("d1", "PRIVMSG", "alice", "bob", "@design hi", json!({})));
        let conn = fx.state.db.lock().unwrap();
        let kinds = |who: &str| -> Vec<(String, String)> {
            feed(&conn, who, None, 50)
                .unwrap()
                .items
                .into_iter()
                .map(|i| (i.kind, i.msgid))
                .collect()
        };
        let k = |kind: &str, msgid: &str| (kind.to_string(), msgid.to_string());
        assert_eq!(
            kinds("bob"),
            [k(MENTION, "d1"), k(MENTION, "c2"), k(MENTION, "c1")]
        );
        assert_eq!(kinds("carol"), [k(MENTION, "c2")]);
        assert!(kinds("alice").is_empty(), "the sender is never notified");
    }

    #[tokio::test]
    async fn routes_and_authz() {
        let fx = Fx::with_groups(Settings::new(&["alice".into()], 7));
        {
            let conn = fx.state.db.lock().unwrap();
            sync_config(&conn, &[cfg_group("ops", &["bob"])]).unwrap();
        }
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let body = json!({"members": ["Bob", "carol"], "description": "Design team"});

        assert_eq!(fx.get("/v1/groups", None).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            fx.send("PUT", "/v1/groups/design", None, Some(body.clone())).await.0,
            StatusCode::UNAUTHORIZED
        );
        // Not an admin.
        assert_eq!(
            fx.send("PUT", "/v1/groups/design", Some(&bob), Some(body.clone())).await.0,
            StatusCode::FORBIDDEN
        );
        let (s, g) = fx
            .send("PUT", "/v1/groups/Design", Some(&alice), Some(body.clone()))
            .await;
        assert_eq!(s, StatusCode::CREATED, "{g}");
        assert_eq!(g["handle"], "design");
        assert_eq!(g["members"], json!(["bob", "carol"]));
        assert_eq!(g["source"], "api");
        assert_eq!(g["updated_by"], "alice");
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/groups/design",
                Some(&alice),
                Some(json!({"members": ["bob"]})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "replace");

        // Everyone signed in may list.
        let (s, b) = fx.get("/v1/groups", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["can_manage"], false);
        assert_eq!(b["broadcast_confirm_threshold"], 7);
        assert_eq!(b["broadcast_words"], json!(["channel", "everyone", "here"]));
        assert_eq!(b["groups"][0]["handle"], "design");
        assert_eq!(b["groups"][0]["members"], json!(["bob"]));
        assert_eq!(b["groups"][1]["handle"], "ops");
        assert_eq!(b["groups"][1]["source"], "config");
        assert_eq!(fx.get("/v1/groups", Some(&alice)).await.1["can_manage"], true);

        // Bad requests.
        for (path, body, want) in [
            ("/v1/groups/channel", json!({"members": []}), StatusCode::BAD_REQUEST),
            ("/v1/groups/Everyone", json!({"members": []}), StatusCode::BAD_REQUEST),
            ("/v1/groups/here", json!({"members": []}), StatusCode::BAD_REQUEST),
            ("/v1/groups/a.b", json!({"members": []}), StatusCode::BAD_REQUEST),
            ("/v1/groups/x", json!({}), StatusCode::BAD_REQUEST),
            ("/v1/groups/x", json!({"members": ["a b"]}), StatusCode::BAD_REQUEST),
            ("/v1/groups/x", json!({"members": [], "extra": 1}), StatusCode::BAD_REQUEST),
            ("/v1/groups/carol", json!({"members": []}), StatusCode::CONFLICT),
            ("/v1/groups/ops", json!({"members": []}), StatusCode::CONFLICT),
        ] {
            let (s, b) = fx.send("PUT", path, Some(&alice), Some(body)).await;
            assert_eq!(s, want, "{path} {b}");
        }

        // Delete.
        assert_eq!(
            fx.send("DELETE", "/v1/groups/design", Some(&bob), None).await.0,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            fx.send("DELETE", "/v1/groups/ops", Some(&alice), None).await.0,
            StatusCode::CONFLICT
        );
        assert_eq!(
            fx.send("DELETE", "/v1/groups/DESIGN", Some(&alice), None).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            fx.send("DELETE", "/v1/groups/design", Some(&alice), None).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.send("DELETE", "/v1/groups/a.b", Some(&alice), None).await.0,
            StatusCode::NOT_FOUND
        );
        let (_, b) = fx.get("/v1/groups", Some(&bob)).await;
        assert_eq!(b["groups"].as_array().unwrap().len(), 1);
    }
}
