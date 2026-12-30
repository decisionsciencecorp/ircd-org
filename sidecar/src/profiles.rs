//! User profiles: display name, title, bio, time zone, an avatar image, and
//! a custom status (emoji and/or text, optionally expiring).
//!
//! - Every signed-in account can read every configured account's profile
//!   (`GET /v1/profiles`); accounts that never saved one read as empty.
//! - Writes only ever touch the caller's own profile: the write routes live
//!   under `/v1/profile` and take no account, and request bodies reject
//!   unknown fields (an `account` field included) with 400.
//! - Avatars are at most [`MAX_AVATAR_BYTES`] and must be PNG, JPEG, or WebP
//!   by magic bytes (the declared type is ignored). Bytes are stored `0600`
//!   under a random id in `avatars_dir` (`0700`); replacing or removing an
//!   avatar deletes the old file. Avatars are served only with a bearer
//!   token, with `nosniff` and `Content-Security-Policy: sandbox`.
//! - A status whose `status_expires_at` has passed is cleared on read.
//! - Do-not-disturb state is not part of a profile.
//!
//! Profiles are keyed by the ASCII-lowercased account name.

use std::collections::HashMap;
use std::fs::{OpenOptions, Permissions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

use anyhow::Result;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Path as UrlPath, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_SECURITY_POLICY, CONTENT_TYPE,
    X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get as http_get, put};
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{caller, json_body, with_db, ApiError, ApiResult, Shared};
use crate::clock;
use crate::emoji::{form_boundary, parse_form, Part};
use crate::files::{detect_mime, new_id, valid_id};

/// Longest display name, in characters (after trimming).
pub const MAX_DISPLAY_NAME: usize = 64;
/// Longest title, in characters.
pub const MAX_TITLE: usize = 80;
/// Longest bio, in characters.
pub const MAX_BIO: usize = 280;
/// Longest time zone name, in bytes.
pub const MAX_TIMEZONE: usize = 64;
/// Longest status emoji, in bytes.
pub const MAX_STATUS_EMOJI_BYTES: usize = 32;
/// Longest status text, in characters.
pub const MAX_STATUS_TEXT: usize = 120;
/// Largest accepted avatar image, in bytes (2 MiB).
pub const MAX_AVATAR_BYTES: usize = 2 * 1024 * 1024;
/// Room for multipart framing on top of the image.
const FORM_OVERHEAD: usize = 16 * 1024;
/// Largest accepted JSON body for the profile and status routes.
const MAX_BODY: usize = 8 * 1024;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS profiles (
    account TEXT PRIMARY KEY,
    display_name TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    bio TEXT NOT NULL DEFAULT '',
    timezone TEXT NOT NULL DEFAULT '',
    avatar_id TEXT,
    avatar_mime TEXT,
    status_emoji TEXT NOT NULL DEFAULT '',
    status_text TEXT NOT NULL DEFAULT '',
    status_expires_at TEXT,
    status_expires_ms INTEGER,
    updated_at TEXT NOT NULL DEFAULT ''
) WITHOUT ROWID;
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// Create the avatar directory if needed and force it to `0700`.
pub fn prepare_dir(dir: &Path) -> Result<()> {
    crate::files::prepare_dir(dir)
}

// ---------------------------------------------------------------- validation

fn is_bidi_control(c: char) -> bool {
    matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Trim `raw` and check it: at most `max` characters, no control or bidi
/// control characters (newline allowed when `newline`). Empty is allowed.
fn clean_text(raw: &str, max: usize, newline: bool) -> Option<String> {
    let text = raw.trim();
    let bad = |c: char| (c.is_control() && !(newline && c == '\n')) || is_bidi_control(c);
    if text.chars().count() > max || text.chars().any(bad) {
        return None;
    }
    Some(text.to_string())
}

pub fn check_display_name(raw: &str) -> Result<String, &'static str> {
    clean_text(raw, MAX_DISPLAY_NAME, false)
        .ok_or("display_name must be at most 64 characters with no control characters")
}

pub fn check_title(raw: &str) -> Result<String, &'static str> {
    clean_text(raw, MAX_TITLE, false)
        .ok_or("title must be at most 80 characters with no control characters")
}

pub fn check_bio(raw: &str) -> Result<String, &'static str> {
    clean_text(raw, MAX_BIO, true)
        .ok_or("bio must be at most 280 characters with no control characters but newline")
}

/// Whether `tz` has the shape of an IANA time zone name: one to three
/// `/`-separated segments, each starting with an ASCII capital letter and
/// made of ASCII letters, digits, `_`, `-`, and `+` (`UTC`,
/// `America/Chicago`, `America/Argentina/Buenos_Aires`, `Etc/GMT+5`).
/// The name is not looked up in a time zone database.
pub fn valid_timezone(tz: &str) -> bool {
    if tz.is_empty() || tz.len() > MAX_TIMEZONE || tz.split('/').count() > 3 {
        return false;
    }
    tz.split('/').all(|seg| {
        let b = seg.as_bytes();
        !b.is_empty()
            && b.len() <= 30
            && b[0].is_ascii_uppercase()
            && b.iter()
                .all(|&c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'+'))
    })
}

/// Trim and check a time zone. Empty clears it.
pub fn check_timezone(raw: &str) -> Result<String, &'static str> {
    let tz = raw.trim();
    if tz.is_empty() || valid_timezone(tz) {
        return Ok(tz.to_string());
    }
    Err("timezone must be an IANA name such as America/Chicago")
}

/// Code points that can start or make up an emoji (pictographs, symbols,
/// dingbats, arrows, regional indicators, skin tones).
fn is_emoji_base(c: char) -> bool {
    matches!(
        c,
        '\u{1F000}'..='\u{1FAFF}'
            | '\u{2600}'..='\u{27BF}'
            | '\u{2B00}'..='\u{2BFF}'
            | '\u{2190}'..='\u{21FF}'
            | '\u{2300}'..='\u{23FF}'
            | '\u{25A0}'..='\u{25FF}'
            | '\u{2900}'..='\u{297F}'
            | '\u{3030}'
            | '\u{303D}'
            | '\u{3297}'
            | '\u{3299}'
            | '\u{00A9}'
            | '\u{00AE}'
            | '\u{203C}'
            | '\u{2049}'
            | '\u{2122}'
            | '\u{2139}'
            | '\u{24C2}'
    )
}

/// Whether `s` is a status emoji: a custom emoji reference `:name:` (name as
/// in [`crate::emoji::valid_name`]; it need not exist) or a short run of
/// Unicode emoji (with joiners, variation selectors, keycaps, and tag
/// characters), at most [`MAX_STATUS_EMOJI_BYTES`] bytes.
pub fn valid_status_emoji(s: &str) -> bool {
    if s.is_empty() || s.len() > MAX_STATUS_EMOJI_BYTES {
        return false;
    }
    if let Some(name) = s.strip_prefix(':').and_then(|r| r.strip_suffix(':')) {
        return crate::emoji::valid_name(name);
    }
    let keycap = s.contains('\u{20E3}');
    let mut base = false;
    for c in s.chars() {
        match c {
            '\u{200D}' | '\u{FE0E}' | '\u{FE0F}' | '\u{20E3}' | '\u{E0020}'..='\u{E007F}' => {}
            '0'..='9' | '#' | '*' if keycap => base = true,
            c if is_emoji_base(c) => base = true,
            _ => return false,
        }
    }
    base
}

