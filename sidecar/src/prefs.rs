//! Per-conversation mutes and account-level notification preferences.
//!
//! - A mute is keyed by `(account, conv)` and carries `mute_mentions`. A
//!   plain mute (`mute_mentions = false`) silences every push for that
//!   conversation and hides its unread badge in the client. With
//!   `mute_mentions = true` the conversation is still muted, but
//!   mention-like Activity kinds (`mention`, `broadcast`, `here`) still
//!   push, and a direct mention still shows its badge.
//! - Notification preferences are one row per account: `dnd_until` (pause
//!   everything until then), daily quiet hours `quiet_start`..`quiet_end`
//!   (`HH:MM`) in `quiet_tz` (a fixed UTC offset), and `desktop_mode`
//!   (`all`, `mentions`, or `none`).
//!
//! Every read and write is scoped to the caller; no route takes an account
//! name. [`crate::push::suppressed`] reads both tables.

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, put};
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::api::{caller, json_body, parse_conv, with_db, ApiError, ApiResult, Shared};
use crate::clock;
use crate::push::{now_ms, parse_ts};
use crate::store::Conv;

/// Most mutes one account may keep.
pub const MAX_MUTES: i64 = 1000;
/// Accepted `desktop_mode` values; the first is the default.
pub const DESKTOP_MODES: [&str; 3] = ["all", "mentions", "none"];
/// Largest `quiet_tz` offset, in minutes (UTC+14:00).
pub const MAX_TZ_OFFSET_MIN: i32 = 14 * 60;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS mutes (
    account TEXT NOT NULL,
    conv TEXT NOT NULL,
    mute_mentions INTEGER NOT NULL DEFAULT 0,
    created TEXT NOT NULL,
    PRIMARY KEY (account, conv)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS notification_prefs (
    account TEXT NOT NULL PRIMARY KEY,
    dnd_until TEXT,
    quiet_start TEXT,
    quiet_end TEXT,
    quiet_tz TEXT,
    desktop_mode TEXT NOT NULL DEFAULT 'all',
    updated_at TEXT NOT NULL
) WITHOUT ROWID;
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

// ---------------------------------------------------------------- mutes

/// One mute, labelled for its owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Mute {
    /// `#channel` or `@peer`, as seen by the owner.
    pub conv: String,
    pub mute_mentions: bool,
    pub created: String,
}

/// `Some(mute_mentions)` when `account` muted the conversation `conv_key`.
pub fn mute_state(conn: &Connection, account: &str, conv_key: &str) -> Result<Option<bool>> {
    Ok(conn
        .query_row(
            "SELECT mute_mentions FROM mutes WHERE account = ?1 AND conv = ?2",
            params![account.to_ascii_lowercase(), conv_key],
            |r| r.get::<_, bool>(0),
        )
        .optional()?)
}

/// What [`set_mute`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MuteOutcome {
    Stored(Mute),
    /// The account already has [`MAX_MUTES`] other mutes.
    Full,
}

/// Mute `conv` for `account` (or change `mute_mentions` of an existing mute).
pub fn set_mute(
    conn: &Connection,
    account: &str,
    conv: &Conv,
    mute_mentions: bool,
) -> Result<MuteOutcome> {
    let me = account.to_ascii_lowercase();
    let key = conv.key();
    if mute_state(conn, &me, &key)?.is_none() {
        let n: i64 = conn.query_row(
            "SELECT COUNT(*) FROM mutes WHERE account = ?1",
            params![me],
            |r| r.get(0),
        )?;
        if n >= MAX_MUTES {
            return Ok(MuteOutcome::Full);
        }
    }
    conn.execute(
        "INSERT INTO mutes (account, conv, mute_mentions, created) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (account, conv) DO UPDATE SET mute_mentions = excluded.mute_mentions",
        params![me, key, mute_mentions, clock::now_ts()],
    )?;
    let created: String = conn.query_row(
        "SELECT created FROM mutes WHERE account = ?1 AND conv = ?2",
        params![me, key],
        |r| r.get(0),
    )?;
    Ok(MuteOutcome::Stored(Mute {
        conv: conv.label(&me),
        mute_mentions,
        created,
    }))
}

