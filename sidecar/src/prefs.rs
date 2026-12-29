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
//!   (`HH:MM`) in `quiet_tz` (a fixed UTC offset), `desktop_mode` (`all`,
//!   `mentions`, or `none`; legacy, only `none` matters to push),
//!   `notify_level` (`mentions` or `all`), `notify_threads`, and up to
//!   [`MAX_KEYWORDS`] `keywords`.
//! - A notify level override is keyed by `(account, conv)` for a channel or
//!   group DM: `all` or `mentions`. The effective level of a channel is the
//!   override, else `all` for a group DM (`#gdm-`), else `notify_level`.
//!
//! Every read and write is scoped to the caller; no route takes an account
//! name. [`crate::push::on_message`] reads all three tables.

use std::collections::HashSet;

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
use crate::store::{self, Conv};

/// Most mutes one account may keep.
pub const MAX_MUTES: i64 = 1000;
/// Most notify level overrides one account may keep.
pub const MAX_LEVELS: i64 = 1000;
/// Accepted `desktop_mode` values; the first is the default.
pub const DESKTOP_MODES: [&str; 3] = ["all", "mentions", "none"];
/// `notify_level` and override values.
pub const LEVEL_MENTIONS: &str = "mentions";
pub const LEVEL_ALL: &str = "all";
/// Largest `quiet_tz` offset, in minutes (UTC+14:00).
pub const MAX_TZ_OFFSET_MIN: i32 = 14 * 60;
/// Most keywords per account.
pub const MAX_KEYWORDS: usize = 20;
/// Shortest and longest keyword, in characters (after trimming).
pub const MIN_KEYWORD_CHARS: usize = 2;
pub const MAX_KEYWORD_CHARS: usize = 60;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS mutes (
    account TEXT NOT NULL,
    conv TEXT NOT NULL,
    mute_mentions INTEGER NOT NULL DEFAULT 0,
    created TEXT NOT NULL,
    PRIMARY KEY (account, conv)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS mutes_conv ON mutes (conv);
CREATE TABLE IF NOT EXISTS notification_prefs (
    account TEXT NOT NULL PRIMARY KEY,
    dnd_until TEXT,
    quiet_start TEXT,
    quiet_end TEXT,
    quiet_tz TEXT,
    desktop_mode TEXT NOT NULL DEFAULT 'all',
    updated_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS notify_levels (
    account TEXT NOT NULL,
    conv TEXT NOT NULL,
    level TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account, conv)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS notify_levels_conv ON notify_levels (conv);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    // Stored rows read as the new defaults: channel messages notify on
    // mentions only (as before), thread replies on, no keywords.
    store::add_column(
        conn,
        "notification_prefs",
        "notify_level",
        "TEXT NOT NULL DEFAULT 'mentions'",
    )?;
    store::add_column(
        conn,
        "notification_prefs",
        "notify_threads",
        "INTEGER NOT NULL DEFAULT 1",
    )?;
    store::add_column(
        conn,
        "notification_prefs",
        "keywords",
        "TEXT NOT NULL DEFAULT '[]'",
    )?;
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
    /// `mentions` (default) or `all`: whether top-level channel messages
    /// notify. Group DMs default to `all`; overrides win (`notify_levels`).
    pub notify_level: String,
    /// Replies in followed threads notify.
    pub notify_threads: bool,
    /// Words or phrases that notify like a mention, as entered (trimmed,
    /// inner whitespace collapsed).
    pub keywords: Vec<String>,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            dnd_until: None,
            quiet_start: None,
            quiet_end: None,
            quiet_tz: None,
            desktop_mode: DESKTOP_MODES[0].to_string(),
            notify_level: LEVEL_MENTIONS.to_string(),
            notify_threads: true,
            keywords: Vec::new(),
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

/// Columns read by [`row_to_prefs`], in order; `account` first.
pub const PREFS_COLS: &str = "account, dnd_until, quiet_start, quiet_end, quiet_tz, \
                              desktop_mode, notify_level, notify_threads, keywords";

/// `(account, prefs)` from a row selected with [`PREFS_COLS`]. Unreadable
/// stored keywords read as none.
pub fn row_to_prefs(r: &rusqlite::Row<'_>) -> rusqlite::Result<(String, Prefs)> {
    let keywords: String = r.get(8)?;
    Ok((
        r.get(0)?,
        Prefs {
            dnd_until: r.get(1)?,
            quiet_start: r.get(2)?,
            quiet_end: r.get(3)?,
            quiet_tz: r.get(4)?,
            desktop_mode: r.get(5)?,
            notify_level: r.get(6)?,
            notify_threads: r.get(7)?,
            keywords: serde_json::from_str(&keywords).unwrap_or_default(),
        },
    ))
}

/// `account`'s preferences, or the defaults.
pub fn get_prefs(conn: &Connection, account: &str) -> Result<Prefs> {
    Ok(conn
        .query_row(
            &format!("SELECT {PREFS_COLS} FROM notification_prefs WHERE account = ?1"),
            params![account.to_ascii_lowercase()],
            row_to_prefs,
        )
        .optional()?
        .map(|(_, p)| p)
        .unwrap_or_default())
}

/// Store `account`'s preferences (already validated).
pub fn put_prefs(conn: &Connection, account: &str, p: &Prefs) -> Result<()> {
    conn.execute(
        "INSERT INTO notification_prefs
                (account, dnd_until, quiet_start, quiet_end, quiet_tz, desktop_mode,
                 notify_level, notify_threads, keywords, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT (account) DO UPDATE SET
            dnd_until = excluded.dnd_until, quiet_start = excluded.quiet_start,
            quiet_end = excluded.quiet_end, quiet_tz = excluded.quiet_tz,
            desktop_mode = excluded.desktop_mode, notify_level = excluded.notify_level,
            notify_threads = excluded.notify_threads, keywords = excluded.keywords,
            updated_at = excluded.updated_at",
        params![
            account.to_ascii_lowercase(),
            p.dnd_until,
            p.quiet_start,
            p.quiet_end,
            p.quiet_tz,
            p.desktop_mode,
            p.notify_level,
            p.notify_threads,
            serde_json::to_string(&p.keywords)?,
            clock::now_ts()
        ],
    )?;
    Ok(())
}

/// Whether `account` is in do-not-disturb or quiet hours at `now`.
pub fn dnd_active(conn: &Connection, account: &str, now: i64) -> Result<bool> {
    Ok(get_prefs(conn, account)?.paused(now))
}

/// Lowercased accounts in do-not-disturb or quiet hours at `now`. Only
/// rows with a pause configured are read.
pub fn paused_accounts(conn: &Connection, now: i64) -> Result<HashSet<String>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {PREFS_COLS} FROM notification_prefs
          WHERE dnd_until IS NOT NULL OR quiet_start IS NOT NULL"
    ))?;
    let rows = stmt
        .query_map([], row_to_prefs)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .filter(|(_, p)| p.paused(now))
        .map(|(a, _)| a)
        .collect())
}

