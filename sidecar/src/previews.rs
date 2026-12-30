//! Link previews (see `docs/API.md`, "Link previews").
//!
//! - Ingest never fetches. For a fresh `PRIVMSG` (or edit) whose text names
//!   an `http(s)` link, the tailer adds one row to `preview_jobs` inside its
//!   own transaction ([`job_for`], [`enqueue`]) and wakes the worker. Replayed
//!   old history is never queued (`push::FRESH_MS`), and the queue is
//!   bounded ([`MAX_QUEUE`]).
//! - The worker ([`spawn_worker`]) runs at most [`MAX_CONCURRENT`] jobs at
//!   once. A job reads the message's current text, picks up to
//!   [`MAX_URLS_PER_MESSAGE`] links outside code ([`extract_urls`]), links
//!   them to the message, fetches the ones not in the cache, and publishes a
//!   `previews` change for the conversation.
//! - Fetching is SSRF-guarded ([`Fetcher`]): `http` / `https` on port 80 or
//!   443, no userinfo, every resolved address checked ([`is_public_ip`]) by
//!   the client's own resolver so the connection uses exactly the checked
//!   addresses, at most [`MAX_REDIRECTS`] redirects (each rechecked), no
//!   proxy, no cookies, no compression, [`FETCH_TIMEOUT`], and at most
//!   [`MAX_HTML_BYTES`] of HTML. `allow_private` (tests only) lifts the
//!   address and port rules.
//! - The preview image is fetched by the sidecar ([`MAX_IMAGE_BYTES`],
//!   PNG / JPEG / GIF / WebP by magic bytes) and served from
//!   `GET /v1/previews/images/{id}` to accounts that can see a message using
//!   it, so browsers never contact the linked site.
//! - The cache is keyed by URL (24 h; failures 1 h) and bounded in entries
//!   and image bytes ([`MAX_CACHE_ENTRIES`], [`MAX_CACHE_IMAGE_BYTES`]).
//! - Authors can remove previews from their message (sticky, also across
//!   later edits). An edit refreshes; a delete removes.
//! - Each account can turn previews off for itself
//!   (`/v1/preferences/link-previews`); clients honor it when rendering.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as UrlPath, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_SECURITY_POLICY, CONTENT_TYPE,
    X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Json, Router};
use reqwest::Url;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::sync::{oneshot, Notify};
use tokio::task::{JoinHandle, JoinSet};

use crate::api::{caller, check_msgid, json_body, with_db, ApiError, ApiResult, Shared};
use crate::changes::{self, Scope};
use crate::edits::EDIT_TAG;
use crate::files::{new_id, valid_id};
use crate::ingest::Applied;
use crate::push::{now_ms, parse_ts, FRESH_MS};
use crate::store::{self, Conv};

/// Most links previewed per message.
pub const MAX_URLS_PER_MESSAGE: usize = 3;
/// Longest URL considered.
pub const MAX_URL_LEN: usize = 2048;
/// Whole-fetch limit (page with its redirects; the image separately).
pub const FETCH_TIMEOUT: Duration = Duration::from_secs(5);
/// Most redirects followed; each target is checked again.
pub const MAX_REDIRECTS: usize = 3;
/// Most HTML read from a page (the rest is ignored).
pub const MAX_HTML_BYTES: usize = 512 * 1024;
/// Largest preview image kept.
pub const MAX_IMAGE_BYTES: usize = 2 * 1024 * 1024;
/// A good preview is reused this long.
pub const OK_TTL_MS: i64 = 24 * 3600 * 1000;
/// A failed fetch is not retried for this long.
pub const FAIL_TTL_MS: i64 = 3600 * 1000;
/// Most cached URLs (oldest fetched are dropped first).
pub const MAX_CACHE_ENTRIES: i64 = 5000;
/// Most image bytes cached (oldest images are dropped first).
pub const MAX_CACHE_IMAGE_BYTES: i64 = 64 * 1024 * 1024;
/// Most queued jobs; more are dropped (no preview for those messages).
pub const MAX_QUEUE: i64 = 256;
/// Jobs fetched at the same time.
pub const MAX_CONCURRENT: usize = 4;
/// Longest title, description, and site name kept, in characters.
pub const MAX_TITLE_CHARS: usize = 200;
pub const MAX_DESCRIPTION_CHARS: usize = 400;
pub const MAX_SITE_CHARS: usize = 100;
/// The worker also looks for jobs this often (wakes from ingest are the
/// normal path).
const TICK: Duration = Duration::from_secs(2);

const HTML_ACCEPT: &str = "text/html,application/xhtml+xml;q=0.9";
const IMAGE_ACCEPT: &str = "image/png,image/jpeg,image/gif,image/webp";

/// Worker settings (`[link_previews]`).
#[derive(Debug, Clone, Default)]
pub struct Settings {
    /// Tests only: allow private, loopback, and other non-public addresses
    /// and any port.
    pub allow_private: bool,
    /// The app's own origin (`cors_origin`); links to it are not fetched.
    pub own_origin: Option<String>,
}

/// One preview on a message object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Preview {
    pub url: String,
    pub title: String,
    pub description: String,
    pub site_name: String,
    /// Served by `GET /v1/previews/images/{id}`; `null` without an image.
    pub image_id: Option<String>,
}