/// Unmute; `true` if there was a mute.
pub fn unmute(conn: &Connection, account: &str, conv: &Conv) -> Result<bool> {
    let n = conn.execute(
        "DELETE FROM mutes WHERE account = ?1 AND conv = ?2",
        params![account.to_ascii_lowercase(), conv.key()],
    )?;
    Ok(n > 0)
}

/// Every mute of `account`, oldest first.
pub fn list_mutes(conn: &Connection, account: &str) -> Result<Vec<Mute>> {
    let me = account.to_ascii_lowercase();
    let mut stmt = conn.prepare(
        "SELECT conv, mute_mentions, created FROM mutes WHERE account = ?1
          ORDER BY created, conv",
    )?;
    let rows = stmt
        .query_map(params![me], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?, r.get::<_, String>(2)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .filter_map(|(key, mute_mentions, created)| {
            Conv::from_key(&key).map(|c| Mute {
                conv: c.label(&me),
                mute_mentions,
                created,
            })
        })
        .collect())
}

// ---------------------------------------------------------------- preferences

/// One account's notification preferences. Absent fields are `null`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Prefs {
    /// RFC 3339 (UTC); notifications pause until then.
    pub dnd_until: Option<String>,
    /// `HH:MM`, start of daily quiet hours (inclusive).
    pub quiet_start: Option<String>,
    /// `HH:MM`, end of daily quiet hours (exclusive).
    pub quiet_end: Option<String>,
    /// `UTC` or `+HH:MM` / `-HH:MM`: the offset quiet hours are read in.
    pub quiet_tz: Option<String>,
    /// `all`, `mentions`, or `none`.
    pub desktop_mode: String,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            dnd_until: None,
            quiet_start: None,
            quiet_end: None,
            quiet_tz: None,
            desktop_mode: DESKTOP_MODES[0].to_string(),
        }
    }
}