/// Whether a push to someone with preferences `p` is held back at `now`:
/// do-not-disturb, quiet hours, and `desktop_mode = "none"` hold back
/// everything; a mute (`Some(mute_mentions)`) holds back everything in its
/// conversation unless it keeps mentions and `mention` is true.
pub fn held_back(p: &Prefs, mute: Option<bool>, mention: bool, now: i64) -> bool {
    if p.paused(now) || p.desktop_mode == "none" {
        return true;
    }
    match mute {
        None => false,
        Some(mentions_pass) => !(mentions_pass && mention),
    }
}

// ---------------------------------------------------------------- keywords

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Text folded for keyword matching: Unicode lowercase, control characters
/// (IRC formatting) dropped, each whitespace run one space, trimmed.
pub fn fold(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut space = false;
    for c in text.chars() {
        if c.is_whitespace() {
            space = true;
            continue;
        }
        if c.is_control() {
            continue;
        }
        if space && !out.is_empty() {
            out.push(' ');
        }
        space = false;
        out.extend(c.to_lowercase());
    }
    out
}

/// Whether folded `keyword` occurs in folded `text` as a whole word or
/// phrase: an edge of the keyword that is a letter, digit, or `_` must not
/// touch another one in the text. A plain substring search, never a pattern.
pub fn keyword_in(text: &str, keyword: &str) -> bool {
    let Some(first) = keyword.chars().next() else {
        return false;
    };
    let last = keyword.chars().next_back().unwrap_or(first);
    let mut from = 0;
    while let Some(pos) = text[from..].find(keyword) {
        let start = from + pos;
        let end = start + keyword.len();
        let before_ok = !is_word_char(first)
            || !text[..start].chars().next_back().is_some_and(is_word_char);
        let after_ok =
            !is_word_char(last) || !text[end..].chars().next().is_some_and(is_word_char);
        if before_ok && after_ok {
            return true;
        }
        from = start + first.len_utf8();
    }
    false
}