/// A checked custom status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Status {
    pub emoji: String,
    pub text: String,
    /// Expiry in Unix milliseconds; `None` never expires.
    pub expires_ms: Option<i64>,
}

/// Check a status: at least one of `emoji` / `text`, and an `expires_at`
/// (RFC 3339) after `now_ms` when given. Empty strings count as absent.
pub fn check_status(
    emoji: Option<&str>,
    text: Option<&str>,
    expires_at: Option<&str>,
    now_ms: i64,
) -> Result<Status, &'static str> {
    let emoji = emoji.unwrap_or("").trim().to_string();
    if !emoji.is_empty() && !valid_status_emoji(&emoji) {
        return Err("emoji must be Unicode emoji or :custom: of at most 32 bytes");
    }
    let text = clean_text(text.unwrap_or(""), MAX_STATUS_TEXT, false)
        .ok_or("text must be at most 120 characters with no control characters")?;
    if emoji.is_empty() && text.is_empty() {
        return Err("status needs an emoji or text");
    }
    let expires_ms = match expires_at.map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some(raw) => {
            let ms = crate::scheduled::parse_send_at(raw)
                .ok_or("expires_at must be an RFC 3339 time such as 2026-12-29T17:00:00Z")?;
            if ms <= now_ms {
                return Err("expires_at must be in the future");
            }
            Some(ms)
        }
    };
    Ok(Status {
        emoji,
        text,
        expires_ms,
    })
}

// ---------------------------------------------------------------- reads

/// A profile as returned by the API. Empty strings and nulls mean unset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Profile {
    pub account: String,
    pub display_name: String,
    pub title: String,
    pub bio: String,
    pub timezone: String,
    /// Changes whenever the avatar changes (cache key); `None` without one.
    pub avatar_id: Option<String>,
    pub status_emoji: String,
    pub status_text: String,
    pub status_expires_at: Option<String>,
    /// The account posts for an outside tool (`[[integrations]]`). From the
    /// sidecar config at read time, never stored; absent for people.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub integration: bool,
}

impl Profile {
    /// The profile of an account that never saved one.
    pub fn empty(account: &str) -> Self {
        Self {
            account: account.to_string(),
            display_name: String::new(),
            title: String::new(),
            bio: String::new(),
            timezone: String::new(),
            avatar_id: None,
            status_emoji: String::new(),
            status_text: String::new(),
            status_expires_at: None,
            integration: false,
        }
    }
}

const COLS: &str = "account, display_name, title, bio, timezone, avatar_id, \
                    status_emoji, status_text, status_expires_at, status_expires_ms";

/// A row, with its key in `account`, and the status expiry in ms.
fn row_to_profile(r: &rusqlite::Row<'_>) -> rusqlite::Result<(Profile, Option<i64>)> {
    Ok((
        Profile {
            account: r.get(0)?,
            display_name: r.get(1)?,
            title: r.get(2)?,
            bio: r.get(3)?,
            timezone: r.get(4)?,
            avatar_id: r.get(5)?,
            status_emoji: r.get(6)?,
            status_text: r.get(7)?,
            status_expires_at: r.get(8)?,
            integration: false,
        },
        r.get(9)?,
    ))
}

/// Drop an expired status from a profile read in the same breath as
/// [`clear_expired`] (a clock edge between the two).
fn live(mut p: Profile, expires_ms: Option<i64>, now_ms: i64) -> Profile {
    if expires_ms.is_some_and(|e| e <= now_ms) {
        p.status_emoji.clear();
        p.status_text.clear();
        p.status_expires_at = None;
    }
    p
}

/// Clear every status that expired at or before `now_ms`. Returns how many.
pub fn clear_expired(conn: &Connection, now_ms: i64) -> Result<usize> {
    Ok(conn.execute(
        "UPDATE profiles SET status_emoji = '', status_text = '',
                status_expires_at = NULL, status_expires_ms = NULL
          WHERE status_expires_ms IS NOT NULL AND status_expires_ms <= ?1",
        params![now_ms],
    )?)
}

/// `account`'s profile (empty when never saved). `account` is echoed as
/// given; expired statuses are cleared first.
pub fn get(conn: &Connection, account: &str, now_ms: i64) -> Result<Profile> {
    clear_expired(conn, now_ms)?;
    let row = conn
        .query_row(
            &format!("SELECT {COLS} FROM profiles WHERE account = ?1"),
            params![account.to_ascii_lowercase()],
            row_to_profile,
        )
        .optional()?;
    Ok(match row {
        Some((mut p, exp)) => {
            p.account = account.to_string();
            live(p, exp, now_ms)
        }
        None => Profile::empty(account),
    })
}

/// One profile per name in `names`, in that order; expired statuses are
/// cleared first. Rows for names not listed are left out.
pub fn list(conn: &Connection, names: &[String], now_ms: i64) -> Result<Vec<Profile>> {
    clear_expired(conn, now_ms)?;
    let mut stmt = conn.prepare(&format!("SELECT {COLS} FROM profiles"))?;
    let mut rows: HashMap<String, (Profile, Option<i64>)> = stmt
        .query_map([], row_to_profile)?
        .map(|r| r.map(|(p, e)| (p.account.clone(), (p, e))))
        .collect::<rusqlite::Result<_>>()?;
    Ok(names
        .iter()
        .map(|name| match rows.remove(&name.to_ascii_lowercase()) {
            Some((mut p, exp)) => {
                p.account = name.clone();
                live(p, exp, now_ms)
            }
            None => Profile::empty(name),
        })
        .collect())
}

// ---------------------------------------------------------------- writes

/// Checked profile field changes; `None` leaves a field unchanged.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Edits {
    pub display_name: Option<String>,
    pub title: Option<String>,
    pub bio: Option<String>,
    pub timezone: Option<String>,
}

/// Make sure `key` has a row.
fn ensure_row(conn: &Connection, key: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO profiles (account, updated_at) VALUES (?1, ?2)
         ON CONFLICT (account) DO NOTHING",
        params![key, clock::now_ts()],
    )?;
    Ok(())
}