/// Minutes after midnight for `HH:MM` (00:00..23:59).
pub fn parse_hhmm(s: &str) -> Option<u32> {
    let b = s.as_bytes();
    if b.len() != 5 || b[2] != b':' {
        return None;
    }
    let digits = |r: std::ops::Range<usize>| -> Option<u32> {
        let part = s.get(r)?;
        if !part.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        part.parse().ok()
    };
    let (h, m) = (digits(0..2)?, digits(3..5)?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}

/// Offset east of UTC in minutes for `UTC`, `Z`, or `+HH:MM` / `-HH:MM`.
pub fn parse_tz(s: &str) -> Option<i32> {
    if s.eq_ignore_ascii_case("utc") || s.eq_ignore_ascii_case("z") {
        return Some(0);
    }
    let b = s.as_bytes();
    if b.len() != 6 || !matches!(b[0], b'+' | b'-') {
        return None;
    }
    let minutes = parse_hhmm(&s[1..])? as i32;
    if minutes > MAX_TZ_OFFSET_MIN {
        return None;
    }
    Some(if b[0] == b'-' { -minutes } else { minutes })
}

impl Prefs {
    /// `dnd_until` is in the future.
    pub fn dnd_on(&self, now: i64) -> bool {
        self.dnd_until
            .as_deref()
            .and_then(parse_ts)
            .is_some_and(|until| until > now)
    }

    /// `now` falls inside today's quiet hours (a window may wrap past
    /// midnight; equal start and end is an empty window).
    pub fn quiet_on(&self, now: i64) -> bool {
        let (Some(start), Some(end)) = (
            self.quiet_start.as_deref().and_then(parse_hhmm),
            self.quiet_end.as_deref().and_then(parse_hhmm),
        ) else {
            return false;
        };
        if start == end {
            return false;
        }
        let offset = self.quiet_tz.as_deref().and_then(parse_tz).unwrap_or(0) as i64;
        let minute = (now.div_euclid(60_000) + offset).rem_euclid(1440) as u32;
        if start < end {
            start <= minute && minute < end
        } else {
            minute >= start || minute < end
        }
    }

    /// Do-not-disturb or quiet hours right now: the client's crescent, and
    /// every push is held back.
    pub fn paused(&self, now: i64) -> bool {
        self.dnd_on(now) || self.quiet_on(now)
    }

    /// The stored fields plus `dnd_active` and `quiet_active` at `now`.
    pub fn to_json(&self, now: i64) -> Value {
        let mut v = json!(self);
        v["dnd_active"] = Value::from(self.paused(now));
        v["quiet_active"] = Value::from(self.quiet_on(now));
        v
    }
}

/// `account`'s preferences, or the defaults.
pub fn get_prefs(conn: &Connection, account: &str) -> Result<Prefs> {
    Ok(conn
        .query_row(
            "SELECT dnd_until, quiet_start, quiet_end, quiet_tz, desktop_mode
               FROM notification_prefs WHERE account = ?1",
            params![account.to_ascii_lowercase()],
            |r| {
                Ok(Prefs {
                    dnd_until: r.get(0)?,
                    quiet_start: r.get(1)?,
                    quiet_end: r.get(2)?,
                    quiet_tz: r.get(3)?,
                    desktop_mode: r.get(4)?,
                })
            },
        )
        .optional()?
        .unwrap_or_default())
}

/// Store `account`'s preferences (already validated).
pub fn put_prefs(conn: &Connection, account: &str, p: &Prefs) -> Result<()> {
    conn.execute(
        "INSERT INTO notification_prefs
                (account, dnd_until, quiet_start, quiet_end, quiet_tz, desktop_mode, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (account) DO UPDATE SET
            dnd_until = excluded.dnd_until, quiet_start = excluded.quiet_start,
            quiet_end = excluded.quiet_end, quiet_tz = excluded.quiet_tz,
            desktop_mode = excluded.desktop_mode, updated_at = excluded.updated_at",
        params![
            account.to_ascii_lowercase(),
            p.dnd_until,
            p.quiet_start,
            p.quiet_end,
            p.quiet_tz,
            p.desktop_mode,
            clock::now_ts()
        ],
    )?;
    Ok(())
}

/// Whether `account` is in do-not-disturb or quiet hours at `now`.
pub fn dnd_active(conn: &Connection, account: &str, now: i64) -> Result<bool> {
    Ok(get_prefs(conn, account)?.paused(now))
}

/// Apply a `PUT /v1/preferences/notifications` body to `cur`. Fields that
/// are absent keep their value; `null` clears one (`desktop_mode` back to
/// `all`).
pub fn apply_update(cur: &Prefs, body: &Map<String, Value>) -> Result<Prefs, &'static str> {
    let mut p = cur.clone();
    for (k, v) in body {
        let text = match v {
            Value::Null => None,
            Value::String(s) => Some(s.trim().to_string()),
            _ => return Err("preference values must be strings or null"),
        };
        match k.as_str() {
            "dnd_until" => {
                p.dnd_until = match text.filter(|s| !s.is_empty()) {
                    None => None,
                    Some(s) => Some(clock::format_ts(
                        parse_ts(&s).ok_or("dnd_until must be an RFC 3339 time")?,
                    )),
                }
            }
            "quiet_start" | "quiet_end" => {
                let t = text.filter(|s| !s.is_empty());
                if t.as_deref().is_some_and(|s| parse_hhmm(s).is_none()) {
                    return Err("quiet hours must be HH:MM");
                }
                if k == "quiet_start" {
                    p.quiet_start = t;
                } else {
                    p.quiet_end = t;
                }
            }
            "quiet_tz" => {
                let t = text.filter(|s| !s.is_empty());
                if t.as_deref().is_some_and(|s| parse_tz(s).is_none()) {
                    return Err("quiet_tz must be UTC or +HH:MM / -HH:MM");
                }
                p.quiet_tz = t;
            }
            "desktop_mode" => {
                let t = text.filter(|s| !s.is_empty());
                p.desktop_mode = match t {
                    None => DESKTOP_MODES[0].to_string(),
                    Some(m) if DESKTOP_MODES.contains(&m.as_str()) => m,
                    Some(_) => return Err("desktop_mode must be all, mentions, or none"),
                };
            }
            _ => return Err("unknown preference"),
        }
    }
    if p.quiet_start.is_some() != p.quiet_end.is_some() {
        return Err("set both quiet_start and quiet_end, or neither");
    }
    Ok(p)
}

// ---------------------------------------------------------------- routes

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/mutes", get(list_route))
        .route("/v1/mutes/{conv}", put(mute_route).delete(unmute_route))
        .route(
            "/v1/preferences/notifications",
            get(get_prefs_route).put(put_prefs_route),
        )
}