/// Whether any of `keywords` (as stored) occurs in message `text`.
pub fn matches_keywords(text: &str, keywords: &[String]) -> bool {
    if keywords.is_empty() {
        return false;
    }
    let text = fold(text);
    keywords.iter().any(|k| keyword_in(&text, &fold(k)))
}

/// Validate a `keywords` list: strings, each trimmed with inner whitespace
/// collapsed, [`MIN_KEYWORD_CHARS`]..=[`MAX_KEYWORD_CHARS`] characters, no
/// control characters, at least one letter or digit. Case-insensitive
/// repeats are dropped (the first spelling stays).
pub fn parse_keywords(list: &[Value]) -> Result<Vec<String>, &'static str> {
    if list.len() > MAX_KEYWORDS {
        return Err("at most 20 keywords");
    }
    let mut out: Vec<String> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for v in list {
        let Value::String(raw) = v else {
            return Err("keywords must be a list of strings");
        };
        if raw.chars().any(|c| c.is_control() && !c.is_whitespace()) {
            return Err("keywords may not contain control characters");
        }
        let k = raw.split_whitespace().collect::<Vec<_>>().join(" ");
        let n = k.chars().count();
        if !(MIN_KEYWORD_CHARS..=MAX_KEYWORD_CHARS).contains(&n) {
            return Err("keywords must be 2 to 60 characters");
        }
        if !k.chars().any(char::is_alphanumeric) {
            return Err("keywords need a letter or digit");
        }
        let folded = fold(&k);
        if !seen.contains(&folded) {
            seen.push(folded);
            out.push(k);
        }
    }
    Ok(out)
}

/// `(account, keywords)` for every member of `channel` with keywords.
pub fn keyword_watchers(conn: &Connection, channel: &str) -> Result<Vec<(String, Vec<String>)>> {
    let mut stmt = conn.prepare(
        "SELECT p.account, p.keywords FROM notification_prefs p
           JOIN members mb ON mb.account = p.account AND mb.channel = ?1
          WHERE p.keywords <> '[]' ORDER BY p.account",
    )?;
    let rows = stmt
        .query_map(params![channel.to_ascii_lowercase()], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .map(|(a, k)| (a, serde_json::from_str(&k).unwrap_or_default()))
        .collect())
}

// ---------------------------------------------------------------- levels

/// The effective level of channel `channel` for someone whose override
/// there is `custom` and whose `notify_level` is `account_level`.
pub fn effective_level<'a>(custom: Option<&'a str>, channel: &str, account_level: &'a str) -> &'a str {
    match custom {
        Some(l) => l,
        None if crate::group_dms::is_group_dm_name(channel) => LEVEL_ALL,
        None => account_level,
    }
}

/// One notify level override, labelled for its owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NotifyLevel {
    /// `#channel` (a group DM is its `#gdm-` channel).
    pub conv: String,
    /// `all` or `mentions`.
    pub level: String,
}

/// What [`set_level`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LevelOutcome {
    Stored(NotifyLevel),
    /// The account already has [`MAX_LEVELS`] other overrides.
    Full,
}

/// Override the level of channel `conv` for `account`. `level` is already
/// validated.
pub fn set_level(conn: &Connection, account: &str, conv: &Conv, level: &str) -> Result<LevelOutcome> {
    let me = account.to_ascii_lowercase();
    let key = conv.key();
    let exists: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM notify_levels WHERE account = ?1 AND conv = ?2)",
        params![me, key],
        |r| r.get(0),
    )?;
    if !exists {
        let n: i64 = conn.query_row(
            "SELECT COUNT(*) FROM notify_levels WHERE account = ?1",
            params![me],
            |r| r.get(0),
        )?;
        if n >= MAX_LEVELS {
            return Ok(LevelOutcome::Full);
        }
    }
    conn.execute(
        "INSERT INTO notify_levels (account, conv, level, updated_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (account, conv) DO UPDATE SET level = excluded.level,
                                                    updated_at = excluded.updated_at",
        params![me, key, level, clock::now_ts()],
    )?;
    Ok(LevelOutcome::Stored(NotifyLevel {
        conv: conv.label(&me),
        level: level.to_string(),
    }))
}