// ---------------------------------------------------------------- storage

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS link_previews (
    url TEXT PRIMARY KEY,
    ok INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    site_name TEXT NOT NULL DEFAULT '',
    image_id TEXT,
    fetched_ms INTEGER NOT NULL,
    expires_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS link_previews_fetched ON link_previews (fetched_ms);
CREATE TABLE IF NOT EXISTS preview_images (
    id TEXT PRIMARY KEY,
    mime TEXT NOT NULL,
    bytes BLOB NOT NULL,
    size INTEGER NOT NULL,
    created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS message_previews (
    msgid TEXT NOT NULL,
    pos INTEGER NOT NULL,
    url TEXT NOT NULL,
    PRIMARY KEY (msgid, pos)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS message_previews_url ON message_previews (url);
CREATE TABLE IF NOT EXISTS previews_removed (
    msgid TEXT PRIMARY KEY
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS preview_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    msgid TEXT NOT NULL UNIQUE,
    queued_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS link_preview_prefs (
    account TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL
) WITHOUT ROWID;
";

/// Idempotent.
pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// The previews of `msgid`, in link order. Failed fetches and removed
/// previews are left out; a deleted message has none.
pub fn for_message(conn: &Connection, msgid: &str, deleted: bool) -> Result<Vec<Preview>> {
    if deleted {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare_cached(
        "SELECT lp.url, lp.title, lp.description, lp.site_name, lp.image_id
           FROM message_previews mp JOIN link_previews lp ON lp.url = mp.url
          WHERE mp.msgid = ?1 AND lp.ok = 1
          ORDER BY mp.pos",
    )?;
    let rows = stmt
        .query_map(params![msgid], |r| {
            Ok(Preview {
                url: r.get(0)?,
                title: r.get(1)?,
                description: r.get(2)?,
                site_name: r.get(3)?,
                image_id: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// An edit changed the text: forget its links until the worker looks again.
pub fn clear_message(conn: &Connection, msgid: &str) -> Result<()> {
    conn.execute(
        "DELETE FROM message_previews WHERE msgid = ?1",
        params![msgid],
    )?;
    Ok(())
}

/// The message was deleted: forget its links and any queued job.
pub fn forget_message(conn: &Connection, msgid: &str) -> Result<()> {
    clear_message(conn, msgid)?;
    conn.execute("DELETE FROM preview_jobs WHERE msgid = ?1", params![msgid])?;
    Ok(())
}

/// The author removed the previews: for good, edits included.
pub fn remove_message(conn: &Connection, msgid: &str) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO previews_removed (msgid) VALUES (?1)",
        params![msgid],
    )?;
    forget_message(conn, msgid)
}

pub fn is_removed(conn: &Connection, msgid: &str) -> Result<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM previews_removed WHERE msgid = ?1",
            params![msgid],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// Queue a job for `msgid`. False when already queued or the queue is full.
pub fn enqueue(conn: &Connection, msgid: &str, now: i64) -> Result<bool> {
    let queued: i64 = conn.query_row("SELECT COUNT(*) FROM preview_jobs", [], |r| r.get(0))?;
    if queued >= MAX_QUEUE {
        tracing::debug!("link preview queue full; job dropped");
        return Ok(false);
    }
    let added = conn.execute(
        "INSERT OR IGNORE INTO preview_jobs (msgid, queued_ms) VALUES (?1, ?2)",
        params![msgid, now],
    )?;
    Ok(added == 1)
}

/// Take the oldest job. Jobs older than `push::FRESH_MS` (a long outage)
/// are dropped instead.
pub fn claim(conn: &Connection, now: i64) -> Result<Option<String>> {
    conn.execute(
        "DELETE FROM preview_jobs WHERE queued_ms < ?1",
        params![now - FRESH_MS],
    )?;
    let row = conn
        .query_row(
            "SELECT id, msgid FROM preview_jobs ORDER BY id LIMIT 1",
            [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((id, msgid)) = row else {
        return Ok(None);
    };
    conn.execute("DELETE FROM preview_jobs WHERE id = ?1", params![id])?;
    Ok(Some(msgid))
}

/// Previews are off: nothing would ever run what is queued.
pub fn clear_jobs(conn: &Connection) -> Result<()> {
    conn.execute("DELETE FROM preview_jobs", [])?;
    Ok(())
}

/// Whether `account` wants previews shown (default yes).
pub fn user_enabled(conn: &Connection, account: &str) -> Result<bool> {
    Ok(conn
        .query_row(
            "SELECT enabled FROM link_preview_prefs WHERE account = ?1",
            params![account.to_ascii_lowercase()],
            |r| r.get::<_, bool>(0),
        )
        .optional()?
        .unwrap_or(true))
}

pub fn set_user_enabled(conn: &Connection, account: &str, enabled: bool) -> Result<()> {
    conn.execute(
        "INSERT INTO link_preview_prefs (account, enabled) VALUES (?1, ?2)
         ON CONFLICT(account) DO UPDATE SET enabled = excluded.enabled",
        params![account.to_ascii_lowercase(), enabled],
    )?;
    Ok(())
}

/// A preview image and its type, if `viewer` can see a message using it.
pub fn image_for(conn: &Connection, viewer: &str, id: &str) -> Result<Option<(String, Vec<u8>)>> {
    let sql = format!(
        "SELECT pi.mime, pi.bytes FROM preview_images pi
          WHERE pi.id = ?1 AND EXISTS (
                SELECT 1 FROM link_previews lp
                  JOIN message_previews mp ON mp.url = lp.url
                  JOIN messages m ON m.msgid = mp.msgid
                 WHERE lp.image_id = pi.id AND lp.ok = 1 AND m.deleted = 0 AND {})",
        store::visible_sql("?2")
    );
    Ok(conn
        .query_row(&sql, params![id, viewer.to_ascii_lowercase()], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
        })
        .optional()?)
}

/// A fetched page: the cleaned fields and the image, if any.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fetch {
    pub title: String,
    pub description: String,
    pub site_name: String,
    pub image: Option<(&'static str, Vec<u8>)>,
}

/// Cache the outcome for `url` (`None`: failed) and keep the cache bounded.
pub fn store_result(conn: &Connection, url: &str, got: Option<&Fetch>, now: i64) -> Result<()> {
    store_result_bounded(
        conn,
        url,
        got,
        now,
        MAX_CACHE_ENTRIES,
        MAX_CACHE_IMAGE_BYTES,
    )
}

fn store_result_bounded(
    conn: &Connection,
    url: &str,
    got: Option<&Fetch>,
    now: i64,
    max_rows: i64,
    max_bytes: i64,
) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    let old_image: Option<String> = tx
        .query_row(
            "SELECT image_id FROM link_previews WHERE url = ?1",
            params![url],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    if let Some(id) = old_image {
        tx.execute("DELETE FROM preview_images WHERE id = ?1", params![id])?;
    }
    let (ok, title, description, site, image_id, expires) = match got {
        Some(f) => {
            let image_id = match &f.image {
                Some((mime, bytes)) => {
                    let id = new_id()?;
                    tx.execute(
                        "INSERT INTO preview_images (id, mime, bytes, size, created_ms)
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![id, *mime, bytes.as_slice(), bytes.len() as i64, now],
                    )?;
                    Some(id)
                }
                None => None,
            };
            (
                true,
                f.title.as_str(),
                f.description.as_str(),
                f.site_name.as_str(),
                image_id,
                now + OK_TTL_MS,
            )
        }
        None => (false, "", "", "", None, now + FAIL_TTL_MS),
    };
    tx.execute(
        "INSERT INTO link_previews
              (url, ok, title, description, site_name, image_id, fetched_ms, expires_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(url) DO UPDATE SET
              ok = excluded.ok, title = excluded.title,
              description = excluded.description, site_name = excluded.site_name,
              image_id = excluded.image_id, fetched_ms = excluded.fetched_ms,
              expires_ms = excluded.expires_ms",
        params![url, ok, title, description, site, image_id, now, expires],
    )?;
    enforce_bounds(&tx, max_rows, max_bytes)?;
    tx.commit()?;
    Ok(())
}

/// Drop the oldest cache entries over `max_rows`, then the oldest images
/// over `max_bytes`. Messages using a dropped entry just show no preview.
fn enforce_bounds(conn: &Connection, max_rows: i64, max_bytes: i64) -> Result<()> {
    let rows: i64 = conn.query_row("SELECT COUNT(*) FROM link_previews", [], |r| r.get(0))?;
    if rows > max_rows {
        conn.execute(
            "DELETE FROM link_previews WHERE url IN
                (SELECT url FROM link_previews ORDER BY fetched_ms ASC, url ASC LIMIT ?1)",
            params![rows - max_rows],
        )?;
    }
    conn.execute(
        "DELETE FROM preview_images WHERE id NOT IN
            (SELECT image_id FROM link_previews WHERE image_id IS NOT NULL)",
        [],
    )?;
    let mut total: i64 = conn.query_row(
        "SELECT COALESCE(SUM(size), 0) FROM preview_images",
        [],
        |r| r.get(0),
    )?;
    if total <= max_bytes {
        return Ok(());
    }
    let oldest = {
        let mut stmt =
            conn.prepare("SELECT id, size FROM preview_images ORDER BY created_ms ASC, id ASC")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    for (id, size) in oldest {
        if total <= max_bytes {
            break;
        }
        conn.execute(
            "UPDATE link_previews SET image_id = NULL WHERE image_id = ?1",
            params![id],
        )?;
        conn.execute("DELETE FROM preview_images WHERE id = ?1", params![id])?;
        total -= size;
    }
    Ok(())
}

/// What a job has to do: the message's conversation (for the change) and
/// the links not fresh in the cache.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    pub conv: Conv,
    pub fetch: Vec<Url>,
}

/// Link the message's current links and say which need fetching. `None`
/// when there is nothing to fetch or publish (no message, no links before
/// or now).
pub fn plan_job(conn: &Connection, msgid: &str, s: &Settings, now: i64) -> Result<Option<Plan>> {
    let Some(m) = store::select_messages(conn, "WHERE msgid = ?1", params![msgid])?
        .into_iter()
        .next()
    else {
        return Ok(None);
    };
    let Some(conv) = Conv::from_key(&m.conv) else {
        return Ok(None);
    };
    let urls = if m.deleted || m.command != "PRIVMSG" || is_removed(conn, msgid)? {
        Vec::new()
    } else {
        extract_urls(&m.text, s)
    };
    let before: Vec<String> = {
        let mut stmt =
            conn.prepare("SELECT url FROM message_previews WHERE msgid = ?1 ORDER BY pos")?;
        let rows = stmt
            .query_map(params![msgid], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        rows
    };
    if urls.is_empty() && before.is_empty() {
        return Ok(None);
    }
    if before != urls {
        clear_message(conn, msgid)?;
        for (pos, u) in urls.iter().enumerate() {
            conn.execute(
                "INSERT INTO message_previews (msgid, pos, url) VALUES (?1, ?2, ?3)",
                params![msgid, pos as i64, u],
            )?;
        }
    }
    let mut fetch = Vec::new();
    for u in &urls {
        let fresh = conn
            .query_row(
                "SELECT expires_ms > ?2 FROM link_previews WHERE url = ?1",
                params![u, now],
                |r| r.get::<_, bool>(0),
            )
            .optional()?
            .unwrap_or(false);
        if !fresh {
            fetch.push(Url::parse(u)?);
        }
    }
    Ok(Some(Plan { conv, fetch }))
}

// ---------------------------------------------------------------- ingest

#[derive(Deserialize)]
struct JobRec {
    #[serde(default)]
    msgid: String,
    #[serde(default)]
    ts: String,
    #[serde(default)]
    command: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    tags: Map<String, Value>,
}

/// Whether `text` names an `http(s)` link at all (cheap; the worker
/// decides which links count).
pub fn mentions_link(text: &str) -> bool {
    let l = text.to_ascii_lowercase();
    l.contains("http://") || l.contains("https://")
}

/// The msgid to (re)preview after ingest applied `line`, if any: a fresh
/// `PRIVMSG` (or the target of a fresh edit) that names a link. Records
/// older than `push::FRESH_MS` (a replay) never qualify.
pub fn job_for(applied: Applied, line: &[u8], now: i64) -> Option<String> {
    let edit = match applied {
        Applied::Message | Applied::Reply => false,
        Applied::Edited => true,
        _ => return None,
    };
    let rec: JobRec = serde_json::from_slice(line).ok()?;
    if !rec.command.eq_ignore_ascii_case("PRIVMSG") || !mentions_link(&rec.text) {
        return None;
    }
    // An encrypted message's links are not visible here, by design.
    if rec.tags.contains_key(crate::e2ee::E2E_TAG) {
        return None;
    }
    let at = parse_ts(&rec.ts)?;
    if (now - at).abs() > FRESH_MS {
        return None;
    }
    let id = if edit {
        rec.tags.get(EDIT_TAG)?.as_str()?.to_string()
    } else {
        rec.msgid
    };
    (!id.is_empty()).then_some(id)
}

// ---------------------------------------------------------------- links

fn blank(s: &str, out: &mut String) {
    out.extend(s.chars().map(|c| if c == '\n' { '\n' } else { ' ' }));
}

fn mask_inline(seg: &str, out: &mut String) {
    let parts: Vec<&str> = seg.split('`').collect();
    let ticks = parts.len() - 1;
    for (i, p) in parts.iter().enumerate() {
        if i > 0 {
            out.push(' ');
        }
        if i % 2 == 1 && i < ticks {
            blank(p, out);
        } else {
            out.push_str(p);
        }
    }
}

/// `text` with code (```fenced``` blocks and `inline` spans) blanked out.
/// An unmatched fence or backtick is literal.
pub fn mask_code(text: &str) -> String {
    let parts: Vec<&str> = text.split("```").collect();
    let fences = parts.len() - 1;
    let mut out = String::with_capacity(text.len());
    for (i, p) in parts.iter().enumerate() {
        if i > 0 {
            out.push_str("   ");
        }
        if i % 2 == 1 && i < fences {
            blank(p, &mut out);
        } else {
            mask_inline(p, &mut out);
        }
    }
    out
}

fn stops_url(c: u8) -> bool {
    c <= b' ' || c == 0x7f || matches!(c, b'<' | b'>' | b'"' | b'`')
}

/// Trailing punctuation that ends a sentence, and closing brackets that
/// have no opening one in the link.
fn trim_link(mut s: &str) -> &str {
    loop {
        let Some(last) = s.chars().last() else {
            return s;
        };
        let cut = match last {
            '.' | ',' | ';' | ':' | '!' | '?' | '\'' | '*' | '_' | '~' => true,
            ')' => s.matches('(').count() < s.matches(')').count(),
            ']' => s.matches('[').count() < s.matches(']').count(),
            '}' => s.matches('{').count() < s.matches('}').count(),
            _ => false,
        };
        if !cut {
            return s;
        }
        s = &s[..s.len() - last.len_utf8()];
    }
}

/// Raw `http://` / `https://` candidates in `text`, outside code.
pub fn find_links(text: &str) -> Vec<String> {
    let masked = mask_code(text);
    let lower = masked.to_ascii_lowercase();
    let (b, lb) = (masked.as_bytes(), lower.as_bytes());
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let boundary = i == 0 || !b[i - 1].is_ascii_alphanumeric();
        if boundary && (lb[i..].starts_with(b"http://") || lb[i..].starts_with(b"https://")) {
            let mut j = i;
            while j < b.len() && !stops_url(b[j]) {
                j += 1;
            }
            // Stops are ASCII, so `j` is a char boundary; so is `i` ('h').
            let link = trim_link(&masked[i..j]);
            if link.len() <= MAX_URL_LEN {
                out.push(link.to_string());
            }
            i = j;
        } else {
            i += 1;
        }
    }
    out
}

/// Why a URL may not be fetched, or `Ok`.
pub fn check_url(url: &Url, s: &Settings) -> Result<(), &'static str> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("only http and https links are previewed");
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("links with credentials are not previewed");
    }
    if url.as_str().len() > MAX_URL_LEN {
        return Err("link too long");
    }
    let host = url.host_str().filter(|h| !h.is_empty()).ok_or("no host")?;
    if s.allow_private {
        return Ok(());
    }
    if !matches!(url.port_or_known_default(), Some(80) | Some(443)) {
        return Err("only ports 80 and 443 are previewed");
    }
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<IpAddr>() {
        if !is_public_ip(ip) {
            return Err("not a public address");
        }
    }
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    if h == "localhost" || h.ends_with(".localhost") {
        return Err("not a public address");
    }
    Ok(())
}

/// Links into this app: uploaded files, preview images, message permalinks
/// (`#/c/...`), and anything on `own_origin`.
pub fn is_own_link(url: &Url, s: &Settings) -> bool {
    let path = url.path();
    if path.contains("/v1/files/") || path.contains("/v1/previews/") {
        return true;
    }
    if url.fragment().is_some_and(|f| f.starts_with("/c/")) {
        return true;
    }
    s.own_origin.as_deref().is_some_and(|o| {
        url.origin()
            .ascii_serialization()
            .eq_ignore_ascii_case(o.trim().trim_end_matches('/'))
    })
}

/// Up to [`MAX_URLS_PER_MESSAGE`] distinct links of `text` to preview,
/// normalized (no fragment), outside code, fetchable, and not the app's own.
pub fn extract_urls(text: &str, s: &Settings) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for raw in find_links(text) {
        let Ok(mut url) = Url::parse(&raw) else {
            continue;
        };
        if check_url(&url, s).is_err() || is_own_link(&url, s) {
            continue;
        }
        url.set_fragment(None);
        let key = url.to_string();
        if !out.contains(&key) {
            out.push(key);
        }
        if out.len() == MAX_URLS_PER_MESSAGE {
            break;
        }
    }
    out
}

// ---------------------------------------------------------------- addresses

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    !(o[0] == 0 // "this network", unspecified
        || o[0] == 10
        || o[0] == 127
        || (o[0] == 100 && (o[1] & 0xc0) == 64) // CGNAT 100.64.0.0/10
        || (o[0] == 169 && o[1] == 254) // link-local
        || (o[0] == 172 && (o[1] & 0xf0) == 16)
        || (o[0] == 192 && o[1] == 0 && o[2] == 0) // IETF assignments
        || (o[0] == 192 && o[1] == 0 && o[2] == 2) // TEST-NET-1
        || (o[0] == 192 && o[1] == 88 && o[2] == 99) // 6to4 relays
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 198 && (o[1] & 0xfe) == 18) // benchmarking
        || (o[0] == 198 && o[1] == 51 && o[2] == 100) // TEST-NET-2
        || (o[0] == 203 && o[1] == 0 && o[2] == 113) // TEST-NET-3
        || o[0] >= 224) // multicast, reserved, broadcast
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    let zero = |r: std::ops::Range<usize>| s[r].iter().all(|x| *x == 0);
    // Forms that embed an IPv4 address are refused outright: IPv4-mapped
    // and -compatible (::/96, ::ffff:0:0/96), SIIT (::ffff:0:0:0/96),
    // NAT64 (64:ff9b::/96, 64:ff9b:1::/48), 6to4 (2002::/16), Teredo.
    if zero(0..5) && (s[5] == 0 || s[5] == 0xffff) {
        return false; // also :: and ::1
    }
    if zero(0..4) && s[4] == 0xffff && s[5] == 0 {
        return false;
    }
    if s[0] == 0x64 && s[1] == 0xff9b {
        return false;
    }
    if s[0] == 0x2002 {
        return false;
    }
    // 2001::/23: IETF assignments (Teredo, benchmarking, ORCHID, ...).
    if s[0] == 0x2001 && s[1] < 0x0200 {
        return false;
    }
    // Documentation: 2001:db8::/32 and 3fff::/20.
    if (s[0] == 0x2001 && s[1] == 0x0db8) || (s[0] == 0x3fff && s[1] < 0x1000) {
        return false;
    }
    // Only global unicast (2000::/3) is public: this excludes unique local
    // (fc00::/7), link-local (fe80::/10), site-local, multicast (ff00::/8),
    // and discard (100::/64).
    (s[0] & 0xe000) == 0x2000
}

/// Whether a link may connect to `ip`: not loopback, private, link-local,
/// CGNAT, multicast, unspecified, documentation, reserved, or an IPv6 form
/// embedding an IPv4 address.
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

/// The addresses a name resolved to, if every one may be used.
pub fn checked_addrs(addrs: Vec<SocketAddr>, allow_private: bool) -> Result<Vec<SocketAddr>> {
    if addrs.is_empty() {
        bail!("no addresses");
    }
    if !allow_private && addrs.iter().any(|a| !is_public_ip(a.ip())) {
        bail!("resolves to a non-public address");
    }
    Ok(addrs)
}

type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// The HTTP client's resolver: every address is checked here, and the
/// connection uses exactly these addresses (no second lookup).
struct GuardResolver {
    allow_private: bool,
}

/// Resolve `host` and check every address ([`checked_addrs`]).
async fn resolve_checked(host: &str, allow_private: bool) -> Result<Vec<SocketAddr>> {
    let found: Vec<SocketAddr> = tokio::net::lookup_host((host, 0)).await?.collect();
    checked_addrs(found, allow_private)
}

impl reqwest::dns::Resolve for GuardResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        let allow = self.allow_private;
        Box::pin(async move {
            let ok = resolve_checked(&host, allow)
                .await
                .map_err(|e| -> BoxError { e.to_string().into() })?;
            let addrs: reqwest::dns::Addrs = Box::new(ok.into_iter());
            Ok::<reqwest::dns::Addrs, BoxError>(addrs)
        })
    }
}

// ---------------------------------------------------------------- fetching

/// The preview image type of `bytes` by magic bytes.
pub fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// One response body after redirects.
#[derive(Debug)]
struct Fetched {
    url: Url,
    content_type: String,
    body: Vec<u8>,
}

/// The guarded HTTP client.
pub struct Fetcher {
    client: reqwest::Client,
    settings: Settings,
}

impl Fetcher {
    pub fn new(settings: Settings) -> Result<Self> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(FETCH_TIMEOUT)
            .connect_timeout(FETCH_TIMEOUT)
            .pool_max_idle_per_host(0)
            .user_agent(concat!(
                "toight-sidecar/",
                env!("CARGO_PKG_VERSION"),
                " (link preview)"
            ))
            .dns_resolver(Arc::new(GuardResolver {
                allow_private: settings.allow_private,
            }))
            .build()
            .context("link preview HTTP client")?;
        Ok(Self { client, settings })
    }

    pub fn settings(&self) -> &Settings {
        &self.settings
    }

    /// GET `start`, following and rechecking up to [`MAX_REDIRECTS`]
    /// redirects. Bodies over `cap` fail, or are cut at `cap` with `truncate`.
    async fn get(
        &self,
        start: Url,
        accept: &'static str,
        cap: usize,
        truncate: bool,
    ) -> Result<Fetched> {
        use reqwest::header::{ACCEPT, ACCEPT_ENCODING, CONTENT_TYPE as CT, LOCATION};
        let mut url = start;
        for _ in 0..=MAX_REDIRECTS {
            check_url(&url, &self.settings).map_err(|e| anyhow!("refused: {e}"))?;
            let mut resp = self
                .client
                .get(url.clone())
                .header(ACCEPT, accept)
                .header(ACCEPT_ENCODING, "identity")
                .send()
                .await?;
            let status = resp.status();
            if status.is_redirection() {
                let loc = resp
                    .headers()
                    .get(LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| anyhow!("redirect without a location"))?;
                let mut next = url.join(loc)?;
                next.set_fragment(None);
                url = next;
                continue;
            }
            if !status.is_success() {
                bail!("status {status}");
            }
            let content_type = resp
                .headers()
                .get(CT)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !truncate && resp.content_length().is_some_and(|n| n > cap as u64) {
                bail!("too large");
            }
            let mut body = Vec::new();
            while let Some(chunk) = resp.chunk().await? {
                let room = cap - body.len();
                if chunk.len() > room {
                    if truncate {
                        body.extend_from_slice(&chunk[..room]);
                        break;
                    }
                    bail!("too large");
                }
                body.extend_from_slice(&chunk);
            }
            return Ok(Fetched {
                url,
                content_type,
                body,
            });
        }
        bail!("too many redirects")
    }

    /// The preview of `url`, or `None` when it cannot be made (refused,
    /// unreachable, not HTML, nothing to show).
    pub async fn fetch(&self, url: &Url) -> Option<Fetch> {
        let page = match tokio::time::timeout(
            FETCH_TIMEOUT,
            self.get(url.clone(), HTML_ACCEPT, MAX_HTML_BYTES, true),
        )
        .await
        {
            Ok(Ok(p)) => p,
            Ok(Err(e)) => {
                tracing::debug!(error = %e, "link preview fetch failed");
                return None;
            }
            Err(_) => {
                tracing::debug!("link preview fetch timed out");
                return None;
            }
        };
        if !is_html(&page.content_type, &page.body) {
            return None;
        }
        let meta = parse_html(&String::from_utf8_lossy(&page.body));
        let title = clean(&meta.title, MAX_TITLE_CHARS);
        let description = clean(&meta.description, MAX_DESCRIPTION_CHARS);
        let site_name = clean(&meta.site_name, MAX_SITE_CHARS);
        if title.is_empty() && description.is_empty() {
            return None;
        }
        let image_url = meta
            .image
            .as_deref()
            .and_then(|raw| page.url.join(raw.trim()).ok())
            .filter(|u| matches!(u.scheme(), "http" | "https"));
        let image = match image_url {
            Some(u) => self.fetch_image(u).await,
            None => None,
        };
        Some(Fetch {
            title,
            description,
            site_name,
            image,
        })
    }

    async fn fetch_image(&self, url: Url) -> Option<(&'static str, Vec<u8>)> {
        let got = tokio::time::timeout(
            FETCH_TIMEOUT,
            self.get(url, IMAGE_ACCEPT, MAX_IMAGE_BYTES, false),
        )
        .await
        .ok()?
        .ok()?;
        let mime = image_mime(&got.body)?;
        Some((mime, got.body))
    }
}

fn is_html(content_type: &str, body: &[u8]) -> bool {
    if content_type.starts_with("text/html") || content_type.starts_with("application/xhtml+xml") {
        return true;
    }
    if !content_type.is_empty() {
        return false;
    }
    let head: Vec<u8> = body
        .iter()
        .copied()
        .skip_while(u8::is_ascii_whitespace)
        .take(15)
        .map(|b| b.to_ascii_lowercase())
        .collect();
    head.starts_with(b"<!doctype html") || head.starts_with(b"<html")
}

// ---------------------------------------------------------------- HTML

/// What a page says about itself (raw; see [`clean`]).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PageMeta {
    pub title: String,
    pub description: String,
    pub site_name: String,
    /// As written in the page (resolve against the page URL).
    pub image: Option<String>,
}

/// Attributes of a tag starting at byte `i` (just after its name), and the
/// byte after its `>`. `lower` is `html` ASCII-lowercased (same offsets).
fn parse_attrs(html: &str, lower: &str, mut i: usize) -> (Vec<(String, String)>, usize) {
    let b = lower.as_bytes();
    let mut out = Vec::new();
    loop {
        while i < b.len() && (b[i].is_ascii_whitespace() || b[i] == b'/') {
            i += 1;
        }
        if i >= b.len() {
            return (out, i);
        }
        if b[i] == b'>' {
            return (out, i + 1);
        }
        let ns = i;
        while i < b.len() && !b[i].is_ascii_whitespace() && !matches!(b[i], b'=' | b'>' | b'/') {
            i += 1;
        }
        if i == ns {
            i += 1; // a stray '='
            continue;
        }
        let name = lower[ns..i].to_string();
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut value = String::new();
        if i < b.len() && b[i] == b'=' {
            i += 1;
            while i < b.len() && b[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < b.len() && (b[i] == b'"' || b[i] == b'\'') {
                let q = b[i];
                let vs = i + 1;
                let ve = b[vs..]
                    .iter()
                    .position(|&c| c == q)
                    .map_or(b.len(), |p| vs + p);
                value = html[vs..ve].to_string();
                i = (ve + 1).min(b.len());
            } else {
                let vs = i;
                while i < b.len() && !b[i].is_ascii_whitespace() && b[i] != b'>' {
                    i += 1;
                }
                value = html[vs..i].to_string();
            }
        }
        if out.len() < 32 {
            out.push((name, value));
        }
    }
}

/// OpenGraph, Twitter card, `<title>`, and `<meta name=description>` of a
/// page's head. Comments, scripts, and styles are skipped; reading stops at
/// `</head>` or `<body>`.
pub fn parse_html(html: &str) -> PageMeta {
    let lower = html.to_ascii_lowercase();
    let lb = lower.as_bytes();
    let mut metas: Vec<(String, String)> = Vec::new();
    let mut title: Option<String> = None;
    let mut i = 0;
    while let Some(off) = lower[i..].find('<') {
        let at = i + off;
        let rest = &lb[at..];
        if rest.starts_with(b"<!--") {
            match lower[at + 4..].find("-->") {
                Some(e) => {
                    i = at + 4 + e + 3;
                    continue;
                }
                None => break,
            }
        }
        let name_end = |n: usize| {
            rest.get(n).map_or(true, |c| {
                c.is_ascii_whitespace() || *c == b'>' || *c == b'/'
            })
        };
        if (rest.starts_with(b"<script") && name_end(7))
            || (rest.starts_with(b"<style") && name_end(6))
        {
            let close = if rest.starts_with(b"<script") {
                "</script"
            } else {
                "</style"
            };
            match lower[at + 1..].find(close) {
                Some(e) => {
                    i = at + 1 + e + close.len();
                    continue;
                }
                None => break,
            }
        }
        if rest.starts_with(b"<title") && name_end(6) {
            let Some(gt) = lower[at..].find('>') else {
                break;
            };
            let start = at + gt + 1;
            let end = lower[start..]
                .find("</title")
                .map_or(lower.len(), |e| start + e);
            if title.is_none() {
                title = Some(html[start..end].to_string());
            }
            i = end;
            continue;
        }
        if rest.starts_with(b"<meta") && name_end(5) {
            let (attrs, next) = parse_attrs(html, &lower, at + 5);
            let attr = |k: &str| attrs.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
            if let (Some(key), Some(content)) =
                (attr("property").or_else(|| attr("name")), attr("content"))
            {
                if metas.len() < 64 {
                    metas.push((key.trim().to_ascii_lowercase(), content.to_string()));
                }
            }
            i = next;
            continue;
        }
        if rest.starts_with(b"</head") || (rest.starts_with(b"<body") && name_end(5)) {
            break;
        }
        i = at + 1;
    }
    let pick = |keys: &[&str]| -> Option<String> {
        keys.iter().find_map(|k| {
            metas
                .iter()
                .find(|(n, v)| n == k && !v.trim().is_empty())
                .map(|(_, v)| v.clone())
        })
    };
    PageMeta {
        title: pick(&["og:title", "twitter:title"])
            .or(title)
            .unwrap_or_default(),
        description: pick(&["og:description", "twitter:description", "description"])
            .unwrap_or_default(),
        site_name: pick(&["og:site_name"]).unwrap_or_default(),
        image: pick(&[
            "og:image:secure_url",
            "og:image:url",
            "og:image",
            "twitter:image",
            "twitter:image:src",
        ]),
    }
}

/// Decode the common named entities and numeric references.
pub fn decode_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(p) = rest.find('&') {
        out.push_str(&rest[..p]);
        let after = &rest[p + 1..];
        let decoded = after.find(';').filter(|&n| n > 0 && n <= 10).and_then(|n| {
            let ent = &after[..n];
            let ch = match ent {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "nbsp" => Some(' '),
                _ => ent.strip_prefix('#').and_then(|num| {
                    let code = match num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
                        Some(hex) => u32::from_str_radix(hex, 16).ok(),
                        None => num.parse::<u32>().ok(),
                    };
                    code.and_then(char::from_u32)
                }),
            };
            ch.map(|c| (c, n))
        });
        match decoded {
            Some((c, n)) => {
                out.push(c);
                rest = &after[n + 1..];
            }
            None => {
                out.push('&');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

fn is_bidi_control(c: char) -> bool {
    matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Entities decoded, control and bidi characters dropped, whitespace
/// collapsed, at most `max` characters (an ellipsis marks a cut).
pub fn clean(raw: &str, max: usize) -> String {
    let decoded = decode_entities(raw);
    let mut out = String::new();
    let mut space = false;
    for c in decoded.chars() {
        if c.is_whitespace() || c.is_control() || is_bidi_control(c) {
            space = !out.is_empty();
            continue;
        }
        if space {
            out.push(' ');
            space = false;
        }
        out.push(c);
    }
    if out.chars().count() <= max {
        return out;
    }
    let mut cut: String = out.chars().take(max.saturating_sub(1)).collect();
    cut.truncate(cut.trim_end().len());
    cut.push('…');
    cut
}

// ---------------------------------------------------------------- worker

/// The worker's own connection.
pub type Db = Arc<Mutex<Connection>>;

async fn db<T, F>(conn: &Db, f: F) -> Result<T>
where
    F: FnOnce(&Connection) -> Result<T> + Send + 'static,
    T: Send + 'static,
{
    let c = Arc::clone(conn);
    tokio::task::spawn_blocking(move || {
        let g = c.lock().unwrap_or_else(|e| e.into_inner());
        f(&g)
    })
    .await
    .context("link preview database task")?
}

/// Run one job: link, fetch what is missing, publish.
pub async fn process(
    conn: &Db,
    fetcher: &Fetcher,
    hub: &changes::Hub,
    msgid: String,
) -> Result<()> {
    let s = fetcher.settings().clone();
    let now = now_ms();
    let id = msgid.clone();
    let Some(plan) = db(conn, move |c| plan_job(c, &msgid, &s, now)).await? else {
        return Ok(());
    };
    for url in plan.fetch {
        let got = fetcher.fetch(&url).await;
        let key = url.to_string();
        db(conn, move |c| store_result(c, &key, got.as_ref(), now_ms())).await?;
    }
    // A channel renamed during the fetch moved the message: publish for
    // where it is now, so its members hear about it.
    let now_conv = db(conn, move |c| {
        Ok(store::message_conv(c, &id)?.and_then(|k| Conv::from_key(&k)))
    })
    .await?;
    hub.publish(
        changes::topic::PREVIEWS,
        Scope::Conv(now_conv.unwrap_or(plan.conv)),
    );
    Ok(())
}

pub struct Worker {
    stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
}

impl Worker {
    pub async fn stop(mut self) {
        let _ = self.stop.send(());
        if tokio::time::timeout(Duration::from_secs(5), &mut self.task)
            .await
            .is_err()
        {
            self.task.abort();
        }
    }
}

/// Start the preview worker with its own connection. `wake` is notified by
/// ingest when it queues a job.
pub fn spawn_worker(
    conn: Connection,
    settings: Settings,
    hub: Arc<changes::Hub>,
    wake: Arc<Notify>,
) -> Result<Worker> {
    let fetcher = Arc::new(Fetcher::new(settings)?);
    let conn: Db = Arc::new(Mutex::new(conn));
    let (tx, mut rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let mut running: JoinSet<()> = JoinSet::new();
        loop {
            while running.len() < MAX_CONCURRENT {
                let job = match db(&conn, |c| claim(c, now_ms())).await {
                    Ok(Some(msgid)) => msgid,
                    Ok(None) => break,
                    Err(e) => {
                        tracing::warn!(error = %e, "link preview queue failed");
                        break;
                    }
                };
                let (c, f, h) = (Arc::clone(&conn), Arc::clone(&fetcher), Arc::clone(&hub));
                running.spawn(async move {
                    if let Err(e) = process(&c, &f, &h, job).await {
                        tracing::warn!(error = %e, "link preview job failed");
                    }
                });
            }
            tokio::select! {
                _ = &mut rx => break,
                () = wake.notified() => {}
                Some(_) = running.join_next(), if !running.is_empty() => {}
                () = tokio::time::sleep(TICK) => {}
            }
        }
        running.abort_all();
        while running.join_next().await.is_some() {}
    });
    Ok(Worker { stop: tx, task })
}

// ---------------------------------------------------------------- routes

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/messages/{msgid}/previews", delete(remove_route))
        .route("/v1/previews/images/{id}", get(image_route))
        .route(
            "/v1/preferences/link-previews",
            get(get_pref)
                .put(put_pref)
                .layer(DefaultBodyLimit::max(1024)),
        )
}

/// `DELETE /v1/messages/{msgid}/previews`: the author removes the previews.
async fn remove_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(msgid): UrlPath<String>,
) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    check_msgid(&msgid)?;
    with_db(&st, move |c| {
        let Some((_, m)) = store::visible_message(c, &me, &msgid)? else {
            return Ok(Err(ApiError::not_found()));
        };
        if !m
            .account
            .as_deref()
            .is_some_and(|a| a.eq_ignore_ascii_case(&me))
        {
            return Ok(Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "only the author can remove link previews",
            )));
        }
        remove_message(c, &msgid)?;
        Ok(Ok(()))
    })
    .await??;
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /v1/previews/images/{id}`: a preview image, for accounts that can
/// see a message using it.
async fn image_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Response> {
    let me = caller(&st, &headers)?;
    if !valid_id(&id) {
        return Err(ApiError::not_found());
    }
    let (_, bytes) = with_db(&st, move |c| image_for(c, &me, &id))
        .await?
        .ok_or_else(ApiError::not_found)?;
    // Re-detect from the stored bytes; only the four image types are served.
    let mime = image_mime(&bytes).ok_or_else(ApiError::not_found)?;
    let mut resp = (StatusCode::OK, bytes).into_response();
    let h = resp.headers_mut();
    h.insert(CONTENT_TYPE, HeaderValue::from_static(mime));
    h.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static("sandbox"));
    h.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    h.insert(CONTENT_DISPOSITION, HeaderValue::from_static("inline"));
    Ok(resp)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PrefBody {
    enabled: bool,
}

fn pref_body(st: &Shared, enabled: bool) -> Json<Value> {
    Json(json!({ "enabled": enabled, "available": st.link_previews }))
}

/// `GET /v1/preferences/link-previews`.
async fn get_pref(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let enabled = with_db(&st, move |c| user_enabled(c, &me)).await?;
    Ok(pref_body(&st, enabled))
}

/// `PUT /v1/preferences/link-previews` with `{"enabled": bool}`.
async fn put_pref(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let b: PrefBody = json_body(&body)?;
    let enabled = b.enabled;
    with_db(&st, move |c| set_user_enabled(c, &me, enabled)).await?;
    Ok(pref_body(&st, enabled))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};
    use axum::body::Body;
    use axum::http::header::{AUTHORIZATION, LOCATION};
    use axum::http::Request;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR preview";
    const NOW: i64 = 1_798_470_249_870; // 2026-12-28T15:04:09.870Z

    fn open() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let conn = store::open(&dir.path().join("db").join("h.sqlite3")).unwrap();
        (dir, conn)
    }

    fn lab(fx: &Fx) {
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
    }

    fn private() -> Settings {
        Settings {
            allow_private: true,
            own_origin: None,
        }
    }

    // ------------------------------------------------------------ links

    #[test]
    fn links_outside_code_trimmed_and_bounded() {
        let s = Settings::default();
        assert_eq!(
            extract_urls("see https://Example.com/a.", &s),
            ["https://example.com/a"]
        );
        assert_eq!(
            extract_urls("(https://en.wikipedia.org/wiki/Rust_(language)) ok", &s),
            ["https://en.wikipedia.org/wiki/Rust_(language)"]
        );
        assert_eq!(
            extract_urls("[x](https://a.example/p)", &s),
            ["https://a.example/p"]
        );
        assert!(
            extract_urls("`https://a.example/` and ```\nhttps://b.example/\n```", &s).is_empty()
        );
        assert_eq!(
            extract_urls("``` unmatched https://c.example/x", &s),
            ["https://c.example/x"],
            "an unmatched fence is literal"
        );
        assert_eq!(
            extract_urls("`odd https://d.example/", &s),
            ["https://d.example/"]
        );
        let many = "https://a.example/ https://b.example/ https://a.example/#x \
                    HTTPS://c.example/ https://d.example/";
        assert_eq!(
            extract_urls(many, &s),
            [
                "https://a.example/",
                "https://b.example/",
                "https://c.example/"
            ],
            "deduplicated without fragments, at most three"
        );
        assert!(
            extract_urls("xhttps://a.example/ no", &s).is_empty(),
            "word boundary"
        );
        assert!(extract_urls("<https://a.example/>", &s).len() == 1);
        assert!(find_links(&format!("https://a.example/{}", "x".repeat(MAX_URL_LEN))).is_empty());
        assert_eq!(trim_link("https://a.example/x!?"), "https://a.example/x");
        assert_eq!(trim_link("https://a.example/{x}"), "https://a.example/{x}");
        assert_eq!(trim_link("https://a.example/x}]"), "https://a.example/x");
        assert_eq!(trim_link(""), "");
        assert_eq!(mask_code("a `b` c"), "a     c");
    }

    #[test]
    fn refused_links() {
        let s = Settings::default();
        for bad in [
            "ftp://a.example/",
            "https://user:pw@a.example/",
            "https://user@a.example/",
            "https://a.example:8443/",
            "http://a.example:8080/",
            "http://127.0.0.1/",
            "http://10.0.0.5/",
            "http://[::1]/",
            "http://[::ffff:8.8.8.8]/",
            "http://localhost/",
            "http://app.localhost./",
            "http://2130706433/",
            "http://0x7f.1/",
        ] {
            let url = Url::parse(bad).unwrap();
            assert!(check_url(&url, &s).is_err(), "{bad}");
        }
        for good in [
            "https://a.example/",
            "http://a.example:443/",
            "http://8.8.8.8/",
            "https://[2606:4700::1111]/",
        ] {
            assert!(check_url(&Url::parse(good).unwrap(), &s).is_ok(), "{good}");
        }
        // Tests only: private addresses and other ports.
        assert!(check_url(&Url::parse("http://127.0.0.1:8080/").unwrap(), &private()).is_ok());
        assert!(check_url(&Url::parse("ftp://127.0.0.1/").unwrap(), &private()).is_err());
        assert!(check_url(&Url::parse("http://u@127.0.0.1/").unwrap(), &private()).is_err());
        let long = Url::parse(&format!("https://a.example/{}", "x".repeat(MAX_URL_LEN))).unwrap();
        assert!(check_url(&long, &s).is_err());
        assert!(check_url(&Url::parse("data:text/html,hi").unwrap(), &private()).is_err());
    }

    #[test]
    fn own_links_are_skipped() {
        let s = Settings {
            allow_private: false,
            own_origin: Some("https://chat.example/".into()),
        };
        for own in [
            "https://chat.example/",
            "https://CHAT.example/anything",
            "https://other.example/api/v1/files/0123456789abcdef0123456789abcdef",
            "https://other.example/#/c/%23lab/m/abc",
            "https://other.example/api/v1/previews/images/00",
        ] {
            assert!(extract_urls(own, &s).is_empty(), "{own}");
        }
        assert_eq!(extract_urls("https://chat.example.org/", &s).len(), 1);
        assert_eq!(
            extract_urls("https://other.example/#section", &s),
            ["https://other.example/"]
        );
    }

    #[test]
    fn addresses() {
        let bad = [
            "0.0.0.0",
            "10.1.2.3",
            "127.0.0.1",
            "100.64.0.1",
            "100.127.255.255",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.0.0.8",
            "192.0.2.1",
            "192.88.99.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.51.100.7",
            "203.0.113.9",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:8.8.8.8",
            "::8.8.8.8",
            "::ffff:0:8.8.8.8",
            "64:ff9b::8.8.8.8",
            "64:ff9b:1::1",
            "2002:0808:0808::1",
            "2001::1",
            "2001:db8::1",
            "3fff::1",
            "fc00::1",
            "fd12::1",
            "fe80::1",
            "fec0::1",
            "ff02::1",
            "100::1",
        ];
        for ip in bad {
            assert!(!is_public_ip(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "8.8.8.8",
            "1.1.1.1",
            "100.128.0.1",
            "172.32.0.1",
            "2606:4700::1111",
            "2a00:1450::1",
        ] {
            assert!(is_public_ip(ip.parse().unwrap()), "{ip}");
        }
        let lo: SocketAddr = "127.0.0.1:0".parse().unwrap();
        let pub_: SocketAddr = "8.8.8.8:0".parse().unwrap();
        assert!(checked_addrs(vec![], true).is_err());
        assert!(
            checked_addrs(vec![pub_, lo], false).is_err(),
            "one bad address refuses the name"
        );
        assert_eq!(checked_addrs(vec![pub_], false).unwrap(), vec![pub_]);
        assert_eq!(checked_addrs(vec![lo], true).unwrap(), vec![lo]);
    }

    // ------------------------------------------------------------ HTML

    #[test]
    fn html_metadata() {
        let html = r#"<!doctype html><html><head>
            <!-- <meta property="og:title" content="commented"> -->
            <script>var t = "<title>no</title>";</script>
            <style>meta { }</style>
            <title> Plain &amp; simple </title>
            <meta property="og:title" content="OG &quot;title&quot;">
            <meta name=twitter:title content=Twitter>
            <meta name="description" content='Desc &#x41;&#66; &bogus; &'>
            <META PROPERTY="og:site_name" CONTENT="Example">
            <meta property="og:image" content="/img.png" />
            <meta property="og:image" content="">
            <meta =broken>
            </head><body><meta property="og:description" content="body"></body>"#;
        let m = parse_html(html);
        assert_eq!(clean(&m.title, 50), "OG \"title\"");
        assert_eq!(decode_entities(&m.description), "Desc AB &bogus; &");
        assert_eq!(m.site_name, "Example");
        assert_eq!(m.image.as_deref(), Some("/img.png"));
        let m = parse_html("<html><head><title>Only title</title><body>");
        assert_eq!(m.title, "Only title");
        assert_eq!(m.description, "");
        assert!(m.image.is_none());
        let m = parse_html(
            "<meta name='twitter:image' content='x.png'><meta name=twitter:description content=TD>",
        );
        assert_eq!(m.image.as_deref(), Some("x.png"));
        assert_eq!(m.description, "TD");
        // Unterminated pieces end the scan quietly.
        for odd in [
            "<!-- open",
            "<script>no end",
            "<title",
            "<meta content=\"x",
            "<title>t",
            "<<<>",
        ] {
            let _ = parse_html(odd);
        }
        assert_eq!(parse_html("<title>t").title, "t");
    }

    #[test]
    fn cleaning() {
        assert_eq!(clean("  a\n\tb\u{202e}c\u{0007}  ", 50), "a b c");
        assert_eq!(
            clean("&#0;x&#xD800;y", 20),
            "x&#xD800;y",
            "NUL dropped; a surrogate stays literal"
        );
        assert_eq!(clean("abcdef", 4), "abc…");
        assert_eq!(clean("ab  cdef", 4), "ab…");
        assert_eq!(
            decode_entities("&lt;&gt;&apos;&nbsp;&#9731;&verylongentityname;"),
            "<>' ☃&verylongentityname;"
        );
        assert!(is_html("text/html; charset=utf-8", b""));
        assert!(is_html("application/xhtml+xml", b""));
        assert!(is_html("", b"  <!DOCTYPE html><html>"));
        assert!(is_html("", b"<HTML>"));
        assert!(!is_html("", b"%PDF"));
        assert!(!is_html("application/pdf", b"<html>"));
        assert_eq!(image_mime(PNG), Some("image/png"));
        assert_eq!(image_mime(b"\xff\xd8\xff\xe0"), Some("image/jpeg"));
        assert_eq!(image_mime(b"GIF87a.."), Some("image/gif"));
        assert_eq!(image_mime(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(image_mime(b"<svg"), None);
        assert_eq!(image_mime(b"RIFF"), None);
    }

    // ------------------------------------------------------------ ingest and queue

    #[test]
    fn jobs_only_for_fresh_links() {
        let line = |cmd: &str, ts: &str, text: &str, tags: Value| {
            json!({"v": 1, "msgid": "m1", "ts": ts, "command": cmd, "text": text, "tags": tags})
                .to_string()
                .into_bytes()
        };
        let fresh = crate::clock::format_ts(NOW - 1000);
        let old = crate::clock::format_ts(NOW - FRESH_MS - 1);
        let l = line("PRIVMSG", &fresh, "see https://a.example/", json!({}));
        assert_eq!(job_for(Applied::Message, &l, NOW).as_deref(), Some("m1"));
        assert_eq!(job_for(Applied::Reply, &l, NOW).as_deref(), Some("m1"));
        assert_eq!(job_for(Applied::Duplicate, &l, NOW), None);
        let l = line("PRIVMSG", &old, "see https://a.example/", json!({}));
        assert_eq!(job_for(Applied::Message, &l, NOW), None, "replayed history");
        let l = line("NOTICE", &fresh, "see https://a.example/", json!({}));
        assert_eq!(job_for(Applied::Message, &l, NOW), None);
        let l = line("PRIVMSG", &fresh, "no link", json!({}));
        assert_eq!(job_for(Applied::Message, &l, NOW), None);
        let l = line(
            "PRIVMSG",
            &fresh,
            "now HTTP://a.example/",
            json!({"+dsc/edit": "m0"}),
        );
        assert_eq!(job_for(Applied::Edited, &l, NOW).as_deref(), Some("m0"));
        let l = line("PRIVMSG", "nope", "https://a.example/", json!({}));
        assert_eq!(job_for(Applied::Message, &l, NOW), None);
        assert_eq!(job_for(Applied::Message, b"not json", NOW), None);
    }

    #[test]
    fn queue_is_bounded_and_drops_stale_jobs() {
        let (_d, conn) = open();
        assert!(enqueue(&conn, "a", NOW).unwrap());
        assert!(!enqueue(&conn, "a", NOW).unwrap(), "already queued");
        for i in 1..MAX_QUEUE {
            enqueue(&conn, &format!("m{i}"), NOW).unwrap();
        }
        assert!(!enqueue(&conn, "over", NOW).unwrap(), "queue full");
        assert_eq!(claim(&conn, NOW).unwrap().as_deref(), Some("a"));
        assert!(
            claim(&conn, NOW + FRESH_MS + 1).unwrap().is_none(),
            "stale jobs dropped"
        );
        enqueue(&conn, "b", NOW).unwrap();
        clear_jobs(&conn).unwrap();
        assert!(claim(&conn, NOW).unwrap().is_none());
        migrate(&conn).unwrap();
    }

    #[test]
    fn cache_is_bounded() {
        let (_d, conn) = open();
        let page = |n: usize| Fetch {
            title: format!("t{n}"),
            description: String::new(),
            site_name: String::new(),
            image: Some(("image/png", vec![0u8; 100])),
        };
        for n in 0..4 {
            store_result_bounded(
                &conn,
                &format!("https://a.example/{n}"),
                Some(&page(n)),
                NOW + n as i64,
                3,
                250,
            )
            .unwrap();
        }
        let urls: Vec<String> = conn
            .prepare("SELECT url FROM link_previews ORDER BY url")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            urls,
            [
                "https://a.example/1",
                "https://a.example/2",
                "https://a.example/3"
            ]
        );
        let (images, bytes): (i64, i64) = conn
            .query_row("SELECT COUNT(*), SUM(size) FROM preview_images", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!((images, bytes), (2, 200), "oldest image dropped");
        let first: Option<String> = conn
            .query_row(
                "SELECT image_id FROM link_previews WHERE url = 'https://a.example/1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(first.is_none());
        // Refetching replaces the old image; a failure keeps no image.
        store_result(&conn, "https://a.example/3", None, NOW + 10).unwrap();
        let (ok, image, expires): (bool, Option<String>, i64) = conn
            .query_row(
                "SELECT ok, image_id, expires_ms FROM link_previews WHERE url = 'https://a.example/3'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert!(!ok && image.is_none());
        assert_eq!(expires, NOW + 10 + FAIL_TTL_MS);
        let images: i64 = conn
            .query_row("SELECT COUNT(*) FROM preview_images", [], |r| r.get(0))
            .unwrap();
        assert_eq!(images, 1);
    }

    #[test]
    fn plans_link_messages_and_skip_fresh_cache() {
        let fx = Fx::new();
        lab(&fx);
        fx.feed(rec(
            "m1",
            "PRIVMSG",
            "alice",
            "#lab",
            "a https://a.example/ b https://b.example/",
            json!({}),
        ));
        fx.feed(rec(
            "n1",
            "NOTICE",
            "alice",
            "#lab",
            "https://a.example/",
            json!({}),
        ));
        let conn = fx.state.db.lock().unwrap();
        let s = Settings::default();
        assert!(plan_job(&conn, "missing", &s, NOW).unwrap().is_none());
        assert!(
            plan_job(&conn, "n1", &s, NOW).unwrap().is_none(),
            "notices are not previewed"
        );
        let fetched = Fetch {
            title: "A".into(),
            description: String::new(),
            site_name: String::new(),
            image: None,
        };
        store_result(&conn, "https://a.example/", Some(&fetched), NOW).unwrap();
        let plan = plan_job(&conn, "m1", &s, NOW).unwrap().unwrap();
        assert_eq!(plan.conv, Conv::channel("#lab"));
        assert_eq!(
            plan.fetch,
            vec![Url::parse("https://b.example/").unwrap()],
            "a is fresh"
        );
        let plan = plan_job(&conn, "m1", &s, NOW + OK_TTL_MS).unwrap().unwrap();
        assert_eq!(plan.fetch.len(), 2, "expired entries are fetched again");
        let shown = for_message(&conn, "m1", false).unwrap();
        assert_eq!(shown.len(), 1, "only successful fetches show");
        assert_eq!(shown[0].title, "A");
        assert!(for_message(&conn, "m1", true).unwrap().is_empty());
        // Removed: the links go and stay gone.
        remove_message(&conn, "m1").unwrap();
        assert!(is_removed(&conn, "m1").unwrap());
        assert!(for_message(&conn, "m1", false).unwrap().is_empty());
        assert!(plan_job(&conn, "m1", &s, NOW).unwrap().is_none());
    }

    // ------------------------------------------------------------ fetching

    /// A local site: OpenGraph page, PNG, redirects, oversized image, text.
    async fn site() -> (String, tokio::task::JoinHandle<()>) {
        use axum::response::Html;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let page = r#"<html><head><title>Fallback</title>
            <meta property="og:title" content="Lab notes">
            <meta property="og:description" content="What we found">
            <meta property="og:site_name" content="Lab">
            <meta property="og:image" content="/img.png"></head><body>x</body></html>"#;
        let app = Router::new()
            .route("/page", get(move || async move { Html(page) }))
            .route("/img.png", get(|| async { ([(CONTENT_TYPE, "image/png")], PNG) }))
            .route(
                "/big-image",
                get(|| async {
                    Html(r#"<meta property="og:title" content="Big"><meta property="og:image" content="/big.png">"#)
                }),
            )
            .route("/big.png", get(|| async {
                let mut v = PNG.to_vec();
                v.resize(MAX_IMAGE_BYTES + 1, 0);
                v
            }))
            .route("/svg-image", get(|| async {
                Html(r#"<meta property="og:title" content="Svg"><meta property="og:image" content="/x.svg">"#)
            }))
            .route("/x.svg", get(|| async { ([(CONTENT_TYPE, "image/png")], "<svg/>") }))
            .route("/r0", get(|| async { (StatusCode::FOUND, [(LOCATION, "/r1")]) }))
            .route("/r1", get(|| async { (StatusCode::FOUND, [(LOCATION, "/r2")]) }))
            .route("/r2", get(|| async { (StatusCode::FOUND, [(LOCATION, "/r3")]) }))
            .route("/r3", get(|| async { (StatusCode::FOUND, [(LOCATION, "/page")]) }))
            .route("/nowhere", get(|| async { StatusCode::FOUND }))
            .route("/text", get(|| async { "plain text" }))
            .route("/empty", get(|| async { Html("<html><head></head></html>") }))
            .route("/huge", get(|| async {
                let mut s = String::from("<html><head><title>Huge</title>");
                s.push_str(&" ".repeat(MAX_HTML_BYTES * 2));
                Html(s)
            }));
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (base, task)
    }

    #[tokio::test]
    async fn fetches_previews_from_a_local_site() {
        let (base, task) = site().await;
        let f = Fetcher::new(private()).unwrap();
        let u = |p: &str| Url::parse(&format!("{base}{p}")).unwrap();
        let got = f.fetch(&u("/page")).await.unwrap();
        assert_eq!(got.title, "Lab notes");
        assert_eq!(got.description, "What we found");
        assert_eq!(got.site_name, "Lab");
        assert_eq!(got.image, Some(("image/png", PNG.to_vec())));
        // Three redirects are followed (r1 -> r2 -> r3 -> page); four are not.
        assert_eq!(f.fetch(&u("/r1")).await.unwrap().title, "Lab notes");
        assert!(f.fetch(&u("/r0")).await.is_none());
        assert!(f.fetch(&u("/nowhere")).await.is_none());
        assert!(f.fetch(&u("/text")).await.is_none(), "not HTML");
        assert!(f.fetch(&u("/empty")).await.is_none(), "nothing to show");
        assert!(f.fetch(&u("/missing")).await.is_none(), "404");
        assert_eq!(
            f.fetch(&u("/huge")).await.unwrap().title,
            "Huge",
            "cut at the cap"
        );
        let big = f.fetch(&u("/big-image")).await.unwrap();
        assert_eq!(big.title, "Big");
        assert!(big.image.is_none(), "over 2 MiB");
        assert!(
            f.fetch(&u("/svg-image")).await.unwrap().image.is_none(),
            "not a raster image"
        );
        // Without allow_private, the same site is refused before connecting,
        // and so is a name that resolves to loopback.
        let strict = Fetcher::new(Settings::default()).unwrap();
        assert!(strict.fetch(&u("/page")).await.is_none());
        let port = u("/").port().unwrap();
        let named = Url::parse(&format!("http://localhost:{port}/page")).unwrap();
        assert!(strict.fetch(&named).await.is_none());
        assert!(strict
            .get(
                Url::parse("http://localhost/").unwrap(),
                HTML_ACCEPT,
                10,
                true
            )
            .await
            .is_err());
        task.abort();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_resolver_refuses_private_names() {
        assert!(resolve_checked("localhost", false).await.is_err());
        let addrs = resolve_checked("localhost", true).await.unwrap();
        assert!(!addrs.is_empty() && addrs.iter().all(|a| a.ip().is_loopback()));
        assert!(resolve_checked("127.0.0.1", false).await.is_err());
        assert!(resolve_checked("no-such-host.invalid", true).await.is_err());
    }

    // ------------------------------------------------------------ end to end

    #[tokio::test(flavor = "multi_thread")]
    async fn worker_previews_and_routes() {
        let (base, task) = site().await;
        let fx = Fx::new();
        lab(&fx);
        let text = format!("look {base}/page and `{base}/text`");
        fx.feed(rec("m1", "PRIVMSG", "alice", "#lab", &text, json!({})));
        fx.feed(rec(
            "d1",
            "PRIVMSG",
            "alice",
            "bob",
            &format!("{base}/page"),
            json!({}),
        ));
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;
        let (_, c) = fx.get("/v1/changes", Some(&bob)).await;
        let cursor = c["cursor"].as_str().unwrap().to_string();

        let conn: Db = Arc::new(Mutex::new(store::open(&fx.db_path()).unwrap()));
        let fetcher = Fetcher::new(private()).unwrap();
        process(&conn, &fetcher, &fx.state.changes, "m1".into())
            .await
            .unwrap();
        process(&conn, &fetcher, &fx.state.changes, "d1".into())
            .await
            .unwrap();
        process(&conn, &fetcher, &fx.state.changes, "nope".into())
            .await
            .unwrap();

        let (_, ch) = fx
            .get(&format!("/v1/changes?since={cursor}"), Some(&bob))
            .await;
        let hints = ch["changes"].as_array().unwrap();
        assert!(
            hints.contains(&json!({"topic": "previews", "conv": "#lab"})),
            "{ch}"
        );
        assert!(
            hints.contains(&json!({"topic": "previews", "conv": "@alice"})),
            "{ch}"
        );

        let (s, page) = fx.get("/v1/messages?conv=%23lab", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK, "{page}");
        let m = page["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["msgid"] == "m1")
            .unwrap()
            .clone();
        let p = &m["previews"];
        assert_eq!(
            p.as_array().unwrap().len(),
            1,
            "the code link is skipped: {m}"
        );
        assert_eq!(p[0]["url"], format!("{base}/page"));
        assert_eq!(p[0]["title"], "Lab notes");
        assert_eq!(p[0]["site_name"], "Lab");
        let image = p[0]["image_id"].as_str().unwrap().to_string();
        let (s, tags) = fx
            .get("/v1/channels/%23lab/tags?msgids=m1", Some(&bob))
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(tags["messages"][0]["previews"][0]["title"], "Lab notes");

        // The image: members only, re-detected, never sniffable.
        let img = |who: &str, id: &str| {
            Request::builder()
                .uri(format!("/v1/previews/images/{id}"))
                .header(AUTHORIZATION, format!("Bearer {who}"))
                .body(Body::empty())
                .unwrap()
        };
        let (s, h, bytes) = fx.raw(img(&bob, &image)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(bytes, PNG);
        assert_eq!(h[CONTENT_TYPE], "image/png");
        assert_eq!(h[X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(
            fx.raw(img(&carol, &image)).await.0,
            StatusCode::NOT_FOUND,
            "not a member"
        );
        assert_eq!(fx.raw(img(&bob, "zz")).await.0, StatusCode::NOT_FOUND);
        assert_eq!(
            fx.raw(img(&bob, &"0".repeat(32))).await.0,
            StatusCode::NOT_FOUND
        );
        let (s, _) = fx.get(&format!("/v1/previews/images/{image}"), None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);

        // Only the author removes previews; a change is published.
        let (_, c) = fx.get("/v1/changes", Some(&bob)).await;
        let cursor = c["cursor"].as_str().unwrap().to_string();
        let (s, _) = fx
            .send("DELETE", "/v1/messages/m1/previews", Some(&bob), None)
            .await;
        assert_eq!(s, StatusCode::FORBIDDEN);
        let (s, _) = fx
            .send("DELETE", "/v1/messages/m1/previews", Some(&carol), None)
            .await;
        assert_eq!(s, StatusCode::NOT_FOUND, "not visible");
        let (s, _) = fx
            .send("DELETE", "/v1/messages/zz/previews", Some(&alice), None)
            .await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        let (s, _) = fx
            .send("DELETE", "/v1/messages/m1/previews", Some(&alice), None)
            .await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        let (_, ch) = fx
            .get(&format!("/v1/changes?since={cursor}"), Some(&bob))
            .await;
        assert_eq!(
            ch["changes"],
            json!([{"topic": "previews", "conv": "#lab"}]),
            "{ch}"
        );
        let (_, tags) = fx
            .get("/v1/channels/%23lab/tags?msgids=m1", Some(&bob))
            .await;
        assert_eq!(tags["messages"][0]["previews"], json!([]));
        // Still used by the DM, so bob can still load it there.
        assert_eq!(fx.raw(img(&bob, &image)).await.0, StatusCode::OK);
        // An edit clears the DM's previews until the worker looks again;
        // a delete removes them for good.
        fx.feed(rec(
            "e1",
            "PRIVMSG",
            "alice",
            "bob",
            "no link now",
            json!({"+dsc/edit": "d1"}),
        ));
        let (_, dm) = fx.get("/v1/dms/bob/messages", Some(&alice)).await;
        assert_eq!(dm["messages"][0]["previews"], json!([]), "{dm}");
        fx.feed(rec(
            "e2",
            "PRIVMSG",
            "alice",
            "bob",
            &format!("again {base}/page"),
            json!({"+dsc/edit": "d1"}),
        ));
        process(&conn, &fetcher, &fx.state.changes, "d1".into())
            .await
            .unwrap();
        let (_, dm) = fx.get("/v1/dms/bob/messages", Some(&alice)).await;
        assert_eq!(
            dm["messages"][0]["previews"][0]["title"], "Lab notes",
            "cached: no refetch needed"
        );
        fx.feed(rec(
            "x1",
            "TAGMSG",
            "alice",
            "bob",
            "",
            json!({"+dsc/delete": "d1"}),
        ));
        let (_, dm) = fx.get("/v1/dms/bob/messages", Some(&alice)).await;
        assert_eq!(dm["messages"][0]["previews"], json!([]));
        assert_eq!(
            fx.raw(img(&bob, &image)).await.0,
            StatusCode::NOT_FOUND,
            "no visible message uses it"
        );
        task.abort();
    }

    #[tokio::test]
    async fn per_account_setting() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let (s, b) = fx.get("/v1/preferences/link-previews", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b, json!({"enabled": true, "available": true}));
        let (_, c) = fx.get("/v1/changes", Some(&alice)).await;
        let cursor = c["cursor"].as_str().unwrap().to_string();
        let (s, b) = fx
            .send(
                "PUT",
                "/v1/preferences/link-previews",
                Some(&alice),
                Some(json!({"enabled": false})),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b, json!({"enabled": false, "available": true}));
        let (_, b) = fx.get("/v1/preferences/link-previews", Some(&alice)).await;
        assert_eq!(b["enabled"], false);
        let (_, ch) = fx
            .get(&format!("/v1/changes?since={cursor}"), Some(&alice))
            .await;
        assert_eq!(ch["changes"], json!([{"topic": "prefs"}]));
        for bad in [
            json!({}),
            json!({"enabled": "no"}),
            json!({"enabled": true, "x": 1}),
        ] {
            let (s, _) = fx
                .send(
                    "PUT",
                    "/v1/preferences/link-previews",
                    Some(&alice),
                    Some(bad),
                )
                .await;
            assert_eq!(s, StatusCode::BAD_REQUEST);
        }
        let bob = fx.login("bob").await;
        let (_, b) = fx.get("/v1/preferences/link-previews", Some(&bob)).await;
        assert_eq!(b["enabled"], true, "per account");
        let (s, _) = fx.get("/v1/preferences/link-previews", None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn worker_runs_queued_jobs_and_stops() {
        let (base, task) = site().await;
        let fx = Fx::new();
        lab(&fx);
        fx.feed(rec(
            "m1",
            "PRIVMSG",
            "alice",
            "#lab",
            &format!("{base}/page"),
            json!({}),
        ));
        enqueue(&fx.state.db.lock().unwrap(), "m1", now_ms()).unwrap();
        let wake = Arc::new(Notify::new());
        let worker = spawn_worker(
            store::open(&fx.db_path()).unwrap(),
            private(),
            Arc::clone(&fx.state.changes),
            Arc::clone(&wake),
        )
        .unwrap();
        wake.notify_one();
        let mut shown = Vec::new();
        for _ in 0..100 {
            shown = for_message(&fx.state.db.lock().unwrap(), "m1", false).unwrap();
            if !shown.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(shown.len(), 1);
        worker.stop().await;
        task.abort();
    }
}