async fn list_route(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let mutes = with_db(&st, move |c| list_mutes(c, &me)).await?;
    Ok(Json(json!({ "mutes": mutes })))
}

#[derive(Deserialize)]
struct MuteBody {
    #[serde(default)]
    mute_mentions: bool,
}

async fn mute_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(raw): Path<String>,
    body: Bytes,
) -> ApiResult<Json<Mute>> {
    let me = caller(&st, &headers)?;
    let conv = parse_conv(Some(raw.as_str()), &me)?;
    let b: MuteBody = json_body(&body)?;
    let out = with_db(&st, move |c| {
        if !conv.visible_to(c, &me)? {
            return Ok(None);
        }
        set_mute(c, &me, &conv, b.mute_mentions).map(Some)
    })
    .await?
    .ok_or_else(ApiError::not_found)?;
    match out {
        MuteOutcome::Stored(m) => Ok(Json(m)),
        MuteOutcome::Full => Err(ApiError::new(StatusCode::CONFLICT, "too many mutes")),
    }
}

/// Unmuting is idempotent and needs no visibility: a channel you left can
/// still be unmuted.
async fn unmute_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(raw): Path<String>,
) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    let conv = parse_conv(Some(raw.as_str()), &me)?;
    with_db(&st, move |c| unmute(c, &me, &conv)).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn get_prefs_route(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let p = with_db(&st, move |c| get_prefs(c, &me)).await?;
    Ok(Json(p.to_json(now_ms())))
}