/// Remove an override; `true` if there was one.
pub fn clear_level(conn: &Connection, account: &str, conv: &Conv) -> Result<bool> {
    let n = conn.execute(
        "DELETE FROM notify_levels WHERE account = ?1 AND conv = ?2",
        params![account.to_ascii_lowercase(), conv.key()],
    )?;
    Ok(n > 0)
}

/// Every override of `account`, by conversation.
pub fn list_levels(conn: &Connection, account: &str) -> Result<Vec<NotifyLevel>> {
    let me = account.to_ascii_lowercase();
    let mut stmt =
        conn.prepare("SELECT conv, level FROM notify_levels WHERE account = ?1 ORDER BY conv")?;
    let rows = stmt
        .query_map(params![me], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .filter_map(|(key, level)| {
            Conv::from_key(&key).map(|c| NotifyLevel {
                conv: c.label(&me),
                level,
            })
        })
        .collect())
}

/// Apply a `PUT /v1/preferences/notifications` body to `cur`. Fields that
/// are absent keep their value; `null` resets one to its default
/// (`desktop_mode` `all`, `notify_level` `mentions`, `notify_threads`
/// `true`, `keywords` `[]`).
pub fn apply_update(cur: &Prefs, body: &Map<String, Value>) -> Result<Prefs, &'static str> {
    let mut p = cur.clone();
    for (k, v) in body {
        match k.as_str() {
            "notify_threads" => {
                p.notify_threads = match v {
                    Value::Null => true,
                    Value::Bool(b) => *b,
                    _ => return Err("notify_threads must be true, false, or null"),
                };
                continue;
            }
            "keywords" => {
                p.keywords = match v {
                    Value::Null => Vec::new(),
                    Value::Array(list) => parse_keywords(list)?,
                    _ => return Err("keywords must be a list of strings"),
                };
                continue;
            }
            _ => {}
        }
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
            "notify_level" => {
                p.notify_level = match text.filter(|s| !s.is_empty()) {
                    None => LEVEL_MENTIONS.to_string(),
                    Some(l) if l == LEVEL_ALL || l == LEVEL_MENTIONS => l,
                    Some(_) => return Err("notify_level must be all or mentions"),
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
        .route("/v1/notify-levels", get(list_levels_route))
        .route(
            "/v1/notify-levels/{conv}",
            put(set_level_route).delete(clear_level_route),
        )
}

async fn list_levels_route(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let levels = with_db(&st, move |c| list_levels(c, &me)).await?;
    Ok(Json(json!({ "levels": levels })))
}

#[derive(Deserialize)]
struct LevelBody {
    level: Option<String>,
}

/// A channel (or group DM) address for the level routes; `@peer` is a 400.
fn level_conv(raw: &str, me: &str) -> ApiResult<Conv> {
    match parse_conv(Some(raw), me)? {
        c @ Conv::Channel(_) => Ok(c),
        Conv::Dm(..) => Err(ApiError::bad_request(
            "notify levels are for channels and group DMs",
        )),
    }
}

async fn set_level_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(raw): Path<String>,
    body: Bytes,
) -> ApiResult<Json<NotifyLevel>> {
    let me = caller(&st, &headers)?;
    let conv = level_conv(&raw, &me)?;
    let b: LevelBody = json_body(&body)?;
    let level = match b.level.as_deref() {
        Some(l) if l == LEVEL_ALL || l == LEVEL_MENTIONS => l.to_string(),
        _ => return Err(ApiError::bad_request("level must be all or mentions")),
    };
    let out = with_db(&st, move |c| {
        if !conv.visible_to(c, &me)? {
            return Ok(None);
        }
        set_level(c, &me, &conv, &level).map(Some)
    })
    .await?
    .ok_or_else(ApiError::not_found)?;
    match out {
        LevelOutcome::Stored(l) => Ok(Json(l)),
        LevelOutcome::Full => Err(ApiError::new(
            StatusCode::CONFLICT,
            "too many notify levels",
        )),
    }
}

/// Like unmuting: idempotent, no membership check.
async fn clear_level_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(raw): Path<String>,
) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    let conv = level_conv(&raw, &me)?;
    with_db(&st, move |c| clear_level(c, &me, &conv)).await?;
    Ok(StatusCode::NO_CONTENT)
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
            json!({"notify_level": "none"}),
            json!({"notify_level": 1}),
            json!({"notify_threads": 1}),
            json!({"keywords": {"a": 1}}),
            json!({"keywords": [1]}),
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
                   "desktop_mode": "all", "notify_level": "mentions", "notify_threads": true,
                   "keywords": [], "dnd_active": false, "quiet_active": false})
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
        assert_eq!(b["paused"], json!(["alice"]));

        // bob's preferences and people view are his own; he sees only that
        // alice is paused, nothing else about her preferences.
        let (_, b) = fx.get(uri, Some(&bob)).await;
        assert_eq!(b["dnd_active"], false);
        let (_, b) = fx.get("/v1/people", Some(&bob)).await;
        assert_eq!(b["dnd_active"], false);
        assert_eq!(
            b,
            json!({"people": ["alice", "bob", "carol"], "dnd_active": false, "paused": ["alice"]})
        );

        // The new fields round-trip; null resets each.
        let (s, b) = fx
            .send(
                "PUT",
                uri,
                Some(&bob),
                Some(json!({"notify_level": "all", "notify_threads": false,
                            "keywords": ["  Release   Train ", "deploy", "DEPLOY"]})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["notify_level"], "all");
        assert_eq!(b["notify_threads"], false);
        assert_eq!(b["keywords"], json!(["Release Train", "deploy"]));
        let (_, b) = fx.get(uri, Some(&bob)).await;
        assert_eq!(b["keywords"], json!(["Release Train", "deploy"]));
        let (_, b) = fx
            .send(
                "PUT",
                uri,
                Some(&bob),
                Some(json!({"notify_level": null, "notify_threads": null, "keywords": null})),
            )
            .await;
        assert_eq!(
            (b["notify_level"].clone(), b["notify_threads"].clone(), b["keywords"].clone()),
            (json!("mentions"), json!(true), json!([]))
        );

        // A past dnd_until is stored but not active.
        let past = clock::format_ts(now_ms() - MIN);
        let (_, b) = fx.send("PUT", uri, Some(&alice), Some(json!({"dnd_until": past}))).await;
        assert_eq!(b["dnd_active"], false);
        assert_eq!(b["desktop_mode"], "mentions", "kept");
        let (_, b) = fx.send("PUT", uri, Some(&alice), Some(json!({"dnd_until": null}))).await;
        assert_eq!(b["dnd_until"], Value::Null);

        for bad in [
            json!({"dnd_until": "soon"}),
            json!({"quiet_start": "22:00"}),
            json!([1]),
            json!({"x": "y"}),
            json!({"notify_level": "loud"}),
            json!({"notify_threads": "yes"}),
            json!({"keywords": "deploy"}),
            json!({"keywords": ["x"]}),
        ] {
            let (s, _) = fx.send("PUT", uri, Some(&alice), Some(bad.clone())).await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{bad}");
        }
        assert_eq!(fx.get(uri, None).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            fx.send("PUT", uri, None, Some(json!({}))).await.0,
            StatusCode::UNAUTHORIZED
        );
    }

    #[test]
    fn keyword_parsing_and_matching() {
        let list = |v: Value| v.as_array().unwrap().clone();
        let ok = parse_keywords(&list(json!([" Deploy ", "release\ttrain", "DEPLOY", "c++", "Ünïcode"])))
            .unwrap();
        assert_eq!(ok, ["Deploy", "release train", "c++", "Ünïcode"], "trimmed, collapsed, no repeats");
        let max: Vec<Value> = (0..MAX_KEYWORDS).map(|i| json!(format!("word{i}"))).collect();
        assert_eq!(parse_keywords(&max).unwrap().len(), MAX_KEYWORDS);
        let mut over = max.clone();
        over.push(json!("one more"));
        assert!(parse_keywords(&over).is_err());
        let long = "x".repeat(MAX_KEYWORD_CHARS + 1);
        let edge = "é".repeat(MAX_KEYWORD_CHARS);
        assert!(parse_keywords(&[json!(edge)]).is_ok(), "counted in characters");
        for bad in [json!("a"), json!(" a "), json!(long), json!("!!"), json!(5), json!("a\u{3}b")] {
            assert!(parse_keywords(&[bad.clone()]).is_err(), "{bad}");
        }
        assert!(parse_keywords(&[]).unwrap().is_empty());

        let kw = |k: &[&str]| k.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let hit = |text: &str, k: &[&str]| matches_keywords(text, &kw(k));
        assert!(hit("Time to DEPLOY now", &["deploy"]));
        assert!(hit("deploy", &["deploy"]));
        assert!(hit("(deploy)", &["deploy"]));
        assert!(!hit("redeploy later", &["deploy"]), "whole words only");
        assert!(!hit("deployed", &["deploy"]));
        assert!(!hit("deploy_now", &["deploy"]), "_ is a word character");
        assert!(hit("the Release\n  Train leaves", &["release train"]), "whitespace folds");
        assert!(!hit("release trains", &["release train"]));
        assert!(hit("learning c++ today", &["c++"]), "literal, not a pattern");
        assert!(hit("c++", &["C++"]));
        assert!(!hit("cxx", &["c.."]), "never a regex");
        assert!(hit("a.b matches", &["a.b"]));
        assert!(hit("Ünïcode rocks", &["ünïcode"]), "Unicode case folding");
        assert!(!hit("xÜnïcode", &["ünïcode"]), "Unicode letters are word characters");
        assert!(hit("日本語 テスト", &["日本語"]));
        assert!(hit("\u{2}bold\u{2} deploy", &["bold deploy"]), "formatting codes dropped");
        assert!(hit("redeploy then deploy", &["deploy"]), "a later occurrence counts");
        assert!(!hit("anything", &[]));
        assert!(!keyword_in("text", ""));
        assert_eq!(fold("  A\tB  "), "a b");
    }

    #[test]
    fn levels_and_hold_back() {
        assert_eq!(effective_level(None, "#lab", "mentions"), "mentions");
        assert_eq!(effective_level(None, "#lab", "all"), "all");
        assert_eq!(effective_level(None, "#gdm-abc", "mentions"), "all", "group DMs default to all");
        assert_eq!(effective_level(Some("mentions"), "#gdm-abc", "all"), "mentions");
        assert_eq!(effective_level(Some("all"), "#lab", "mentions"), "all");

        let now = parse_ts("2026-12-29T12:00:00Z").unwrap();
        let mut p = Prefs::default();
        assert!(!held_back(&p, None, false, now));
        assert!(held_back(&p, Some(false), true, now), "a plain mute holds mentions");
        assert!(!held_back(&p, Some(true), true, now), "mute_mentions lets them through");
        assert!(held_back(&p, Some(true), false, now));
        p.desktop_mode = "none".into();
        assert!(held_back(&p, None, true, now));
        p.desktop_mode = "mentions".into();
        assert!(!held_back(&p, None, false, now), "legacy mentions mode is not a filter");
        p.dnd_until = Some("2026-12-29T13:00:00.000Z".into());
        assert!(held_back(&p, None, true, now));
    }

    #[test]
    fn level_store_and_paused_accounts() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        let lab = Conv::channel("#Lab");
        let LevelOutcome::Stored(l) = set_level(&conn, "Alice", &lab, LEVEL_ALL).unwrap() else {
            panic!("full")
        };
        assert_eq!(l, NotifyLevel { conv: "#lab".into(), level: "all".into() });
        set_level(&conn, "alice", &lab, LEVEL_MENTIONS).unwrap();
        assert_eq!(
            list_levels(&conn, "alice").unwrap(),
            [NotifyLevel { conv: "#lab".into(), level: "mentions".into() }]
        );
        assert!(list_levels(&conn, "bob").unwrap().is_empty());
        conn.execute(
            "INSERT INTO notify_levels (account, conv, level, updated_at) VALUES ('alice', 'bad', 'all', 'x')",
            [],
        )
        .unwrap();
        assert_eq!(list_levels(&conn, "alice").unwrap().len(), 1, "unparsable keys skipped");
        assert!(clear_level(&conn, "alice", &lab).unwrap());
        assert!(!clear_level(&conn, "alice", &lab).unwrap());
        for i in 0..MAX_LEVELS {
            conn.execute(
                "INSERT INTO notify_levels (account, conv, level, updated_at) VALUES ('bob', ?1, 'all', 'x')",
                params![format!("c:#ch{i}")],
            )
            .unwrap();
        }
        assert_eq!(set_level(&conn, "bob", &lab, LEVEL_ALL).unwrap(), LevelOutcome::Full);
        assert!(matches!(
            set_level(&conn, "bob", &Conv::channel("#ch0"), LEVEL_MENTIONS).unwrap(),
            LevelOutcome::Stored(_)
        ));

        let now = now_ms();
        let paused = |p: Prefs, who: &str| put_prefs(&conn, who, &p).unwrap();
        paused(
            Prefs { dnd_until: Some(clock::format_ts(now + 60 * MIN)), ..Prefs::default() },
            "Alice",
        );
        paused(
            Prefs { dnd_until: Some(clock::format_ts(now - MIN)), ..Prefs::default() },
            "bob",
        );
        paused(
            Prefs {
                quiet_start: Some("00:00".into()),
                quiet_end: Some("23:59".into()),
                ..Prefs::default()
            },
            "carol",
        );
        paused(Prefs { keywords: vec!["x y".into()], ..Prefs::default() }, "dave");
        conn.execute(
            "UPDATE notification_prefs SET keywords = 'not json' WHERE account = 'dave'",
            [],
        )
        .unwrap();
        assert!(get_prefs(&conn, "dave").unwrap().keywords.is_empty(), "bad JSON reads as none");
        let got = paused_accounts(&conn, now).unwrap();
        assert!(got.contains("alice") && !got.contains("bob") && !got.contains("dave"), "{got:?}");
        // carol's window covers all but 23:59.
        assert_eq!(got.contains("carol"), Prefs {
            quiet_start: Some("00:00".into()),
            quiet_end: Some("23:59".into()),
            ..Prefs::default()
        }
        .quiet_on(now));
    }

    #[test]
    fn keyword_watchers_are_current_members() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        let conn = fx.state.db.lock().unwrap();
        let with = |k: &[&str]| Prefs {
            keywords: k.iter().map(|s| s.to_string()).collect(),
            ..Prefs::default()
        };
        put_prefs(&conn, "alice", &with(&["deploy"])).unwrap();
        put_prefs(&conn, "bob", &with(&[])).unwrap();
        put_prefs(&conn, "carol", &with(&["deploy"])).unwrap();
        assert_eq!(
            keyword_watchers(&conn, "#LAB").unwrap(),
            [("alice".to_string(), vec!["deploy".to_string()])],
            "bob has none, carol is not a member"
        );
    }

    #[tokio::test]
    async fn notify_level_routes() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;

        let (s, b) = fx.get("/v1/notify-levels", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b, json!({"levels": []}));
        let (s, b) = fx
            .send("PUT", "/v1/notify-levels/%23lab", Some(&alice), Some(json!({"level": "all"})))
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b, json!({"conv": "#lab", "level": "all"}));
        let (_, b) = fx.get("/v1/notify-levels", Some(&alice)).await;
        assert_eq!(b, json!({"levels": [{"conv": "#lab", "level": "all"}]}));
        let (_, b) = fx.get("/v1/notify-levels", Some(&bob)).await;
        assert_eq!(b, json!({"levels": []}), "caller only");

        for (uri, who, body, want) in [
            ("/v1/notify-levels/%23lab", &bob, json!({"level": "all"}), StatusCode::NOT_FOUND),
            ("/v1/notify-levels/@bob", &alice, json!({"level": "all"}), StatusCode::BAD_REQUEST),
            ("/v1/notify-levels/lab", &alice, json!({"level": "all"}), StatusCode::BAD_REQUEST),
            ("/v1/notify-levels/%23lab", &alice, json!({"level": "none"}), StatusCode::BAD_REQUEST),
            ("/v1/notify-levels/%23lab", &alice, json!({}), StatusCode::BAD_REQUEST),
        ] {
            assert_eq!(fx.send("PUT", uri, Some(who.as_str()), Some(body)).await.0, want, "{uri}");
        }
        assert_eq!(
            fx.send("DELETE", "/v1/notify-levels/@bob", Some(&alice), None).await.0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(fx.get("/v1/notify-levels", None).await.0, StatusCode::UNAUTHORIZED);

        let (s, _) = fx.send("DELETE", "/v1/notify-levels/%23lab", Some(&alice), None).await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        let (s, _) = fx.send("DELETE", "/v1/notify-levels/%23lab", Some(&alice), None).await;
        assert_eq!(s, StatusCode::NO_CONTENT, "idempotent");
        let (_, b) = fx.get("/v1/notify-levels", Some(&alice)).await;
        assert_eq!(b, json!({"levels": []}));
    }
}