/// Apply `edits` to `account`'s own profile and return it.
pub fn update(conn: &Connection, account: &str, edits: &Edits, now_ms: i64) -> Result<Profile> {
    let key = account.to_ascii_lowercase();
    ensure_row(conn, &key)?;
    let fields = [
        ("display_name", &edits.display_name),
        ("title", &edits.title),
        ("bio", &edits.bio),
        ("timezone", &edits.timezone),
    ];
    for (col, value) in fields {
        if let Some(v) = value {
            // `col` comes from the fixed list above, never from input.
            conn.execute(
                &format!("UPDATE profiles SET {col} = ?1, updated_at = ?2 WHERE account = ?3"),
                params![v, clock::now_ts(), key],
            )?;
        }
    }
    get(conn, account, now_ms)
}

/// Set `account`'s status and return the profile.
pub fn set_status(
    conn: &Connection,
    account: &str,
    status: &Status,
    now_ms: i64,
) -> Result<Profile> {
    let key = account.to_ascii_lowercase();
    ensure_row(conn, &key)?;
    conn.execute(
        "UPDATE profiles SET status_emoji = ?1, status_text = ?2, status_expires_at = ?3,
                status_expires_ms = ?4, updated_at = ?5
          WHERE account = ?6",
        params![
            status.emoji,
            status.text,
            status.expires_ms.map(clock::format_ts),
            status.expires_ms,
            clock::now_ts(),
            key
        ],
    )?;
    get(conn, account, now_ms)
}

/// Clear `account`'s status and return the profile.
pub fn clear_status(conn: &Connection, account: &str, now_ms: i64) -> Result<Profile> {
    conn.execute(
        "UPDATE profiles SET status_emoji = '', status_text = '', status_expires_at = NULL,
                status_expires_ms = NULL, updated_at = ?1
          WHERE account = ?2",
        params![clock::now_ts(), account.to_ascii_lowercase()],
    )?;
    get(conn, account, now_ms)
}

// ---------------------------------------------------------------- avatars

/// Why an avatar upload was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    Empty,
    TooLarge,
    NotImage,
}

impl Refused {
    fn api_error(self) -> ApiError {
        match self {
            Refused::Empty => ApiError::bad_request("empty avatar"),
            Refused::TooLarge => ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "avatar over 2 MiB"),
            Refused::NotImage => ApiError::new(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "avatar must be PNG, JPEG, or WebP",
            ),
        }
    }
}

/// The avatar type of `bytes` by magic bytes: PNG, JPEG, or WebP only.
pub fn avatar_mime(bytes: &[u8]) -> Option<&'static str> {
    match detect_mime(bytes) {
        m @ ("image/png" | "image/jpeg" | "image/webp") => Some(m),
        _ => None,
    }
}

/// The stored avatar id of `key`, if any.
fn avatar_id_of(conn: &Connection, key: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT avatar_id FROM profiles WHERE account = ?1",
            params![key],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten())
}

/// Remove an avatar file; a missing file is fine. Failures are logged: the
/// row has already moved on, so the caller's request still succeeded.
fn remove_file(dir: &Path, id: &str) {
    if !valid_id(id) {
        return;
    }
    match std::fs::remove_file(dir.join(id)) {
        Err(e) if e.kind() != ErrorKind::NotFound => {
            tracing::warn!(error = %e, "could not remove an old avatar file");
        }
        _ => {}
    }
}

/// Store `bytes` as `account`'s avatar, removing the previous file.
pub fn set_avatar(
    conn: &Connection,
    dir: &Path,
    account: &str,
    bytes: &[u8],
    now_ms: i64,
) -> Result<Result<Profile, Refused>> {
    if bytes.is_empty() {
        return Ok(Err(Refused::Empty));
    }
    if bytes.len() > MAX_AVATAR_BYTES {
        return Ok(Err(Refused::TooLarge));
    }
    let Some(mime) = avatar_mime(bytes) else {
        return Ok(Err(Refused::NotImage));
    };
    let id = new_id()?;
    let path = dir.join(&id);
    let written = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .and_then(|mut f| {
            f.set_permissions(Permissions::from_mode(0o600))?;
            f.write_all(bytes)?;
            f.sync_all()
        });
    if let Err(e) = written {
        let _ = std::fs::remove_file(&path);
        return Err(anyhow::Error::new(e).context("write avatar"));
    }
    let key = account.to_ascii_lowercase();
    let stored = (|| -> Result<Option<String>> {
        let old = avatar_id_of(conn, &key)?;
        ensure_row(conn, &key)?;
        conn.execute(
            "UPDATE profiles SET avatar_id = ?1, avatar_mime = ?2, updated_at = ?3
              WHERE account = ?4",
            params![id, mime, clock::now_ts(), key],
        )?;
        Ok(old)
    })();
    match stored {
        Ok(Some(old)) => remove_file(dir, &old),
        Ok(None) => {}
        Err(e) => {
            let _ = std::fs::remove_file(&path);
            return Err(e);
        }
    }
    Ok(Ok(get(conn, account, now_ms)?))
}

/// Remove `account`'s avatar (row and file) and return the profile.
pub fn clear_avatar(conn: &Connection, dir: &Path, account: &str, now_ms: i64) -> Result<Profile> {
    let key = account.to_ascii_lowercase();
    if let Some(old) = avatar_id_of(conn, &key)? {
        conn.execute(
            "UPDATE profiles SET avatar_id = NULL, avatar_mime = NULL, updated_at = ?1
              WHERE account = ?2",
            params![clock::now_ts(), key],
        )?;
        remove_file(dir, &old);
    }
    get(conn, account, now_ms)
}

/// `account`'s avatar bytes, if it has one and the file is present.
pub fn read_avatar(conn: &Connection, dir: &Path, account: &str) -> Result<Option<Vec<u8>>> {
    let Some(id) = avatar_id_of(conn, &account.to_ascii_lowercase())? else {
        return Ok(None);
    };
    if !valid_id(&id) {
        return Ok(None);
    }
    match std::fs::read(dir.join(&id)) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// The one file part of an avatar form: a file field named `avatar`.
fn avatar_field<'a>(parts: &[Part<'a>]) -> Result<&'a [u8], &'static str> {
    match parts {
        [p] if p.name == "avatar" && p.is_file => Ok(p.data),
        [] => Err("missing avatar field"),
        [_] => Err("the form needs one file field named avatar"),
        _ => Err("the form must hold exactly one file"),
    }
}

// ---------------------------------------------------------------- routes

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/profiles", http_get(list_route))
        .route("/v1/profiles/{account}/avatar", http_get(avatar_route))
        .route(
            "/v1/profile",
            put(put_profile).layer(DefaultBodyLimit::max(MAX_BODY)),
        )
        .route(
            "/v1/profile/avatar",
            put(put_avatar)
                .delete(delete_avatar)
                // The handler reads the raw body with its own cap; this keeps
                // any extractor limit above a full 2 MiB image as well.
                .layer(DefaultBodyLimit::max(MAX_AVATAR_BYTES + FORM_OVERHEAD)),
        )
        .route(
            "/v1/profile/status",
            put(put_status)
                .delete(delete_status)
                .layer(DefaultBodyLimit::max(MAX_BODY)),
        )
}

fn now_ms() -> i64 {
    crate::push::now_ms()
}