async fn put_prefs_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let body: Value = json_body(&body)?;
    let Value::Object(map) = body else {
        return Err(ApiError::bad_request("body must be a JSON object"));
    };
    let p = with_db(&st, move |c| {
        let cur = get_prefs(c, &me)?;
        match apply_update(&cur, &map) {
            Ok(p) => {
                put_prefs(c, &me, &p)?;
                Ok(Ok(p))
            }
            Err(e) => Ok(Err(e)),
        }
    })
    .await?
    .map_err(ApiError::bad_request)?;
    Ok(Json(p.to_json(now_ms())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};

    const MIN: i64 = 60_000;

    fn at(ts: &str) -> i64 {
        parse_ts(ts).unwrap()
    }

    #[test]
    fn migrate_is_idempotent() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        migrate(&conn).unwrap();
        migrate(&conn).unwrap();
    }

    #[test]
    fn time_parsing() {
        assert_eq!(parse_hhmm("00:00"), Some(0));
        assert_eq!(parse_hhmm("23:59"), Some(1439));
        assert_eq!(parse_hhmm("08:30"), Some(510));
        for bad in ["24:00", "12:60", "8:30", "08-30", "ab:cd", "", "08:300", "+1:00"] {
            assert_eq!(parse_hhmm(bad), None, "{bad}");
        }
        assert_eq!(parse_tz("UTC"), Some(0));
        assert_eq!(parse_tz("z"), Some(0));
        assert_eq!(parse_tz("+05:30"), Some(330));
        assert_eq!(parse_tz("-08:00"), Some(-480));
        assert_eq!(parse_tz("+14:00"), Some(840));
        for bad in ["+15:00", "05:30", "+5:30", "America/New_York", "", "-08:60"] {
            assert_eq!(parse_tz(bad), None, "{bad}");
        }
    }

    #[test]
    fn dnd_and_quiet_hours() {
        let now = at("2026-12-29T12:00:00Z");
        let mut p = Prefs::default();
        assert!(!p.paused(now));
        p.dnd_until = Some("2026-12-29T12:30:00.000Z".into());
        assert!(p.dnd_on(now) && p.paused(now));
        assert!(!p.dnd_on(now + 30 * MIN), "ends at dnd_until");
        p.dnd_until = Some("2026-12-29T11:00:00.000Z".into());
        assert!(!p.dnd_on(now), "in the past");

        // 22:00..08:00 wraps past midnight.
        p.quiet_start = Some("22:00".into());
        p.quiet_end = Some("08:00".into());
        assert!(!p.quiet_on(now));
        assert!(p.quiet_on(at("2026-12-29T23:15:00Z")));
        assert!(p.quiet_on(at("2026-12-29T07:59:00Z")));
        assert!(!p.quiet_on(at("2026-12-29T08:00:00Z")), "end is exclusive");
        assert!(p.quiet_on(at("2026-12-29T22:00:00Z")), "start is inclusive");
        // In UTC-08:00 local 22:00 is 06:00Z next day; noon UTC is 04:00 local.
        p.quiet_tz = Some("-08:00".into());
        assert!(p.quiet_on(now), "04:00 local");
        assert!(p.paused(now));
        assert!(!p.quiet_on(at("2026-12-29T20:00:00Z")), "12:00 local");
        // A same-day window, and an empty one.
        p.quiet_tz = Some("+01:00".into());
        p.quiet_start = Some("12:30".into());
        p.quiet_end = Some("13:30".into());
        assert!(p.quiet_on(now), "13:00 local");
        p.quiet_end = Some("12:30".into());
        assert!(!p.quiet_on(now));
    }

    #[test]
    fn updates_validate_and_merge() {
        let obj = |v: Value| v.as_object().unwrap().clone();
        let cur = Prefs::default();
        let p = apply_update(
            &cur,
            &obj(json!({
                "dnd_until": "2026-12-29T13:00:00+01:00",
                "quiet_start": "22:00", "quiet_end": "07:00", "quiet_tz": "+02:00",
                "desktop_mode": "mentions"
            })),
        )
        .unwrap();
        assert_eq!(p.dnd_until.as_deref(), Some("2026-12-29T12:00:00.000Z"), "normalized to UTC");
        assert_eq!(p.desktop_mode, "mentions");
        // Absent keeps, null clears.
        let q = apply_update(&p, &obj(json!({"dnd_until": null}))).unwrap();
        assert_eq!(q.dnd_until, None);
        assert_eq!(q.quiet_start.as_deref(), Some("22:00"));
        let q = apply_update(&p, &obj(json!({"desktop_mode": null}))).unwrap();
        assert_eq!(q.desktop_mode, "all");
        let q = apply_update(&p, &obj(json!({"quiet_start": null, "quiet_end": ""}))).unwrap();
        assert_eq!((q.quiet_start, q.quiet_end), (None, None));
        for bad in [
            json!({"dnd_until": "tomorrow"}),
            json!({"dnd_until": 5}),
            json!({"quiet_start": "25:00", "quiet_end": "07:00"}),
            json!({"quiet_start": null}),
            json!({"quiet_tz": "Europe/Paris"}),
            json!({"desktop_mode": "loud"}),
            json!({"volume": "11"}),
        ] {
            assert!(apply_update(&p, &obj(bad.clone())).is_err(), "{bad}");
        }
    }

    #[test]
    fn mutes_are_per_account() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        let lab = Conv::channel("#Lab");
        assert_eq!(mute_state(&conn, "alice", &lab.key()).unwrap(), None);
        let MuteOutcome::Stored(m) = set_mute(&conn, "Alice", &lab, false).unwrap() else {
            panic!("full")
        };
        assert_eq!((m.conv.as_str(), m.mute_mentions), ("#lab", false));
        assert_eq!(mute_state(&conn, "alice", &lab.key()).unwrap(), Some(false));
        assert_eq!(mute_state(&conn, "bob", &lab.key()).unwrap(), None);
        set_mute(&conn, "alice", &lab, true).unwrap();
        assert_eq!(mute_state(&conn, "alice", &lab.key()).unwrap(), Some(true));
        set_mute(&conn, "alice", &Conv::dm("alice", "bob"), false).unwrap();
        let all = list_mutes(&conn, "alice").unwrap();
        let convs: Vec<&str> = all.iter().map(|m| m.conv.as_str()).collect();
        assert_eq!(convs.len(), 2);
        assert!(convs.contains(&"#lab") && convs.contains(&"@bob"), "{convs:?}");
        assert!(list_mutes(&conn, "bob").unwrap().is_empty());
        assert!(unmute(&conn, "alice", &lab).unwrap());
        assert!(!unmute(&conn, "alice", &lab).unwrap());
        assert_eq!(mute_state(&conn, "alice", &lab.key()).unwrap(), None);
    }

    #[test]
    fn mutes_are_capped() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        for i in 0..MAX_MUTES {
            conn.execute(
                "INSERT INTO mutes (account, conv, created) VALUES ('alice', ?1, 'x')",
                params![format!("c:#ch{i}")],
            )
            .unwrap();
        }
        assert_eq!(
            set_mute(&conn, "alice", &Conv::channel("#new"), false).unwrap(),
            MuteOutcome::Full
        );
        // Changing an existing one is still fine.
        assert!(matches!(
            set_mute(&conn, "alice", &Conv::channel("#ch0"), true).unwrap(),
            MuteOutcome::Stored(_)
        ));
    }

    #[tokio::test]
    async fn mute_routes_round_trip_and_are_caller_only() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;

        let (s, b) = fx.get("/v1/mutes", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b, json!({"mutes": []}));

        let (s, b) = fx.send("PUT", "/v1/mutes/%23lab", Some(&alice), None).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!((b["conv"].as_str(), b["mute_mentions"].as_bool()), (Some("#lab"), Some(false)));
        let (s, b) = fx
            .send("PUT", "/v1/mutes/@bob", Some(&alice), Some(json!({"mute_mentions": true})))
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["conv"], "@bob");
        let (_, b) = fx.get("/v1/mutes", Some(&alice)).await;
        assert_eq!(b["mutes"].as_array().unwrap().len(), 2, "{b}");

        // bob sees none of alice's mutes, and cannot remove them.
        let (_, b) = fx.get("/v1/mutes", Some(&bob)).await;
        assert_eq!(b, json!({"mutes": []}));
        let (s, _) = fx.send("DELETE", "/v1/mutes/%23lab", Some(&bob), None).await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        let (_, b) = fx.get("/v1/mutes", Some(&alice)).await;
        assert_eq!(b["mutes"].as_array().unwrap().len(), 2, "bob's delete touched only bob");
        // bob's "@alice" is the same DM as alice's "@bob", but the mute is alice's.
        let (s, _) = fx.send("DELETE", "/v1/mutes/@alice", Some(&bob), None).await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        let (_, b) = fx.get("/v1/mutes", Some(&alice)).await;
        assert_eq!(b["mutes"].as_array().unwrap().len(), 2);

        // Unread rows carry the flags, for alice only.
        let (_, b) = fx.get("/v1/unread", Some(&alice)).await;
        let lab = b["conversations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["conv"] == "#lab")
            .unwrap()
            .clone();
        assert_eq!((lab["muted"].as_bool(), lab["mute_mentions"].as_bool()), (Some(true), Some(false)));
        let (_, b) = fx.get("/v1/unread", Some(&bob)).await;
        let lab = b["conversations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["conv"] == "#lab")
            .unwrap()
            .clone();
        assert_eq!(lab["muted"], false);

        // A channel the caller is not in: 404. Bad addresses: 400.
        let (s, _) = fx.send("PUT", "/v1/mutes/%23lab", Some(&carol), None).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        let (s, _) = fx.send("PUT", "/v1/mutes/lab", Some(&alice), None).await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let (s, _) = fx
            .send("PUT", "/v1/mutes/%23lab", Some(&alice), Some(json!({"mute_mentions": "yes"})))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        assert_eq!(fx.get("/v1/mutes", None).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            fx.send("PUT", "/v1/mutes/%23lab", None, None).await.0,
            StatusCode::UNAUTHORIZED
        );

        // Unmute round-trip.
        let (s, _) = fx.send("DELETE", "/v1/mutes/%23lab", Some(&alice), None).await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        let (s, _) = fx.send("DELETE", "/v1/mutes/%23lab", Some(&alice), None).await;
        assert_eq!(s, StatusCode::NO_CONTENT, "idempotent");
        let (_, b) = fx.get("/v1/mutes", Some(&alice)).await;
        assert_eq!(b["mutes"].as_array().unwrap().len(), 1);
        assert_eq!(b["mutes"][0]["conv"], "@bob");
    }

    #[tokio::test]
    async fn preference_routes_and_dnd_active() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let uri = "/v1/preferences/notifications";

        let (s, b) = fx.get(uri, Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(
            b,
            json!({"dnd_until": null, "quiet_start": null, "quiet_end": null, "quiet_tz": null,
                   "desktop_mode": "all", "dnd_active": false, "quiet_active": false})
        );
        let (_, b) = fx.get("/v1/people", Some(&alice)).await;
        assert_eq!(b["dnd_active"], false);

        let until = clock::format_ts(now_ms() + 30 * MIN);
        let (s, b) = fx
            .send("PUT", uri, Some(&alice), Some(json!({"dnd_until": until, "desktop_mode": "mentions"})))
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["dnd_until"], until.as_str());
        assert_eq!(b["dnd_active"], true);
        let (_, b) = fx.get(uri, Some(&alice)).await;
        assert_eq!((b["dnd_active"].as_bool(), b["desktop_mode"].as_str()), (Some(true), Some("mentions")));
        let (_, b) = fx.get("/v1/people", Some(&alice)).await;
        assert_eq!(b["dnd_active"], true);
        assert_eq!(b["people"], json!(["alice", "bob", "carol"]));

        // bob's preferences and people view are his own.
        let (_, b) = fx.get(uri, Some(&bob)).await;
        assert_eq!(b["dnd_active"], false);
        let (_, b) = fx.get("/v1/people", Some(&bob)).await;
        assert_eq!(b["dnd_active"], false);

        // A past dnd_until is stored but not active.
        let past = clock::format_ts(now_ms() - MIN);
        let (_, b) = fx.send("PUT", uri, Some(&alice), Some(json!({"dnd_until": past}))).await;
        assert_eq!(b["dnd_active"], false);
        assert_eq!(b["desktop_mode"], "mentions", "kept");
        let (_, b) = fx.send("PUT", uri, Some(&alice), Some(json!({"dnd_until": null}))).await;
        assert_eq!(b["dnd_until"], Value::Null);

        for bad in [json!({"dnd_until": "soon"}), json!({"quiet_start": "22:00"}), json!([1]), json!({"x": "y"})] {
            let (s, _) = fx.send("PUT", uri, Some(&alice), Some(bad.clone())).await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{bad}");
        }
        assert_eq!(fx.get(uri, None).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            fx.send("PUT", uri, None, Some(json!({}))).await.0,
            StatusCode::UNAUTHORIZED
        );
    }
}