async fn list_route(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    caller(&st, &headers)?;
    let names = st.accounts.names();
    let now = now_ms();
    let mut all = with_db(&st, move |c| list(c, &names, now)).await?;
    // Integration bot accounts: the flag and the configured display name.
    for p in &mut all {
        st.hooks.overlay(p);
    }
    Ok(Json(json!({ "profiles": all })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProfileBody {
    display_name: Option<String>,
    title: Option<String>,
    bio: Option<String>,
    timezone: Option<String>,
}

fn check_edits(req: &ProfileBody) -> Result<Edits, &'static str> {
    Ok(Edits {
        display_name: req
            .display_name
            .as_deref()
            .map(check_display_name)
            .transpose()?,
        title: req.title.as_deref().map(check_title).transpose()?,
        bio: req.bio.as_deref().map(check_bio).transpose()?,
        timezone: req.timezone.as_deref().map(check_timezone).transpose()?,
    })
}

async fn put_profile(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let req: ProfileBody = json_body(&body)?;
    let edits = check_edits(&req).map_err(ApiError::bad_request)?;
    let now = now_ms();
    let p = with_db(&st, move |c| update(c, &me, &edits, now)).await?;
    Ok(Json(json!(p)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StatusBody {
    emoji: Option<String>,
    text: Option<String>,
    expires_at: Option<String>,
}

async fn put_status(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let req: StatusBody = json_body(&body)?;
    let now = now_ms();
    let status = check_status(
        req.emoji.as_deref(),
        req.text.as_deref(),
        req.expires_at.as_deref(),
        now,
    )
    .map_err(ApiError::bad_request)?;
    let p = with_db(&st, move |c| set_status(c, &me, &status, now)).await?;
    Ok(Json(json!(p)))
}

async fn delete_status(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let now = now_ms();
    let p = with_db(&st, move |c| clear_status(c, &me, now)).await?;
    Ok(Json(json!(p)))
}

async fn put_avatar(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let boundary = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(form_boundary)
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "expected multipart/form-data",
            )
        })?;
    let bytes = axum::body::to_bytes(body, MAX_AVATAR_BYTES + FORM_OVERHEAD)
        .await
        .map_err(|_| Refused::TooLarge.api_error())?;
    let parts = parse_form(&boundary, &bytes).map_err(ApiError::bad_request)?;
    let image = avatar_field(&parts)
        .map_err(ApiError::bad_request)?
        .to_vec();
    let dir = st.avatars_dir.clone();
    let now = now_ms();
    let p = with_db(&st, move |c| set_avatar(c, &dir, &me, &image, now))
        .await?
        .map_err(Refused::api_error)?;
    tracing::info!(account = %p.account, "avatar updated");
    Ok(Json(json!(p)))
}

async fn delete_avatar(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let dir = st.avatars_dir.clone();
    let now = now_ms();
    let p = with_db(&st, move |c| clear_avatar(c, &dir, &me, now)).await?;
    Ok(Json(json!(p)))
}

async fn avatar_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(account): UrlPath<String>,
) -> ApiResult<Response> {
    caller(&st, &headers)?;
    let name = st
        .accounts
        .names()
        .into_iter()
        .find(|n| n.eq_ignore_ascii_case(&account))
        .ok_or_else(ApiError::not_found)?;
    let dir = st.avatars_dir.clone();
    let bytes = with_db(&st, move |c| read_avatar(c, &dir, &name))
        .await?
        .ok_or_else(ApiError::not_found)?;
    // Re-detect from the bytes on disk; only the three avatar types are served.
    let mime = avatar_mime(&bytes).ok_or_else(ApiError::not_found)?;
    let mut resp = (StatusCode::OK, bytes).into_response();
    let h = resp.headers_mut();
    h.insert(CONTENT_TYPE, HeaderValue::from_static(mime));
    h.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static("sandbox"));
    h.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    h.insert(CONTENT_DISPOSITION, HeaderValue::from_static("inline"));
    Ok(resp)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::Fx;
    use axum::http::header::AUTHORIZATION;
    use axum::http::Request;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR avatar";
    const JPEG: &[u8] = b"\xff\xd8\xff\xe0\0\x10JFIF avatar";
    const WEBP: &[u8] = b"RIFF\x10\0\0\0WEBPVP8 avatar";
    const GIF: &[u8] = b"GIF89a avatar";
    const B: &str = "----avatarBoundary9";
    const NOW: i64 = 1_798_470_249_870; // 2026-12-28T15:04:09.870Z

    /// A form body: (field, filename, bytes).
    fn form(parts: &[(&str, Option<&str>, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        for (field, file, data) in parts {
            out.extend_from_slice(format!("--{B}\r\n").as_bytes());
            let disp = match file {
                Some(f) => format!(
                    "Content-Disposition: form-data; name=\"{field}\"; filename=\"{f}\"\r\n\
                     Content-Type: image/svg+xml\r\n"
                ),
                None => format!("Content-Disposition: form-data; name=\"{field}\"\r\n"),
            };
            out.extend_from_slice(disp.as_bytes());
            out.extend_from_slice(b"\r\n");
            out.extend_from_slice(data);
            out.extend_from_slice(b"\r\n");
        }
        out.extend_from_slice(format!("--{B}--\r\n").as_bytes());
        out
    }

    fn avatar_form(image: &[u8]) -> Vec<u8> {
        form(&[("avatar", Some("me.png"), image)])
    }

    fn ct() -> String {
        format!("multipart/form-data; boundary={B}")
    }

    async fn upload(fx: &Fx, token: Option<&str>, ct: &str, body: Vec<u8>) -> (StatusCode, Value) {
        let mut b = Request::builder()
            .method("PUT")
            .uri("/v1/profile/avatar")
            .header(CONTENT_TYPE, ct);
        if let Some(t) = token {
            b = b.header(AUTHORIZATION, format!("Bearer {t}"));
        }
        let (s, _, bytes) = fx.raw(b.body(Body::from(body)).unwrap()).await;
        (s, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    fn files_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn mode(p: &Path) -> u32 {
        std::fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    fn profile_of<'a>(list: &'a Value, account: &str) -> &'a Value {
        list["profiles"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["account"] == account)
            .unwrap()
    }

    #[test]
    fn text_fields() {
        assert_eq!(check_display_name("  Alice L.  ").unwrap(), "Alice L.");
        assert_eq!(check_display_name("").unwrap(), "");
        assert!(
            check_display_name(&"é".repeat(MAX_DISPLAY_NAME)).is_ok(),
            "chars, not bytes"
        );
        assert!(check_display_name(&"x".repeat(MAX_DISPLAY_NAME + 1)).is_err());
        assert!(check_title(&"x".repeat(MAX_TITLE)).is_ok());
        assert!(check_title(&"x".repeat(MAX_TITLE + 1)).is_err());
        assert_eq!(
            check_bio(" line one\nline two ").unwrap(),
            "line one\nline two"
        );
        assert!(check_bio(&"x".repeat(MAX_BIO)).is_ok());
        assert!(check_bio(&"x".repeat(MAX_BIO + 1)).is_err());
        for bad in [
            "a\nb",
            "a\tb",
            "a\u{0}b",
            "a\u{1b}[31m",
            "a\u{7f}",
            "evil\u{202e}gnp",
        ] {
            assert!(check_display_name(bad).is_err(), "{bad:?}");
            assert!(check_title(bad).is_err(), "{bad:?}");
        }
        assert!(check_bio("a\rb").is_err());
        assert!(check_bio("a\u{2066}b").is_err());
    }

    #[test]
    fn timezones() {
        for ok in [
            "UTC",
            "GMT",
            "EST5EDT",
            "America/Chicago",
            "America/Argentina/Buenos_Aires",
            "America/Port-au-Prince",
            "Etc/GMT+5",
            "Etc/GMT-14",
            "Asia/Ho_Chi_Minh",
        ] {
            assert!(valid_timezone(ok), "{ok}");
            assert_eq!(check_timezone(&format!(" {ok} ")).unwrap(), ok);
        }
        let long = format!("America/{}", "A".repeat(31));
        let too_long = format!("A{}/B", "b".repeat(MAX_TIMEZONE));
        for bad in [
            "",
            "utc",
            "america/chicago",
            "America/",
            "/UTC",
            "America//Chicago",
            "A/B/C/D",
            "America/New York",
            "../etc/passwd",
            "America/../x",
            "Etc/GMT 5",
            "UTC;DROP",
            "Europe/Zürich",
            long.as_str(),
            too_long.as_str(),
        ] {
            assert!(!valid_timezone(bad), "{bad}");
        }
        assert_eq!(check_timezone("   ").unwrap(), "", "empty clears");
        assert!(check_timezone("Mars/Olympus Mons").is_err());
    }

    #[test]
    fn status_emoji_shapes() {
        for ok in [
            "\u{1F389}",                          // party popper
            "\u{1F334}",                          // palm tree
            "\u{1F44D}\u{1F3FD}",                 // thumbs up, skin tone
            "\u{1F469}\u{200D}\u{1F4BB}",         // ZWJ sequence
            "\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}", // rainbow flag
            "\u{1F1FA}\u{1F1F8}",                 // regional indicators
            "\u{2764}\u{FE0F}",                   // heart + VS16
            "\u{2615}",                           // hot beverage
            "\u{2B50}",                           // star
            "1\u{FE0F}\u{20E3}",                  // keycap one
            "#\u{FE0F}\u{20E3}",                  // keycap hash
            "\u{1F389}\u{1F389}",
            ":party_parrot:",
            ":ok:",
        ] {
            assert!(valid_status_emoji(ok), "{ok}");
        }
        let long_custom = format!(":{}:", "a".repeat(31)); // 33 bytes
        let nine = "\u{1F389}".repeat(9); // 36 bytes
        for bad in [
            "",
            "a",
            "hi",
            ":)",
            ":x:",
            "::",
            ":",
            ":Caps:",
            ":a b:",
            "1",
            "#",
            "\u{200D}",
            "\u{FE0F}",
            "\u{1F389} ",
            "\u{1F389}a",
            "<script>",
            long_custom.as_str(),
            nine.as_str(),
        ] {
            assert!(!valid_status_emoji(bad), "{bad:?}");
        }
    }

    #[test]
    fn status_checks() {
        let soon = clock::format_ts(NOW + 60_000);
        let s = check_status(Some(" 🌴 "), Some(" Out sick "), Some(soon.as_str()), NOW).unwrap();
        assert_eq!(
            s,
            Status {
                emoji: "🌴".into(),
                text: "Out sick".into(),
                expires_ms: Some(NOW + 60_000)
            }
        );
        // Either half alone is enough; empty expiry means none.
        assert!(check_status(Some("🎉"), None, None, NOW).is_ok());
        let s = check_status(None, Some("Lunch"), Some(""), NOW).unwrap();
        assert_eq!(s.expires_ms, None);
        // An offset is accepted and normalized.
        let s = check_status(None, Some("x"), Some("2026-12-28T10:00:00-06:00"), NOW).unwrap();
        assert_eq!(
            clock::format_ts(s.expires_ms.unwrap()),
            "2026-12-28T16:00:00.000Z"
        );

        let past = clock::format_ts(NOW - 1);
        let now_exact = clock::format_ts(NOW);
        for (emoji, text, exp, want) in [
            (None, None, None, "status needs an emoji or text"),
            (Some(" "), Some(""), None, "status needs an emoji or text"),
            (
                Some("hi"),
                None,
                None,
                "emoji must be Unicode emoji or :custom: of at most 32 bytes",
            ),
            (
                None,
                Some("a\u{7}"),
                None,
                "text must be at most 120 characters with no control characters",
            ),
            (
                Some("🎉"),
                None,
                Some(past.as_str()),
                "expires_at must be in the future",
            ),
            (
                Some("🎉"),
                None,
                Some(now_exact.as_str()),
                "expires_at must be in the future",
            ),
            (
                Some("🎉"),
                None,
                Some("tomorrow"),
                "expires_at must be an RFC 3339 time such as 2026-12-29T17:00:00Z",
            ),
        ] {
            assert_eq!(check_status(emoji, text, exp, NOW), Err(want));
        }
        let long = "x".repeat(MAX_STATUS_TEXT + 1);
        assert!(check_status(None, Some(long.as_str()), None, NOW).is_err());
        assert!(check_status(None, Some("é".repeat(MAX_STATUS_TEXT).as_str()), None, NOW).is_ok());
    }

    #[test]
    fn edits_and_expiry_on_read() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        migrate(&conn).unwrap(); // idempotent
        assert_eq!(get(&conn, "alice", NOW).unwrap(), Profile::empty("alice"));

        let edits = Edits {
            display_name: Some("Alice".into()),
            timezone: Some("America/Chicago".into()),
            ..Default::default()
        };
        let p = update(&conn, "Alice", &edits, NOW).unwrap();
        assert_eq!(p.account, "Alice", "echoed as given");
        assert_eq!(p.display_name, "Alice");
        assert_eq!(p.title, "");
        // Omitted fields stay; given ones change (case-insensitive key).
        let p = update(
            &conn,
            "alice",
            &Edits {
                title: Some("SRE".into()),
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
        assert_eq!(
            (p.display_name.as_str(), p.title.as_str()),
            ("Alice", "SRE")
        );
        assert_eq!(p.timezone, "America/Chicago");

        let st = Status {
            emoji: "🌴".into(),
            text: "Away".into(),
            expires_ms: Some(NOW + 1000),
        };
        let p = set_status(&conn, "alice", &st, NOW).unwrap();
        assert_eq!(
            p.status_expires_at.as_deref(),
            Some("2026-12-28T15:04:10.870Z")
        );
        assert_eq!(p.status_text, "Away");
        let never = Status {
            emoji: String::new(),
            text: "Focus".into(),
            expires_ms: None,
        };
        set_status(&conn, "bob", &never, NOW).unwrap();

        // Still set just before expiry; cleared (and stored cleared) at it.
        let names = vec!["alice".to_string(), "bob".to_string(), "carol".to_string()];
        let before = list(&conn, &names, NOW + 999).unwrap();
        assert_eq!(before[0].status_emoji, "🌴");
        let after = list(&conn, &names, NOW + 1000).unwrap();
        assert_eq!(after[0].status_emoji, "");
        assert_eq!(after[0].status_text, "");
        assert_eq!(after[0].status_expires_at, None);
        assert_eq!(after[0].display_name, "Alice", "only the status goes");
        assert_eq!(after[1].status_text, "Focus", "no expiry, never cleared");
        assert_eq!(after[2], Profile::empty("carol"));
        let (text, ms): (String, Option<i64>) = conn
            .query_row(
                "SELECT status_text, status_expires_ms FROM profiles WHERE account = 'alice'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((text.as_str(), ms), ("", None));

        // get() clears too, and a stale row read at a later clock is masked.
        set_status(&conn, "alice", &st, NOW).unwrap();
        assert_eq!(get(&conn, "alice", NOW + 5000).unwrap().status_text, "");
        let masked = live(
            Profile {
                status_text: "x".into(),
                ..Profile::empty("a")
            },
            Some(NOW),
            NOW,
        );
        assert_eq!(masked.status_text, "");
        assert_eq!(clear_expired(&conn, NOW + 5000).unwrap(), 0);

        let p = clear_status(&conn, "bob", NOW).unwrap();
        assert_eq!(p.status_text, "");
        // Clearing for an account with no row is harmless.
        assert_eq!(
            clear_status(&conn, "carol", NOW).unwrap(),
            Profile::empty("carol")
        );
        // Rows for names not asked for are left out.
        assert_eq!(list(&conn, &["carol".to_string()], NOW).unwrap().len(), 1);
    }

    #[test]
    fn avatar_files_permissions_and_replacement() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        let dir = fx.state.avatars_dir.clone();
        assert_eq!(mode(&dir), 0o700, "avatar dir is private");

        let p = set_avatar(&conn, &dir, "alice", PNG, NOW).unwrap().unwrap();
        let first = p.avatar_id.clone().unwrap();
        assert!(valid_id(&first));
        assert_eq!(files_in(&dir), [first.clone()]);
        assert_eq!(mode(&dir.join(&first)), 0o600);
        assert_eq!(read_avatar(&conn, &dir, "ALICE").unwrap().unwrap(), PNG);

        // Replacing removes the old file.
        let p = set_avatar(&conn, &dir, "alice", JPEG, NOW)
            .unwrap()
            .unwrap();
        let second = p.avatar_id.clone().unwrap();
        assert_ne!(first, second, "a new id busts caches");
        assert_eq!(files_in(&dir), [second.clone()]);
        assert_eq!(mode(&dir.join(&second)), 0o600);
        let p = set_avatar(&conn, &dir, "bob", WEBP, NOW).unwrap().unwrap();
        assert!(p.avatar_id.is_some());
        assert_eq!(files_in(&dir).len(), 2);

        // Refusals leave nothing new on disk and keep the current avatar.
        let r = |bytes: &[u8]| {
            set_avatar(&conn, &dir, "alice", bytes, NOW)
                .unwrap()
                .unwrap_err()
        };
        assert_eq!(r(b""), Refused::Empty);
        assert_eq!(r(GIF), Refused::NotImage, "GIF is not an avatar type");
        assert_eq!(r(b"<svg onload=alert(1)>"), Refused::NotImage);
        assert_eq!(r(b"%PDF-1.7"), Refused::NotImage);
        let mut big = PNG.to_vec();
        big.resize(MAX_AVATAR_BYTES + 1, 0);
        assert_eq!(r(&big), Refused::TooLarge);
        assert_eq!(files_in(&dir).len(), 2);
        assert_eq!(
            get(&conn, "alice", NOW).unwrap().avatar_id,
            Some(second.clone())
        );
        // Exactly the cap is fine.
        big.truncate(MAX_AVATAR_BYTES);
        let p = set_avatar(&conn, &dir, "carol", &big, NOW)
            .unwrap()
            .unwrap();
        assert!(p.avatar_id.is_some());

        // Clearing removes the row's id and the file; again is a no-op.
        let p = clear_avatar(&conn, &dir, "alice", NOW).unwrap();
        assert_eq!(p.avatar_id, None);
        assert!(!dir.join(&second).exists());
        assert_eq!(
            clear_avatar(&conn, &dir, "alice", NOW).unwrap().avatar_id,
            None
        );
        assert!(read_avatar(&conn, &dir, "alice").unwrap().is_none());
        assert!(read_avatar(&conn, &dir, "nobody").unwrap().is_none());

        // A missing file reads as none; a tampered id is never used as a path.
        let bob_id = get(&conn, "bob", NOW).unwrap().avatar_id.unwrap();
        std::fs::remove_file(dir.join(&bob_id)).unwrap();
        assert!(read_avatar(&conn, &dir, "bob").unwrap().is_none());
        conn.execute(
            "UPDATE profiles SET avatar_id = '../x' WHERE account = 'bob'",
            [],
        )
        .unwrap();
        assert!(read_avatar(&conn, &dir, "bob").unwrap().is_none());
        // Replacing over a missing or bogus old file still works.
        assert!(set_avatar(&conn, &dir, "bob", PNG, NOW).unwrap().is_ok());
    }

    #[test]
    fn avatar_form_fields() {
        let body = avatar_form(PNG);
        let parts = parse_form(B, &body).unwrap();
        assert_eq!(avatar_field(&parts).unwrap(), PNG);
        let cases: Vec<(Vec<u8>, &str)> = vec![
            (form(&[]), "missing avatar field"),
            (
                form(&[("avatar", None, PNG)]),
                "the form needs one file field named avatar",
            ),
            (
                form(&[("image", Some("a.png"), PNG)]),
                "the form needs one file field named avatar",
            ),
            (
                form(&[
                    ("avatar", Some("a.png"), PNG),
                    ("avatar", Some("b.png"), PNG),
                ]),
                "the form must hold exactly one file",
            ),
            (
                form(&[
                    ("avatar", Some("a.png"), PNG),
                    ("account", None, &b"bob"[..]),
                ]),
                "the form must hold exactly one file",
            ),
        ];
        for (body, want) in cases {
            let parts = parse_form(B, &body).unwrap();
            assert_eq!(avatar_field(&parts), Err(want));
        }
    }

    #[tokio::test]
    async fn every_route_needs_a_token() {
        let fx = Fx::new();
        for (method, uri) in [
            ("GET", "/v1/profiles"),
            ("GET", "/v1/profiles/alice/avatar"),
            ("PUT", "/v1/profile"),
            ("PUT", "/v1/profile/status"),
            ("DELETE", "/v1/profile/status"),
            ("DELETE", "/v1/profile/avatar"),
        ] {
            let (s, _) = fx.send(method, uri, None, Some(json!({}))).await;
            assert_eq!(s, StatusCode::UNAUTHORIZED, "{method} {uri}");
            let (s, _) = fx.send(method, uri, Some("bogus"), Some(json!({}))).await;
            assert_eq!(s, StatusCode::UNAUTHORIZED, "{method} {uri}");
        }
        let (s, _) = upload(&fx, None, &ct(), avatar_form(PNG)).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
        assert!(files_in(&fx.state.avatars_dir).is_empty());
    }

    #[tokio::test]
    async fn profiles_over_http() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;

        // Every configured account, saved or not.
        let (s, b) = fx.get("/v1/profiles", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        let accounts: Vec<&str> = b["profiles"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["account"].as_str().unwrap())
            .collect();
        assert_eq!(accounts, ["alice", "bob", "carol"]);
        assert_eq!(
            b["profiles"][2],
            json!({"account": "carol", "display_name": "", "title": "", "bio": "",
                   "timezone": "", "avatar_id": null, "status_emoji": "",
                   "status_text": "", "status_expires_at": null})
        );

        let (s, p) = fx
            .send(
                "PUT",
                "/v1/profile",
                Some(&alice),
                Some(json!({"display_name": " Alice L ", "title": "SRE",
                            "bio": "Pager\nfriend", "timezone": "America/Chicago"})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{p}");
        assert_eq!(
            p,
            json!({"account": "alice", "display_name": "Alice L", "title": "SRE",
                   "bio": "Pager\nfriend", "timezone": "America/Chicago", "avatar_id": null,
                   "status_emoji": "", "status_text": "", "status_expires_at": null})
        );
        // Omitted (or null) fields stay; "" clears.
        let (_, p) = fx
            .send(
                "PUT",
                "/v1/profile",
                Some(&alice),
                Some(json!({"title": "", "bio": null})),
            )
            .await;
        assert_eq!(p["title"], "");
        assert_eq!(p["bio"], "Pager\nfriend");
        assert_eq!(p["display_name"], "Alice L");
        let (s, p) = fx
            .request("PUT", "/v1/profile", Some(&alice), Body::empty())
            .await;
        assert_eq!(
            (s, p["display_name"].as_str()),
            (StatusCode::OK, Some("Alice L"))
        );

        for body in [
            json!({"display_name": "x".repeat(65)}),
            json!({"title": "x".repeat(81)}),
            json!({"bio": "x".repeat(281)}),
            json!({"timezone": "Not A Zone"}),
            json!({"timezone": "america/chicago"}),
            json!({"display_name": 5}),
            json!({"display_name": "ok", "avatar_id": "0123"}),
            json!({"status_text": "sneaky"}),
            json!({"nickname": "x"}),
        ] {
            let (s, _) = fx
                .send("PUT", "/v1/profile", Some(&alice), Some(body.clone()))
                .await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{body}");
        }
        let (s, _) = fx
            .request("PUT", "/v1/profile", Some(&alice), Body::from("{nope"))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let big = json!({"bio": "x".repeat(MAX_BODY)});
        let (s, _) = fx.send("PUT", "/v1/profile", Some(&alice), Some(big)).await;
        assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);

        // Status.
        let later = clock::format_ts(now_ms() + 3_600_000);
        let (s, p) = fx
            .send(
                "PUT",
                "/v1/profile/status",
                Some(&alice),
                Some(json!({"emoji": ":party_parrot:", "text": "Launch day", "expires_at": later})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{p}");
        assert_eq!(p["status_emoji"], ":party_parrot:");
        assert_eq!(p["status_text"], "Launch day");
        assert_eq!(p["status_expires_at"], later.as_str());
        let past = clock::format_ts(now_ms() - 1000);
        for body in [
            json!({}),
            json!({"emoji": "", "text": " "}),
            json!({"emoji": "nope"}),
            json!({"text": "x".repeat(121)}),
            json!({"text": "hi", "expires_at": past}),
            json!({"text": "hi", "expires_at": "soon"}),
            json!({"text": "hi", "until": later}),
        ] {
            let (s, _) = fx
                .send(
                    "PUT",
                    "/v1/profile/status",
                    Some(&alice),
                    Some(body.clone()),
                )
                .await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{body}");
        }
        let (_, b) = fx.get("/v1/profiles", Some(&bob)).await;
        assert_eq!(
            profile_of(&b, "alice")["status_text"],
            "Launch day",
            "refusals kept it"
        );
        let (s, p) = fx
            .send("DELETE", "/v1/profile/status", Some(&alice), None)
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(
            (p["status_emoji"].as_str(), p["status_text"].as_str()),
            (Some(""), Some(""))
        );
        assert_eq!(p["status_expires_at"], Value::Null);
        assert_eq!(p["display_name"], "Alice L");
    }

    #[tokio::test]
    async fn avatars_over_http() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let dir = fx.state.avatars_dir.clone();
        let fetch = |token: Option<String>, account: &'static str| {
            let fx = &fx;
            async move {
                let mut b = Request::builder().uri(format!("/v1/profiles/{account}/avatar"));
                if let Some(t) = token {
                    b = b.header(AUTHORIZATION, format!("Bearer {t}"));
                }
                fx.raw(b.body(Body::empty()).unwrap()).await
            }
        };
        assert_eq!(
            fetch(Some(bob.clone()), "alice").await.0,
            StatusCode::NOT_FOUND,
            "none yet"
        );

        let (s, p) = upload(&fx, Some(&alice), &ct(), avatar_form(PNG)).await;
        assert_eq!(s, StatusCode::OK, "{p}");
        let first = p["avatar_id"].as_str().unwrap().to_string();
        assert_eq!(files_in(&dir), [first.clone()]);
        assert_eq!(mode(&dir.join(&first)), 0o600);

        let (s, h, bytes) = fetch(Some(bob.clone()), "ALICE").await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(bytes, PNG);
        assert_eq!(h[CONTENT_TYPE], "image/png");
        assert_eq!(h[X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(h[CONTENT_SECURITY_POLICY], "sandbox");
        assert_eq!(h[CACHE_CONTROL], "private, no-store");
        assert_eq!(fetch(None, "alice").await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            fetch(Some(bob.clone()), "nobody").await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fetch(Some(bob.clone()), "bob").await.0,
            StatusCode::NOT_FOUND
        );
        let (_, b) = fx.get("/v1/profiles", Some(&bob)).await;
        assert_eq!(profile_of(&b, "alice")["avatar_id"], first.as_str());

        // A full 2 MiB image fits through the body limit; replacing removes
        // the old file.
        let mut full = WEBP.to_vec();
        full.resize(MAX_AVATAR_BYTES, 0);
        let (s, p) = upload(&fx, Some(&alice), &ct(), avatar_form(&full)).await;
        assert_eq!(s, StatusCode::OK, "{p}");
        let second = p["avatar_id"].as_str().unwrap().to_string();
        assert_ne!(second, first);
        assert_eq!(files_in(&dir), [second.clone()]);
        let (_, h, bytes) = fetch(Some(bob.clone()), "alice").await;
        assert_eq!(
            (h[CONTENT_TYPE].to_str().unwrap(), bytes.len()),
            ("image/webp", MAX_AVATAR_BYTES)
        );

        // Refusals.
        let mut over = PNG.to_vec();
        over.resize(MAX_AVATAR_BYTES + 1, 0);
        let cases: Vec<(String, Vec<u8>, StatusCode)> = vec![
            (ct(), avatar_form(&over), StatusCode::PAYLOAD_TOO_LARGE),
            (
                ct(),
                vec![0u8; MAX_AVATAR_BYTES + FORM_OVERHEAD + 1],
                StatusCode::PAYLOAD_TOO_LARGE,
            ),
            (ct(), avatar_form(GIF), StatusCode::UNSUPPORTED_MEDIA_TYPE),
            (
                ct(),
                avatar_form(b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ),
            (
                ct(),
                avatar_form(b"<!doctype html><script>x</script>"),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ),
            (ct(), avatar_form(b""), StatusCode::BAD_REQUEST),
            (
                ct(),
                form(&[("image", Some("a.png"), PNG)]),
                StatusCode::BAD_REQUEST,
            ),
            (ct(), b"not multipart".to_vec(), StatusCode::BAD_REQUEST),
            (
                "image/png".to_string(),
                PNG.to_vec(),
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
            ),
        ];
        for (ctype, body, want) in cases {
            assert_eq!(
                upload(&fx, Some(&alice), &ctype, body).await.0,
                want,
                "{ctype}"
            );
        }
        assert_eq!(
            files_in(&dir),
            [second.clone()],
            "refusals left nothing behind"
        );

        // A tampered file on disk is not served.
        std::fs::write(dir.join(&second), b"<html>").unwrap();
        assert_eq!(
            fetch(Some(bob.clone()), "alice").await.0,
            StatusCode::NOT_FOUND
        );

        let (s, p) = fx
            .send("DELETE", "/v1/profile/avatar", Some(&alice), None)
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(p["avatar_id"], Value::Null);
        assert!(files_in(&dir).is_empty());
        assert_eq!(
            fetch(Some(bob.clone()), "alice").await.0,
            StatusCode::NOT_FOUND
        );
        let (s, _) = fx
            .send("DELETE", "/v1/profile/avatar", Some(&alice), None)
            .await;
        assert_eq!(s, StatusCode::OK, "idempotent");
    }

    #[tokio::test]
    async fn one_account_cannot_change_another() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        fx.send(
            "PUT",
            "/v1/profile",
            Some(&bob),
            Some(json!({"display_name": "Bob"})),
        )
        .await;
        fx.send(
            "PUT",
            "/v1/profile/status",
            Some(&bob),
            Some(json!({"text": "Here"})),
        )
        .await;
        let (s, _) = upload(&fx, Some(&bob), &ct(), avatar_form(PNG)).await;
        assert_eq!(s, StatusCode::OK);
        let (_, before) = fx.get("/v1/profiles", Some(&bob)).await;
        let bob_before = profile_of(&before, "bob").clone();

        // An account in the body is an unknown field: 400.
        for (uri, body) in [
            (
                "/v1/profile",
                json!({"account": "bob", "display_name": "Mallory"}),
            ),
            (
                "/v1/profile/status",
                json!({"account": "bob", "text": "pwned"}),
            ),
        ] {
            let (s, _) = fx.send("PUT", uri, Some(&alice), Some(body)).await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{uri}");
        }
        // Write routes addressed at another account do not exist.
        for (method, uri) in [
            ("PUT", "/v1/profiles/bob"),
            ("PATCH", "/v1/profiles/bob"),
            ("DELETE", "/v1/profiles/bob"),
            ("PUT", "/v1/profiles/bob/avatar"),
            ("DELETE", "/v1/profiles/bob/avatar"),
            ("PUT", "/v1/profiles/bob/status"),
            ("DELETE", "/v1/profiles/bob/status"),
            ("PUT", "/v1/profile/bob"),
            ("PUT", "/v1/profile/bob/status"),
        ] {
            let (s, _) = fx
                .send(
                    method,
                    uri,
                    Some(&alice),
                    Some(json!({"display_name": "Mallory", "text": "x"})),
                )
                .await;
            assert!(
                s == StatusCode::NOT_FOUND || s == StatusCode::METHOD_NOT_ALLOWED,
                "{method} {uri}: {s}"
            );
        }
        let mut b = Request::builder()
            .method("PUT")
            .uri("/v1/profiles/bob/avatar")
            .header(CONTENT_TYPE, ct());
        b = b.header(AUTHORIZATION, format!("Bearer {alice}"));
        let (s, _, _) = fx.raw(b.body(Body::from(avatar_form(JPEG))).unwrap()).await;
        assert!(
            s == StatusCode::NOT_FOUND || s == StatusCode::METHOD_NOT_ALLOWED,
            "{s}"
        );

        // alice's own writes and deletes touch only alice.
        fx.send(
            "PUT",
            "/v1/profile",
            Some(&alice),
            Some(json!({"display_name": "Alice"})),
        )
        .await;
        fx.send("DELETE", "/v1/profile/status", Some(&alice), None)
            .await;
        fx.send("DELETE", "/v1/profile/avatar", Some(&alice), None)
            .await;
        let (_, after) = fx.get("/v1/profiles", Some(&alice)).await;
        assert_eq!(profile_of(&after, "bob"), &bob_before, "bob untouched");
        assert_eq!(profile_of(&after, "alice")["display_name"], "Alice");
        assert_eq!(
            files_in(&fx.state.avatars_dir).len(),
            1,
            "bob's avatar file kept"
        );
        let req = Request::builder()
            .uri("/v1/profiles/bob/avatar")
            .header(AUTHORIZATION, format!("Bearer {alice}"))
            .body(Body::empty())
            .unwrap();
        let (s, _, bytes) = fx.raw(req).await;
        assert_eq!((s, bytes.as_slice()), (StatusCode::OK, PNG));
    }

    #[tokio::test]
    async fn database_errors_are_500() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        fx.state
            .db
            .lock()
            .unwrap()
            .execute_batch("DROP TABLE profiles")
            .unwrap();
        let (s, _) = upload(&fx, Some(&alice), &ct(), avatar_form(PNG)).await;
        assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(
            files_in(&fx.state.avatars_dir).is_empty(),
            "the new file is removed"
        );
        let (s, _) = fx.get("/v1/profiles", Some(&alice)).await;
        assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR);
    }
}
