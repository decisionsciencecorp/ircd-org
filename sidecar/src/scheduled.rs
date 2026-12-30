//! Scheduled send: a per-account queue of messages to post later, and the
//! worker that posts them over ordinary IRC.
//!
//! A row belongs to the account that wrote it. Every route is scoped to the
//! bearer's account and no route takes an account name, so another account
//! can neither see nor change a row (it gets 404, as for a missing id).
//!
//! When a row is due, the worker mints a short-lived IRC session ticket for
//! the author (the daemon's `session_secret_file`, like
//! `POST /v1/session/irc-ticket`), opens a short-lived TLS or WSS client to
//! `irc_upstream`, signs in with SASL PLAIN, joins the channel (only if the
//! author is still a member account), sends `PRIVMSG` (with
//! `+draft/reply` for a thread reply), and waits for a `PONG` so a refusal
//! numeric is seen before the row is marked sent. When the server offers
//! `batch` and `draft/multiline` (ircd org mode), text with a line break or
//! longer than one line goes as one multiline batch, like the web client
//! sends it; otherwise it is split into one `PRIVMSG` per line as before. No account password is
//! ever stored or used, and there is no daemon plugin API: the worker is
//! just another IRC client.
//!
//! The daemon allows one connection per account, so a delivery replaces the
//! author's live connection for a moment (`Session replaced by a new
//! connection`); the web client reconnects on its own.

use std::collections::VecDeque;
use std::io;
use std::net::IpAddr;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context, Result};
use axum::body::Bytes;
use axum::extract::{Path as UrlPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing;
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use rustls::pki_types::ServerName;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::{oneshot, Notify};
use tokio::task::JoinHandle;

use crate::api::{
    caller, check_msgid, json_body, parse_conv, with_db, ApiError, ApiResult, Shared,
};
use crate::auth::{unix_now, TicketKey};
use crate::clock;
use crate::config::Config;
use crate::store::{self, Conv};

/// Most pending rows one account may have.
pub const MAX_PENDING: i64 = 50;
/// Longest accepted text, in bytes: ircd's multiline `max-bytes`.
pub const MAX_TEXT_BYTES: usize = 16 * 1024;
/// Most `PRIVMSG` lines one scheduled message may turn into when it is
/// split one line per message (a server without `draft/multiline`).
pub const MAX_LINES: usize = 20;
/// ircd's advertised `draft/multiline` limits (the worker reads the
/// server's own values when it connects).
pub const MULTILINE_MAX_BYTES: usize = 16384;
pub const MULTILINE_MAX_LINES: usize = 200;
/// Text bytes per line of a multiline batch (ircd replays history in
/// pieces of this size too).
pub const WIRE_LINE_BYTES: usize = 350;
/// Furthest ahead a message may be scheduled: 366 days.
pub const MAX_AHEAD_MS: i64 = 366 * 24 * 3600 * 1000;
/// Most rows `GET /v1/scheduled` returns.
pub const LIST_LIMIT: i64 = 200;
/// Finished rows (sent, failed, canceled) are deleted after 30 days.
pub const KEEP_DONE_MS: i64 = 30 * 24 * 3600 * 1000;
/// Rows claimed per worker pass.
pub const BATCH: usize = 10;
/// Upper bound on one delivery: connect, sign in, join, send, confirm.
pub const DELIVERY_TIMEOUT: Duration = Duration::from_secs(30);
/// Upper bound on the TCP connect alone.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How often the worker looks for due rows when nothing wakes it.
pub const TICK: Duration = Duration::from_secs(1);
/// Longest lifetime of a ticket minted for a delivery, in seconds.
pub const WORKER_TICKET_TTL: u64 = 120;
/// Lines sent back to back before the worker paces itself.
const BURST: usize = 4;
/// Gap between paced lines.
const LINE_GAP: Duration = Duration::from_millis(300);
/// Longest IRC line or WebSocket message accepted from the server.
const MAX_INBOUND: usize = 64 * 1024;
/// Longest HTTP header block accepted in the WebSocket handshake.
const MAX_HANDSHAKE: usize = 8 * 1024;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS scheduled_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account TEXT NOT NULL,
    conv TEXT NOT NULL,
    reply_to TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    send_at TEXT NOT NULL,
    send_at_ms INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sent', 'failed', 'canceled')),
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sent_at TEXT,
    claimed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS scheduled_due ON scheduled_messages (status, send_at_ms);
CREATE INDEX IF NOT EXISTS scheduled_account ON scheduled_messages (account, status);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    // A thread reply also sent to the conversation (`+dsc/broadcast`).
    store::add_column(
        conn,
        "scheduled_messages",
        "broadcast",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    Ok(())
}

/// Milliseconds since the Unix epoch, from the system clock.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------- rows

/// One scheduled message, as its author sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Scheduled {
    pub id: i64,
    /// `#channel` or `@peer`, as seen by the author.
    pub conv: String,
    /// Thread root msgid, or `null` for the main conversation.
    pub reply_to: Option<String>,
    pub text: String,
    /// RFC 3339 UTC.
    pub send_at: String,
    /// `pending`, `sent`, `failed`, or `canceled`.
    pub status: String,
    /// Why a `failed` row was not sent.
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub sent_at: Option<String>,
    /// The worker is delivering it right now; it cannot be changed.
    pub sending: bool,
    /// A thread reply that is also sent to the conversation
    /// (`+dsc/broadcast`). Always `false` without `reply_to`.
    pub broadcast: bool,
}

/// Why a request was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    /// No such row for this account.
    NotFound,
    /// The author cannot see the conversation (left the channel).
    NotVisible,
    /// The channel is archived (read-only).
    Archived,
    /// `reply_to` is not a visible message in that conversation.
    BadReply,
    Empty,
    TooLong,
    /// `send_at` is not in the future.
    Past,
    /// `send_at` is more than [`MAX_AHEAD_MS`] away.
    TooFar,
    /// [`MAX_PENDING`] rows are already pending.
    Full,
    /// The worker is delivering it.
    Sending,
    /// Sent or canceled rows cannot change.
    Finished,
    /// A failed row needs a new time (`send_at` or `send_now`) to retry.
    NeedTime,
}

impl Refused {
    pub fn api(self) -> ApiError {
        match self {
            Refused::NotFound => ApiError::new(StatusCode::NOT_FOUND, "unknown scheduled message"),
            Refused::NotVisible => {
                ApiError::new(StatusCode::NOT_FOUND, "unknown or invisible conversation")
            }
            Refused::Archived => crate::channel_meta::ARCHIVED,
            Refused::BadReply => ApiError::new(StatusCode::NOT_FOUND, "unknown thread root"),
            Refused::Empty => ApiError::bad_request("text is empty"),
            Refused::TooLong => ApiError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "message too long to schedule",
            ),
            Refused::Past => ApiError::bad_request("send_at must be in the future"),
            Refused::TooFar => ApiError::bad_request("send_at is more than 366 days ahead"),
            Refused::Full => ApiError::new(
                StatusCode::CONFLICT,
                "too many scheduled messages (at most 50 pending)",
            ),
            Refused::Sending => {
                ApiError::new(StatusCode::CONFLICT, "this message is being sent right now")
            }
            Refused::Finished => ApiError::new(
                StatusCode::CONFLICT,
                "only pending or failed messages can be changed",
            ),
            Refused::NeedTime => {
                ApiError::bad_request("pick a new send_at (or send_now) to retry a failed message")
            }
        }
    }
}

const COLS: &str = "id, account, conv, reply_to, text, send_at, send_at_ms, status, error, \
                    created_at, updated_at, sent_at, claimed, broadcast";

#[derive(Debug, Clone)]
struct Row {
    id: i64,
    account: String,
    conv: String,
    reply_to: String,
    text: String,
    send_at: String,
    send_at_ms: i64,
    status: String,
    error: Option<String>,
    created_at: String,
    updated_at: String,
    sent_at: Option<String>,
    claimed: bool,
    broadcast: bool,
}

fn read_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Row> {
    Ok(Row {
        id: r.get(0)?,
        account: r.get(1)?,
        conv: r.get(2)?,
        reply_to: r.get(3)?,
        text: r.get(4)?,
        send_at: r.get(5)?,
        send_at_ms: r.get(6)?,
        status: r.get(7)?,
        error: r.get(8)?,
        created_at: r.get(9)?,
        updated_at: r.get(10)?,
        sent_at: r.get(11)?,
        claimed: r.get::<_, i64>(12)? != 0,
        broadcast: r.get::<_, i64>(13)? != 0,
    })
}

fn view(row: Row) -> Scheduled {
    let broadcast = row.broadcast && !row.reply_to.is_empty();
    Scheduled {
        id: row.id,
        conv: Conv::from_key(&row.conv)
            .map(|c| c.label(&row.account))
            .unwrap_or_default(),
        reply_to: (!row.reply_to.is_empty()).then_some(row.reply_to),
        text: row.text,
        send_at: row.send_at,
        status: row.status,
        error: row.error,
        created_at: row.created_at,
        updated_at: row.updated_at,
        sent_at: row.sent_at,
        sending: row.claimed,
        broadcast,
    }
}

/// `me`'s row `id`, if it exists.
fn own_row(conn: &Connection, me: &str, id: i64) -> Result<Option<Row>> {
    Ok(conn
        .query_row(
            &format!("SELECT {COLS} FROM scheduled_messages WHERE id = ?1 AND account = ?2"),
            params![id, me.to_ascii_lowercase()],
            read_row,
        )
        .optional()?)
}

/// `me`'s row `id` as the API shows it.
pub fn get(conn: &Connection, me: &str, id: i64) -> Result<Option<Scheduled>> {
    Ok(own_row(conn, me, id)?.map(view))
}

fn pending_count(conn: &Connection, me_key: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM scheduled_messages WHERE account = ?1 AND status = 'pending'",
        params![me_key],
        |r| r.get(0),
    )?)
}

/// The IRC target for `conv` as `me` sends it, and whether it is a channel.
pub fn irc_target(conv: &Conv, me: &str) -> (String, bool) {
    match conv {
        Conv::Channel(c) => (c.clone(), true),
        Conv::Dm(a, b) => {
            let me = me.to_ascii_lowercase();
            (if *a == me { b.clone() } else { a.clone() }, false)
        }
    }
}

/// Text checks shared by create and edit: not blank, not too long, and
/// either at most [`MAX_LINES`] lines once split for IRC or one multiline
/// batch within ircd's limits.
pub fn check_text(me: &str, conv: &Conv, text: &str) -> std::result::Result<(), Refused> {
    if text.trim().is_empty() {
        return Err(Refused::Empty);
    }
    if text.len() > MAX_TEXT_BYTES {
        return Err(Refused::TooLong);
    }
    let (target, _) = irc_target(conv, me);
    let lines = outgoing_lines(text, max_message_bytes(me, &target));
    if lines.is_empty() {
        return Err(Refused::Empty);
    }
    if lines.len() > MAX_LINES && !fits_multiline(text) {
        return Err(Refused::TooLong);
    }
    Ok(())
}

fn check_time(send_at_ms: i64, now_ms: i64) -> std::result::Result<(), Refused> {
    if send_at_ms <= now_ms {
        return Err(Refused::Past);
    }
    if send_at_ms - now_ms > MAX_AHEAD_MS {
        return Err(Refused::TooFar);
    }
    Ok(())
}

/// Whether `reply_to` (non-empty) is a message `me` can see in `conv`.
fn reply_ok(conn: &Connection, me: &str, conv: &Conv, reply_to: &str) -> Result<bool> {
    if reply_to.is_empty() {
        return Ok(true);
    }
    Ok(matches!(
        store::visible_message(conn, me, reply_to)?,
        Some((c, _)) if c == *conv
    ))
}

/// Queue `text` from `me` to `conv` (a thread reply when `reply_to` is not
/// empty) for `send_at_ms`. `me` must see `conv` now.
pub fn create(
    conn: &Connection,
    me: &str,
    conv: &Conv,
    reply_to: &str,
    text: &str,
    send_at_ms: i64,
    now_ms: i64,
) -> Result<std::result::Result<Scheduled, Refused>> {
    create_with(conn, me, conv, reply_to, false, text, send_at_ms, now_ms)
}

/// [`create`], where `broadcast` also sends a thread reply to the
/// conversation (ignored without `reply_to`).
#[allow(clippy::too_many_arguments)]
pub fn create_with(
    conn: &Connection,
    me: &str,
    conv: &Conv,
    reply_to: &str,
    broadcast: bool,
    text: &str,
    send_at_ms: i64,
    now_ms: i64,
) -> Result<std::result::Result<Scheduled, Refused>> {
    if let Err(r) = check_time(send_at_ms, now_ms).and_then(|()| check_text(me, conv, text)) {
        return Ok(Err(r));
    }
    if !conv.visible_to(conn, me)? {
        return Ok(Err(Refused::NotVisible));
    }
    if crate::channel_meta::conv_archived(conn, conv)? {
        return Ok(Err(Refused::Archived));
    }
    if !reply_ok(conn, me, conv, reply_to)? {
        return Ok(Err(Refused::BadReply));
    }
    let me_key = me.to_ascii_lowercase();
    if pending_count(conn, &me_key)? >= MAX_PENDING {
        return Ok(Err(Refused::Full));
    }
    let ts = clock::format_ts(now_ms);
    conn.execute(
        "INSERT INTO scheduled_messages
             (account, conv, reply_to, text, send_at, send_at_ms, status, created_at, updated_at,
              broadcast)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7, ?7, ?8)",
        params![
            me_key,
            conv.key(),
            reply_to,
            text,
            clock::format_ts(send_at_ms),
            send_at_ms,
            ts,
            broadcast && !reply_to.is_empty()
        ],
    )?;
    let id = conn.last_insert_rowid();
    get(conn, me, id)?
        .map(Ok)
        .ok_or_else(|| anyhow!("scheduled row {id} vanished"))
}

/// `me`'s rows: pending ones first (soonest first), then the rest, most
/// recently changed first. `status` filters to one status.
pub fn list(conn: &Connection, me: &str, status: Option<&str>) -> Result<Vec<Scheduled>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLS} FROM scheduled_messages
          WHERE account = ?1 AND (?2 IS NULL OR status = ?2)
          ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,
                   CASE status WHEN 'pending' THEN send_at_ms ELSE 0 END,
                   updated_at DESC, id DESC
          LIMIT ?3"
    ))?;
    let rows = stmt
        .query_map(
            params![me.to_ascii_lowercase(), status, LIST_LIMIT],
            read_row,
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.into_iter().map(view).collect())
}

/// A change to a pending or failed row.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Patch {
    pub text: Option<String>,
    pub send_at_ms: Option<i64>,
    /// Send as soon as the worker can (wins over `send_at_ms`).
    pub send_now: bool,
}

/// Edit, reschedule, or send-now `me`'s row `id`. A failed row goes back to
/// pending, which needs a new time.
pub fn update(
    conn: &Connection,
    me: &str,
    id: i64,
    patch: &Patch,
    now_ms: i64,
) -> Result<std::result::Result<Scheduled, Refused>> {
    let Some(row) = own_row(conn, me, id)? else {
        return Ok(Err(Refused::NotFound));
    };
    if row.claimed {
        return Ok(Err(Refused::Sending));
    }
    if row.status != "pending" && row.status != "failed" {
        return Ok(Err(Refused::Finished));
    }
    let send_at_ms = if patch.send_now {
        now_ms
    } else if let Some(t) = patch.send_at_ms {
        if let Err(r) = check_time(t, now_ms) {
            return Ok(Err(r));
        }
        t
    } else if row.status == "failed" {
        return Ok(Err(Refused::NeedTime));
    } else {
        row.send_at_ms
    };
    let Some(conv) = Conv::from_key(&row.conv) else {
        return Ok(Err(Refused::NotFound));
    };
    let text = patch.text.clone().unwrap_or(row.text);
    if let Err(r) = check_text(me, &conv, &text) {
        return Ok(Err(r));
    }
    if !conv.visible_to(conn, me)? {
        return Ok(Err(Refused::NotVisible));
    }
    if !reply_ok(conn, me, &conv, &row.reply_to)? {
        return Ok(Err(Refused::BadReply));
    }
    let me_key = me.to_ascii_lowercase();
    if row.status == "failed" && pending_count(conn, &me_key)? >= MAX_PENDING {
        return Ok(Err(Refused::Full));
    }
    let n = conn.execute(
        "UPDATE scheduled_messages
            SET text = ?1, send_at = ?2, send_at_ms = ?3, status = 'pending', error = NULL,
                updated_at = ?4
          WHERE id = ?5 AND account = ?6 AND claimed = 0 AND status IN ('pending', 'failed')",
        params![
            text,
            clock::format_ts(send_at_ms),
            send_at_ms,
            clock::format_ts(now_ms),
            id,
            me_key
        ],
    )?;
    if n == 0 {
        // The worker claimed it in between.
        return Ok(Err(Refused::Sending));
    }
    Ok(get(conn, me, id)?.ok_or(Refused::NotFound))
}

/// What [`cancel`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Removed {
    /// A pending row is now `canceled` and will never be sent.
    Canceled(Scheduled),
    /// A sent, failed, or canceled row was deleted from the list.
    Deleted,
}

/// Cancel `me`'s pending row `id`, or delete a finished one.
pub fn cancel(
    conn: &Connection,
    me: &str,
    id: i64,
    now_ms: i64,
) -> Result<std::result::Result<Removed, Refused>> {
    let Some(row) = own_row(conn, me, id)? else {
        return Ok(Err(Refused::NotFound));
    };
    if row.claimed {
        return Ok(Err(Refused::Sending));
    }
    let me_key = me.to_ascii_lowercase();
    if row.status == "pending" {
        let n = conn.execute(
            "UPDATE scheduled_messages SET status = 'canceled', updated_at = ?1
              WHERE id = ?2 AND account = ?3 AND status = 'pending' AND claimed = 0",
            params![clock::format_ts(now_ms), id, me_key],
        )?;
        if n == 0 {
            return Ok(Err(Refused::Sending));
        }
        return Ok(get(conn, me, id)?
            .map(Removed::Canceled)
            .ok_or(Refused::NotFound));
    }
    conn.execute(
        "DELETE FROM scheduled_messages WHERE id = ?1 AND account = ?2 AND claimed = 0",
        params![id, me_key],
    )?;
    Ok(Ok(Removed::Deleted))
}

// ---------------------------------------------------------------- worker queue

/// A claimed row, ready to deliver.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Due {
    pub id: i64,
    pub account: String,
    pub conv: String,
    pub reply_to: String,
    pub text: String,
    /// Also send the thread reply to the conversation.
    pub broadcast: bool,
}

/// Claim up to `limit` pending rows due at `now_ms`. A claimed row cannot
/// be edited or canceled until [`finish`] records the outcome.
pub fn claim_due(conn: &Connection, now_ms: i64, limit: usize) -> Result<Vec<Due>> {
    let mut stmt = conn.prepare(
        "SELECT id, account, conv, reply_to, text, broadcast FROM scheduled_messages
          WHERE status = 'pending' AND claimed = 0 AND send_at_ms <= ?1
          ORDER BY send_at_ms, id LIMIT ?2",
    )?;
    let rows = stmt
        .query_map(params![now_ms, limit as i64], |r| {
            Ok(Due {
                id: r.get(0)?,
                account: r.get(1)?,
                conv: r.get(2)?,
                reply_to: r.get(3)?,
                text: r.get(4)?,
                broadcast: r.get::<_, i64>(5)? != 0,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut out = Vec::new();
    for due in rows {
        let n = conn.execute(
            "UPDATE scheduled_messages SET claimed = 1
              WHERE id = ?1 AND status = 'pending' AND claimed = 0",
            params![due.id],
        )?;
        if n == 1 {
            out.push(due);
        }
    }
    Ok(out)
}

/// Record a delivery outcome: `sent`, or `failed` with a readable reason.
pub fn finish(
    conn: &Connection,
    id: i64,
    outcome: &std::result::Result<(), String>,
    now_ms: i64,
) -> Result<()> {
    let ts = clock::format_ts(now_ms);
    match outcome {
        Ok(()) => conn.execute(
            "UPDATE scheduled_messages
                SET status = 'sent', error = NULL, sent_at = ?1, updated_at = ?1, claimed = 0
              WHERE id = ?2",
            params![ts, id],
        )?,
        Err(reason) => conn.execute(
            "UPDATE scheduled_messages
                SET status = 'failed', error = ?1, updated_at = ?2, claimed = 0
              WHERE id = ?3",
            params![reason, ts, id],
        )?,
    };
    Ok(())
}

/// Reason given to rows that were being sent when the sidecar stopped.
pub const INTERRUPTED: &str = "The sidecar stopped while sending this message, so it may or may \
                               not have been delivered. Check the conversation before retrying.";

/// At startup: rows claimed by a worker that never finished are marked
/// failed rather than sent twice. Returns how many.
pub fn recover(conn: &Connection) -> Result<usize> {
    Ok(conn.execute(
        "UPDATE scheduled_messages SET status = 'failed', error = ?1, claimed = 0, updated_at = ?2
          WHERE claimed = 1 AND status = 'pending'",
        params![INTERRUPTED, clock::now_ts()],
    )?)
}

/// Delete finished rows last changed more than [`KEEP_DONE_MS`] ago.
pub fn prune(conn: &Connection, now_ms: i64) -> Result<usize> {
    Ok(conn.execute(
        "DELETE FROM scheduled_messages
          WHERE status IN ('sent', 'failed', 'canceled') AND claimed = 0 AND updated_at < ?1",
        params![clock::format_ts(now_ms - KEEP_DONE_MS)],
    )?)
}

// ---------------------------------------------------------------- text

/// Line separator the web client uses to keep block markup in one payload.
const LINE_SEP: char = '\u{2028}';

fn is_control(c: char) -> bool {
    matches!(c as u32, 0x00..=0x1f | 0x7f..=0x9f)
}

fn is_list_or_quote(line: &str) -> bool {
    if line.starts_with('>') {
        return true;
    }
    let mut chars = line.chars();
    if line.starts_with('-') {
        chars.next();
        return chars.next().is_some_and(char::is_whitespace);
    }
    let digits = line.chars().take_while(char::is_ascii_digit).count();
    if digits == 0 {
        return false;
    }
    let mut rest = line[digits..].chars();
    rest.next() == Some('.') && rest.next().is_some_and(char::is_whitespace)
}

/// Same rule as the web client's `hasBlockMarkup`: fences, quotes, lists.
pub fn has_block_markup(text: &str) -> bool {
    let s = text.replace(LINE_SEP, "\n");
    if s.contains("```") {
        return true;
    }
    s.split(['\r', '\n']).any(is_list_or_quote)
}

/// Bytes of text that fit a 512-byte relayed `PRIVMSG` (host assumed 63
/// bytes), never below 64. Same rule as the web client.
pub fn max_message_bytes(nick: &str, target: &str) -> usize {
    let overhead =
        1 + nick.len() + 1 + nick.len() + 1 + 63 + " PRIVMSG ".len() + target.len() + 2 + 2;
    512usize.saturating_sub(overhead).max(64)
}

/// Split `line` into chunks of at most `max` UTF-8 bytes, preferring a
/// space in the second half of a chunk. Same rule as the web client.
pub fn split_by_bytes(line: &str, max: usize) -> Vec<String> {
    let max = max.max(4);
    let chars: Vec<char> = line.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let mut bytes = 0;
        let mut j = i;
        let mut last_space = None;
        while j < chars.len() {
            let b = chars[j].len_utf8();
            if bytes + b > max {
                break;
            }
            bytes += b;
            if chars[j] == ' ' {
                last_space = Some(j);
            }
            j += 1;
        }
        if j < chars.len() {
            if let Some(ls) = last_space {
                if ls > i && (ls - i) * 2 >= j - i {
                    j = ls + 1;
                }
            }
        }
        let chunk: String = chars[i..j].iter().collect();
        let chunk = chunk.trim_end_matches(' ');
        if !chunk.is_empty() {
            out.push(chunk.to_string());
        }
        i = j;
    }
    out
}

/// Composer text to `PRIVMSG` payloads, the way the web client sends it:
/// block markup stays one payload (line breaks become U+2028); otherwise
/// one payload per non-blank line. Control characters are removed.
pub fn outgoing_lines(text: &str, max: usize) -> Vec<String> {
    if has_block_markup(text) {
        let flat = text
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .replace('\n', &LINE_SEP.to_string());
        let clean: String = flat.chars().filter(|c| !is_control(*c)).collect();
        let clean = clean.trim_matches(LINE_SEP);
        if clean.trim().is_empty() {
            return Vec::new();
        }
        return split_by_bytes(clean, max);
    }
    let mut out = Vec::new();
    for line in text.split("\r\n").flat_map(|l| l.split(['\r', '\n'])) {
        let clean: String = line.chars().filter(|c| !is_control(*c)).collect();
        let clean = clean.trim_end();
        if clean.trim().is_empty() {
            continue;
        }
        out.extend(split_by_bytes(clean, max));
    }
    out
}

/// Composer text as one multiline value, the way the web client sends it
/// with `draft/multiline`: CR/LF and U+2028 become LF, control characters
/// are dropped, trailing whitespace on each line is trimmed, and blank lines
/// at the start and end go. Blank lines between paragraphs stay. Blank text
/// gives an empty string.
pub fn multiline_text(text: &str) -> String {
    let unified = text.replace("\r\n", "\n").replace(['\r', LINE_SEP], "\n");
    let lines: Vec<String> = unified
        .split('\n')
        .map(|l| {
            let clean: String = l.chars().filter(|c| !is_control(*c)).collect();
            clean.trim_end().to_string()
        })
        .collect();
    let joined = lines.join("\n");
    let joined = joined.trim_matches('\n');
    if joined.trim().is_empty() {
        String::new()
    } else {
        joined.to_string()
    }
}

/// Split one line into pieces of at most `max` UTF-8 bytes that join back
/// to exactly `line`, preferring a break after a space in the second half
/// (the space ends the first piece). A whitespace-only piece joins the one
/// before it: a concat line may not be blank. Same rule as the web client.
pub fn split_wire_line(line: &str, max: usize) -> Vec<String> {
    let max = max.max(4);
    let chars: Vec<char> = line.chars().collect();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let mut bytes = 0;
        let mut j = i;
        let mut last_space = None;
        while j < chars.len() {
            let b = chars[j].len_utf8();
            if bytes + b > max {
                break;
            }
            bytes += b;
            if chars[j] == ' ' {
                last_space = Some(j);
            }
            j += 1;
        }
        if j < chars.len() {
            if let Some(ls) = last_space {
                if ls > i && (ls - i) * 2 >= j - i {
                    j = ls + 1;
                }
            }
        }
        let piece: String = chars[i..j].iter().collect();
        match out.last_mut() {
            Some(prev) if piece.trim().is_empty() => prev.push_str(&piece),
            _ => out.push(piece),
        }
        i = j;
    }
    out
}

/// The lines of one multiline batch for `value` (from [`multiline_text`]):
/// each line's text and whether it carries `draft/multiline-concat`. A blank
/// line between paragraphs is an empty, non-concat line.
pub fn multiline_lines(value: &str, max: usize) -> Vec<(String, bool)> {
    let mut out = Vec::new();
    if value.is_empty() {
        return out;
    }
    for seg in value.split('\n') {
        if seg.is_empty() {
            out.push((String::new(), false));
            continue;
        }
        for (i, piece) in split_wire_line(seg, max).into_iter().enumerate() {
            out.push((piece, i > 0));
        }
    }
    out
}

/// Whether `text` fits one multiline batch within ircd's default limits.
pub fn fits_multiline(text: &str) -> bool {
    let value = multiline_text(text);
    !value.is_empty()
        && value.len() <= MULTILINE_MAX_BYTES
        && multiline_lines(&value, WIRE_LINE_BYTES).len() <= MULTILINE_MAX_LINES
}

/// `(max_bytes, max_lines)` from a `draft/multiline` value such as
/// `max-bytes=16384,max-lines=200`. A missing max-bytes is ircd's default;
/// a missing max-lines means no line limit.
pub fn parse_multiline_cap(value: &str) -> (usize, usize) {
    let mut max_bytes = MULTILINE_MAX_BYTES;
    let mut max_lines = usize::MAX;
    for part in value.split(',') {
        let Some((k, v)) = part.split_once('=') else {
            continue;
        };
        let Ok(n) = v.parse::<usize>() else {
            continue;
        };
        if n == 0 {
            continue;
        }
        match k {
            "max-bytes" => max_bytes = n,
            "max-lines" => max_lines = n,
            _ => {}
        }
    }
    (max_bytes, max_lines)
}

/// Parse an RFC 3339 time (`2026-12-29T15:00:00Z`, optional fraction, `Z`
/// or `+hh:mm` / `-hh:mm`) into Unix milliseconds.
pub fn parse_send_at(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 20 || b.len() > 40 {
        return None;
    }
    let days = clock::parse_date(s.get(0..10)?)?;
    if !matches!(b[10], b'T' | b't') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let p = s.get(r)?;
        if p.is_empty() || !p.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        p.parse().ok()
    };
    let (h, mi, se) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if h > 23 || mi > 59 || se > 59 {
        return None;
    }
    let mut i = 19;
    let mut ms = 0i64;
    if b.get(i) == Some(&b'.') {
        let start = i + 1;
        let mut j = start;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        if j == start || j - start > 9 {
            return None;
        }
        let frac = &s[start..j.min(start + 3)];
        ms = format!("{frac:0<3}").parse().ok()?;
        i = j;
    }
    if i >= b.len() {
        return None;
    }
    let offset_min = match b[i] {
        b'Z' | b'z' if i + 1 == b.len() => 0,
        c @ (b'+' | b'-') if i + 6 == b.len() && b[i + 3] == b':' => {
            let (oh, om) = (num(i + 1..i + 3)?, num(i + 4..i + 6)?);
            if oh > 23 || om > 59 {
                return None;
            }
            let v = oh * 60 + om;
            if c == b'-' {
                -v
            } else {
                v
            }
        }
        _ => return None,
    };
    let secs = days * 86_400 + h * 3600 + mi * 60 + se - offset_min * 60;
    Some(secs * 1000 + ms)
}

// ---------------------------------------------------------------- upstream

/// `irc_upstream` scheme.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scheme {
    /// IRC over TLS.
    Ircs,
    /// IRC over WebSocket over TLS (subprotocol `irc`).
    Wss,
    /// Plaintext IRC: testing only, loopback only.
    Irc,
    /// Plaintext WebSocket: testing only, loopback only.
    Ws,
}

impl Scheme {
    pub fn tls(self) -> bool {
        matches!(self, Scheme::Ircs | Scheme::Wss)
    }

    pub fn websocket(self) -> bool {
        matches!(self, Scheme::Wss | Scheme::Ws)
    }

    fn default_port(self) -> u16 {
        match self {
            Scheme::Ircs => 6697,
            Scheme::Wss => 443,
            Scheme::Irc => 6667,
            Scheme::Ws => 80,
        }
    }
}

/// A parsed `irc_upstream` URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpstreamUrl {
    pub scheme: Scheme,
    /// Host name or IP address (no brackets).
    pub host: String,
    pub port: u16,
    /// WebSocket request path; `/` by default.
    pub path: String,
}

impl UpstreamUrl {
    fn host_header(&self) -> String {
        let host = if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        };
        if self.port == self.scheme.default_port() {
            host
        } else {
            format!("{host}:{}", self.port)
        }
    }

    fn is_loopback(&self) -> bool {
        self.host.eq_ignore_ascii_case("localhost")
            || self.host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
    }
}

/// Parse `ircs://host[:port]`, `wss://host[:port][/path]`, or (testing)
/// `irc://` / `ws://`. Credentials in the URL are refused.
pub fn parse_upstream(raw: &str) -> Result<UpstreamUrl> {
    let raw = raw.trim();
    let (scheme, rest) = raw.split_once("://").ok_or_else(|| {
        anyhow!("irc_upstream must look like ircs://host:port or wss://host:port/")
    })?;
    let scheme = match scheme.to_ascii_lowercase().as_str() {
        "ircs" => Scheme::Ircs,
        "wss" => Scheme::Wss,
        "irc" => Scheme::Irc,
        "ws" => Scheme::Ws,
        _ => bail!("irc_upstream scheme must be ircs:// or wss://"),
    };
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if authority.is_empty()
        || authority.contains('@')
        || raw.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        bail!("irc_upstream needs a host, and no credentials or spaces");
    }
    if !scheme.websocket() && path != "/" {
        bail!("irc_upstream: a path only makes sense with wss://");
    }
    let (host, port) = if let Some(v6) = authority.strip_prefix('[') {
        let (h, after) = v6
            .split_once(']')
            .ok_or_else(|| anyhow!("irc_upstream: unterminated [IPv6] host"))?;
        let port = match after {
            "" => None,
            p => Some(
                p.strip_prefix(':')
                    .ok_or_else(|| anyhow!("irc_upstream: bad port"))?,
            ),
        };
        (h.to_string(), port)
    } else {
        match authority.split_once(':') {
            Some((h, p)) => (h.to_string(), Some(p)),
            None => (authority.to_string(), None),
        }
    };
    if host.is_empty() {
        bail!("irc_upstream needs a host");
    }
    let port = match port {
        None => scheme.default_port(),
        Some(p) => match p.parse::<u16>() {
            Ok(n) if n > 0 => n,
            _ => bail!("irc_upstream: bad port"),
        },
    };
    Ok(UpstreamUrl {
        scheme,
        host,
        port,
        path: path.to_string(),
    })
}

/// Parse and check `irc_upstream`: plaintext schemes need
/// `irc_upstream_insecure` and a loopback host.
pub fn check_upstream(raw: &str, insecure: bool) -> Result<UpstreamUrl> {
    let url = parse_upstream(raw)?;
    if !url.scheme.tls() && !(insecure && url.is_loopback()) {
        bail!(
            "irc_upstream must use ircs:// or wss:// (session tickets are credentials); \
             irc:// and ws:// are for tests on loopback with irc_upstream_insecure = true"
        );
    }
    Ok(url)
}

/// Where and how the worker connects.
pub struct Upstream {
    url: UpstreamUrl,
    tls: Option<(Arc<rustls::ClientConfig>, ServerName<'static>)>,
}

impl Upstream {
    /// From `irc_upstream`, `irc_ca_file`, `irc_tls_name`, and
    /// `irc_upstream_insecure`. `None` when `irc_upstream` is unset.
    pub fn from_config(cfg: &Config) -> Result<Option<Self>> {
        let Some(raw) = cfg.irc_upstream.as_deref() else {
            return Ok(None);
        };
        let url = check_upstream(raw, cfg.irc_upstream_insecure)?;
        let tls = if url.scheme.tls() {
            let name = cfg.irc_tls_name.clone().unwrap_or_else(|| url.host.clone());
            let server_name = ServerName::try_from(name.as_str())
                .map_err(|_| anyhow!("irc_tls_name is not a valid DNS name or IP address"))?
                .to_owned();
            Some((
                Arc::new(client_config(cfg.irc_ca_file.as_deref())?),
                server_name,
            ))
        } else {
            None
        };
        Ok(Some(Self { url, tls }))
    }

    /// A plaintext upstream (tests: a fake IRC peer on loopback).
    #[cfg(test)]
    pub(crate) fn plain(url: UpstreamUrl) -> Self {
        assert!(!url.scheme.tls());
        Self { url, tls: None }
    }

    pub fn url(&self) -> &UpstreamUrl {
        &self.url
    }
}

/// Public web roots, plus every certificate in `ca_file` (a lab
/// self-signed daemon certificate, for example).
fn client_config(ca_file: Option<&Path>) -> Result<rustls::ClientConfig> {
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::CertificateDer;
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    if let Some(path) = ca_file {
        let pem =
            std::fs::read(path).with_context(|| format!("read irc_ca_file {}", path.display()))?;
        let mut n = 0;
        for cert in CertificateDer::pem_slice_iter(&pem) {
            let cert = cert.map_err(|e| anyhow!("parse irc_ca_file {}: {e:?}", path.display()))?;
            roots
                .add(cert)
                .map_err(|e| anyhow!("irc_ca_file {}: {e}", path.display()))?;
            n += 1;
        }
        if n == 0 {
            bail!("irc_ca_file {} holds no certificates", path.display());
        }
    }
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    Ok(rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .context("TLS protocol versions")?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

// ---------------------------------------------------------------- IRC link

trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

/// One IRC connection: CRLF lines, or one line per WebSocket text message.
pub(crate) struct Link {
    io: BufReader<Box<dyn Io>>,
    ws: bool,
    inbox: VecDeque<String>,
}

/// Read up to and including `\n`, at most `max` bytes. `false` at EOF with
/// nothing read.
async fn read_line_bounded<R: AsyncBufReadExt + Unpin>(
    r: &mut R,
    out: &mut Vec<u8>,
    max: usize,
) -> io::Result<bool> {
    loop {
        let avail = r.fill_buf().await?;
        if avail.is_empty() {
            return Ok(!out.is_empty());
        }
        if let Some(i) = avail.iter().position(|&b| b == b'\n') {
            out.extend_from_slice(&avail[..=i]);
            r.consume(i + 1);
            return Ok(true);
        }
        let n = avail.len();
        out.extend_from_slice(avail);
        r.consume(n);
        if out.len() > max {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "line too long"));
        }
    }
}

/// A masked client WebSocket frame.
fn ws_frame(opcode: u8, payload: &[u8]) -> io::Result<Vec<u8>> {
    let mut out = Vec::with_capacity(payload.len() + 14);
    out.push(0x80 | opcode);
    let n = payload.len();
    if n < 126 {
        out.push(0x80 | n as u8);
    } else if n <= 0xffff {
        out.push(0x80 | 126);
        out.extend_from_slice(&(n as u16).to_be_bytes());
    } else {
        out.push(0x80 | 127);
        out.extend_from_slice(&(n as u64).to_be_bytes());
    }
    let mut mask = [0u8; 4];
    getrandom::fill(&mut mask).map_err(|e| io::Error::other(format!("random mask: {e}")))?;
    out.extend_from_slice(&mask);
    out.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    Ok(out)
}

/// `Sec-WebSocket-Accept` for a key (RFC 6455).
pub(crate) fn ws_accept(key: &str) -> String {
    let mut input = key.as_bytes().to_vec();
    input.extend_from_slice(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, &input);
    b64(digest.as_ref())
}

/// Standard base64 with padding.
pub(crate) fn b64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

impl Link {
    async fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        let w = self.io.get_mut();
        w.write_all(bytes).await?;
        w.flush().await
    }

    async fn send(&mut self, line: &str) -> io::Result<()> {
        if self.ws {
            let frame = ws_frame(0x1, line.as_bytes())?;
            self.write(&frame).await
        } else {
            let mut bytes = Vec::with_capacity(line.len() + 2);
            bytes.extend_from_slice(line.as_bytes());
            bytes.extend_from_slice(b"\r\n");
            self.write(&bytes).await
        }
    }

    /// The next non-empty line, or `None` once the server closes.
    async fn recv(&mut self) -> io::Result<Option<String>> {
        loop {
            if let Some(line) = self.inbox.pop_front() {
                return Ok(Some(line));
            }
            if self.ws {
                let Some(text) = self.ws_message().await? else {
                    return Ok(None);
                };
                self.inbox.extend(
                    text.split(['\r', '\n'])
                        .filter(|l| !l.is_empty())
                        .map(String::from),
                );
            } else {
                let mut buf = Vec::new();
                if !read_line_bounded(&mut self.io, &mut buf, MAX_INBOUND).await? {
                    return Ok(None);
                }
                let line = String::from_utf8_lossy(&buf);
                let line = line.trim_end_matches(['\r', '\n']);
                if !line.is_empty() {
                    return Ok(Some(line.to_string()));
                }
            }
        }
    }

    /// One whole WebSocket data message; answers pings on the way.
    async fn ws_message(&mut self) -> io::Result<Option<String>> {
        let mut msg = Vec::new();
        loop {
            let mut head = [0u8; 2];
            match self.io.read_exact(&mut head).await {
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
                Err(e) => return Err(e),
            }
            let fin = head[0] & 0x80 != 0;
            let opcode = head[0] & 0x0f;
            let masked = head[1] & 0x80 != 0;
            let mut len = u64::from(head[1] & 0x7f);
            if len == 126 {
                let mut b = [0u8; 2];
                self.io.read_exact(&mut b).await?;
                len = u64::from(u16::from_be_bytes(b));
            } else if len == 127 {
                let mut b = [0u8; 8];
                self.io.read_exact(&mut b).await?;
                len = u64::from_be_bytes(b);
            }
            if len > MAX_INBOUND as u64 || msg.len() + len as usize > MAX_INBOUND {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "websocket message too large",
                ));
            }
            let mut mask = [0u8; 4];
            if masked {
                self.io.read_exact(&mut mask).await?;
            }
            let mut payload = vec![0u8; len as usize];
            self.io.read_exact(&mut payload).await?;
            if masked {
                for (i, b) in payload.iter_mut().enumerate() {
                    *b ^= mask[i % 4];
                }
            }
            match opcode {
                0x8 => return Ok(None),
                0x9 => {
                    let pong = ws_frame(0xA, &payload)?;
                    self.write(&pong).await?;
                }
                0xA => {}
                0x0..=0x2 => {
                    msg.extend_from_slice(&payload);
                    if fin {
                        return Ok(Some(String::from_utf8_lossy(&msg).into_owned()));
                    }
                }
                _ => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "unknown websocket opcode",
                    ))
                }
            }
        }
    }

    /// Client side of the RFC 6455 upgrade, offering subprotocol `irc`.
    async fn ws_handshake(&mut self, url: &UpstreamUrl) -> std::result::Result<(), String> {
        let mut raw_key = [0u8; 16];
        getrandom::fill(&mut raw_key).map_err(|e| format!("random websocket key: {e}"))?;
        let key = b64(&raw_key);
        let req = format!(
            "GET {} HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
             Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\
             Sec-WebSocket-Protocol: irc\r\nUser-Agent: toight-sidecar-scheduler\r\n\r\n",
            url.path,
            url.host_header()
        );
        let bad = |e: io::Error| format!("WebSocket handshake with the IRC server failed: {e}");
        self.write(req.as_bytes()).await.map_err(bad)?;
        let mut status = None;
        let mut accept = None;
        let mut total = 0;
        loop {
            let mut buf = Vec::new();
            if !read_line_bounded(&mut self.io, &mut buf, MAX_HANDSHAKE)
                .await
                .map_err(bad)?
            {
                return Err(
                    "The IRC server closed the connection during the WebSocket handshake.".into(),
                );
            }
            total += buf.len();
            if total > MAX_HANDSHAKE {
                return Err("The IRC server sent an oversized WebSocket handshake.".into());
            }
            let line = String::from_utf8_lossy(&buf);
            let line = line.trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                break;
            }
            if status.is_none() {
                status = Some(line.to_string());
                continue;
            }
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("sec-websocket-accept") {
                    accept = Some(v.trim().to_string());
                }
            }
        }
        let status = status.unwrap_or_default();
        if status.split(' ').nth(1) != Some("101") {
            return Err(format!(
                "The IRC server refused the WebSocket upgrade: {}",
                clean(&status)
            ));
        }
        if accept.as_deref() != Some(ws_accept(&key).as_str()) {
            return Err("The IRC server sent a bad WebSocket accept key.".into());
        }
        Ok(())
    }

    /// Best effort: close the stream (TLS close_notify, or a WebSocket close).
    async fn close(&mut self) {
        let _ = tokio::time::timeout(Duration::from_secs(1), async {
            if self.ws {
                if let Ok(frame) = ws_frame(0x8, &[0x03, 0xe8]) {
                    let _ = self.write(&frame).await;
                }
            }
            let _ = self.io.get_mut().shutdown().await;
        })
        .await;
    }
}

/// Open the transport to `up`: TCP, then TLS, then the WebSocket upgrade.
pub(crate) async fn connect(up: &Upstream) -> std::result::Result<Link, String> {
    let url = &up.url;
    let tcp = tokio::time::timeout(
        CONNECT_TIMEOUT,
        TcpStream::connect((url.host.as_str(), url.port)),
    )
    .await
    .map_err(|_| "Timed out connecting to the IRC server.".to_string())?
    .map_err(|e| format!("Could not reach the IRC server: {e}"))?;
    let _ = tcp.set_nodelay(true);
    let io: Box<dyn Io> = match &up.tls {
        Some((cfg, name)) => {
            let tls = tokio_rustls::TlsConnector::from(Arc::clone(cfg))
                .connect(name.clone(), tcp)
                .await
                .map_err(|e| format!("TLS handshake with the IRC server failed: {e}"))?;
            Box::new(tls)
        }
        None => Box::new(tcp),
    };
    let mut link = Link {
        io: BufReader::new(io),
        ws: url.scheme.websocket(),
        inbox: VecDeque::new(),
    };
    if link.ws {
        link.ws_handshake(url).await?;
    }
    Ok(link)
}

// ---------------------------------------------------------------- IRC session

/// A parsed server line (tags dropped).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Msg {
    pub prefix: String,
    pub command: String,
    pub params: Vec<String>,
}

impl Msg {
    fn last(&self) -> &str {
        self.params.last().map(String::as_str).unwrap_or("")
    }

    fn param(&self, i: usize) -> &str {
        self.params.get(i).map(String::as_str).unwrap_or("")
    }

    fn nick(&self) -> &str {
        self.prefix.split('!').next().unwrap_or("")
    }

    fn is_error_numeric(&self) -> bool {
        self.command.len() == 3
            && self.command.bytes().all(|b| b.is_ascii_digit())
            && matches!(self.command.as_bytes()[0], b'4' | b'5')
    }
}

pub(crate) fn parse_line(line: &str) -> Option<Msg> {
    let mut rest = line.trim_end_matches(['\r', '\n']);
    if rest.starts_with('@') {
        rest = rest.split_once(' ')?.1.trim_start_matches(' ');
    }
    let mut prefix = String::new();
    if let Some(r) = rest.strip_prefix(':') {
        let (p, r) = r.split_once(' ')?;
        prefix = p.to_string();
        rest = r.trim_start_matches(' ');
    }
    let (command, mut rest) = rest.split_once(' ').unwrap_or((rest, ""));
    if command.is_empty() {
        return None;
    }
    let mut params = Vec::new();
    loop {
        rest = rest.trim_start_matches(' ');
        if rest.is_empty() {
            break;
        }
        if let Some(t) = rest.strip_prefix(':') {
            params.push(t.to_string());
            break;
        }
        match rest.split_once(' ') {
            Some((p, r)) => {
                params.push(p.to_string());
                rest = r;
            }
            None => {
                params.push(rest.to_string());
                break;
            }
        }
    }
    Some(Msg {
        prefix,
        command: command.to_ascii_uppercase(),
        params,
    })
}

/// IRCv3 tag value escaping.
pub(crate) fn escape_tag(v: &str) -> String {
    let mut out = String::with_capacity(v.len());
    for c in v.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            ';' => out.push_str("\\:"),
            ' ' => out.push_str("\\s"),
            '\r' => out.push_str("\\r"),
            '\n' => out.push_str("\\n"),
            c => out.push(c),
        }
    }
    out
}

/// Server text made safe for an error column: no controls, at most 200 chars.
fn clean(s: &str) -> String {
    s.chars().filter(|c| !is_control(*c)).take(200).collect()
}

/// What the worker sends for one row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Delivery {
    pub id: i64,
    /// Lowercased account; also the nick.
    pub account: String,
    /// `#channel` or the peer's nick.
    pub target: String,
    pub channel: bool,
    pub reply_to: Option<String>,
    /// Tag the reply `+dsc/broadcast` (also sent to the conversation).
    pub broadcast: bool,
    /// One `PRIVMSG` per line, for a server without `draft/multiline`.
    pub lines: Vec<String>,
    /// The whole text as one multiline value ([`multiline_text`]).
    pub text: String,
}

/// Why a long message cannot go to a server without multiline support.
const NO_MULTILINE: &str = "This message is too long for the IRC server, which does not take \
                            multi-line messages, so it was not sent.";

const MAYBE_SENT: &str =
    " The message may have been delivered; check the conversation before retrying.";

/// The next server message; answers `PING`, turns `ERROR` and EOF into
/// readable failures.
async fn next(link: &mut Link) -> std::result::Result<Msg, String> {
    loop {
        let line = link
            .recv()
            .await
            .map_err(|e| format!("Lost the connection to the IRC server: {e}."))?
            .ok_or_else(|| "The IRC server closed the connection.".to_string())?;
        let Some(m) = parse_line(&line) else {
            continue;
        };
        match m.command.as_str() {
            "PING" => {
                let token = m.last().to_string();
                link.send(&format!("PONG :{token}"))
                    .await
                    .map_err(|e| format!("Lost the connection to the IRC server: {e}."))?;
            }
            "ERROR" => {
                return Err(format!(
                    "The IRC server closed the connection: {}",
                    clean(m.last())
                ))
            }
            _ => return Ok(m),
        }
    }
}

async fn put(link: &mut Link, line: &str) -> std::result::Result<(), String> {
    link.send(line)
        .await
        .map_err(|e| format!("Lost the connection to the IRC server: {e}."))
}

fn nick_refused(d: &Delivery, m: &Msg) -> String {
    format!(
        "The IRC server refused the nick {}: {}",
        d.account,
        clean(m.last())
    )
}

/// Wait for the `PONG` answering our `PING :<token>`.
async fn await_pong(link: &mut Link, token: &str) -> std::result::Result<Msg, String> {
    loop {
        let m = next(link).await?;
        if m.command == "PONG" && m.last() == token {
            return Ok(m);
        }
    }
}

/// Sign in with the ticket, join if needed, send, and confirm.
async fn converse(
    link: &mut Link,
    d: &Delivery,
    ticket: &str,
    sent: &AtomicBool,
) -> std::result::Result<(), String> {
    put(link, "CAP LS 302").await?;
    put(link, &format!("NICK {}", d.account)).await?;
    put(link, &format!("USER {} 0 * :Scheduled send", d.account)).await?;

    let mut caps: Vec<String> = Vec::new();
    let mut multiline_value = String::new();
    loop {
        let m = next(link).await?;
        match m.command.as_str() {
            "CAP" if m.param(1).eq_ignore_ascii_case("LS") => {
                let more = m.params.len() >= 4 && m.param(2) == "*";
                for tok in m.last().split(' ').filter(|c| !c.is_empty()) {
                    let (name, value) = tok.split_once('=').unwrap_or((tok, ""));
                    let name = name.to_ascii_lowercase();
                    if name == "draft/multiline" {
                        multiline_value = value.to_string();
                    }
                    caps.push(name);
                }
                if !more {
                    break;
                }
            }
            "432" | "433" | "436" => return Err(nick_refused(d, &m)),
            _ => {}
        }
    }
    if !caps.iter().any(|c| c == "sasl") {
        return Err("The IRC server does not offer SASL sign-in, so it was not sent.".into());
    }
    let want_tags = d.reply_to.is_some();
    if want_tags && !caps.iter().any(|c| c == "message-tags") {
        return Err(
            "The IRC server cannot carry thread replies (no message-tags), so it was not sent."
                .into(),
        );
    }
    // One multiline batch when the text has a line break or is longer than
    // one line and the server takes it (both caps, within its limits).
    let has = |name: &str| caps.iter().any(|c| c == name);
    let needs_batch = d.text.contains('\n') || d.lines.len() > 1;
    let mut batch = if needs_batch && has("batch") && has("draft/multiline") {
        let (max_bytes, max_lines) = parse_multiline_cap(&multiline_value);
        let lines = multiline_lines(&d.text, WIRE_LINE_BYTES);
        (!lines.is_empty() && d.text.len() <= max_bytes && lines.len() <= max_lines)
            .then_some(lines)
    } else {
        None
    };
    if batch.is_none() && d.lines.len() > MAX_LINES {
        return Err(NO_MULTILINE.into());
    }
    let plain_req = if want_tags {
        "sasl message-tags"
    } else {
        "sasl"
    };
    let req = match &batch {
        Some(_) if want_tags || has("message-tags") => "sasl message-tags batch draft/multiline",
        Some(_) => "sasl batch draft/multiline",
        None => plain_req,
    };
    put(link, &format!("CAP REQ :{req}")).await?;
    loop {
        let m = next(link).await?;
        if m.command == "CAP" {
            match m.param(1).to_ascii_uppercase().as_str() {
                "ACK" => break,
                "NAK" if batch.is_some() => {
                    // Without multiline the old split must fit.
                    if d.lines.len() > MAX_LINES {
                        return Err(NO_MULTILINE.into());
                    }
                    batch = None;
                    put(link, &format!("CAP REQ :{plain_req}")).await?;
                }
                "NAK" => {
                    return Err("The IRC server refused the capabilities needed to sign in.".into())
                }
                _ => {}
            }
        }
    }

    let refused = "The IRC server refused the session ticket, so it was not sent. Check that \
                   the daemon and the sidecar use the same session_secret_file.";
    put(link, "AUTHENTICATE PLAIN").await?;
    loop {
        let m = next(link).await?;
        if m.command == "AUTHENTICATE" && m.param(0) == "+" {
            break;
        }
        if matches!(m.command.as_str(), "902" | "904" | "905" | "906" | "908") {
            return Err(refused.into());
        }
    }
    let payload = b64(format!("\0{}\0{}", d.account, ticket).as_bytes());
    let mut chunks: Vec<&str> = Vec::new();
    let mut rest = payload.as_str();
    while !rest.is_empty() {
        let (a, b) = rest.split_at(rest.len().min(400));
        chunks.push(a);
        rest = b;
    }
    if payload.len() % 400 == 0 {
        chunks.push("+");
    }
    for c in chunks {
        put(link, &format!("AUTHENTICATE {c}")).await?;
    }
    loop {
        let m = next(link).await?;
        match m.command.as_str() {
            "903" => break,
            "902" | "904" | "905" | "906" | "908" => return Err(refused.into()),
            _ => {}
        }
    }
    put(link, "CAP END").await?;
    loop {
        let m = next(link).await?;
        match m.command.as_str() {
            "001" => break,
            "432" | "433" | "436" => return Err(nick_refused(d, &m)),
            _ => {}
        }
    }
    // Let the welcome burst (ISUPPORT, MOTD) drain so its numerics are
    // never mistaken for an answer to what follows.
    put(link, "PING :dsc-sched-ready").await?;
    await_pong(link, "dsc-sched-ready").await?;

    // The channel as the server names it now: a rename between the queue
    // read and this JOIN redirects us (`470`, or `FAIL JOIN CHANNEL_RENAMED`
    // with the capability), and the message goes to the new name.
    let mut target = d.target.clone();
    if d.channel {
        // The sidecar already checked the author is a member account, so
        // this JOIN only puts the connection on the channel.
        put(link, &format!("JOIN {target}")).await?;
        let mut redirects = 0;
        loop {
            let m = next(link).await?;
            if m.command == "JOIN"
                && m.nick().eq_ignore_ascii_case(&d.account)
                && m.param(0).eq_ignore_ascii_case(&target)
            {
                break;
            }
            let renamed = match m.command.as_str() {
                // 470 <nick> <old> <new>: the server joins us to <new> itself.
                "470" if m.params.len() >= 3 => Some((m.param(2).to_string(), false)),
                // FAIL JOIN CHANNEL_RENAMED <old> <new>: we join <new> ourselves.
                "FAIL"
                    if m.param(0).eq_ignore_ascii_case("JOIN")
                        && m.param(1) == "CHANNEL_RENAMED"
                        && m.params.len() >= 4 =>
                {
                    Some((m.param(3).to_string(), true))
                }
                _ => None,
            };
            if let Some((new, send_join)) = renamed {
                redirects += 1;
                if redirects > 3 || !new.starts_with('#') || new.contains([' ', ',']) {
                    return Err(format!(
                        "Could not join {target}, so it was not sent: the channel was renamed."
                    ));
                }
                target = new;
                if send_join {
                    put(link, &format!("JOIN {target}")).await?;
                }
                continue;
            }
            if m.is_error_numeric() {
                return Err(format!(
                    "Could not join {target}, so it was not sent: {}",
                    clean(m.last())
                ));
            }
        }
    }

    let tags = match d.reply_to.as_deref() {
        Some(r) if d.broadcast => format!("@+draft/reply={};+dsc/broadcast ", escape_tag(r)),
        Some(r) => format!("@+draft/reply={} ", escape_tag(r)),
        None => String::new(),
    };
    if let Some(lines) = &batch {
        // One message: nothing is delivered before `BATCH -`, and the server
        // counts the batch as one line for flood control.
        let r = format!("s{}", d.id);
        put(link, &format!("{tags}BATCH +{r} draft/multiline {target}")).await?;
        for (text, concat) in lines {
            let t = if *concat {
                format!("@batch={r};draft/multiline-concat ")
            } else {
                format!("@batch={r} ")
            };
            put(link, &format!("{t}PRIVMSG {target} :{text}")).await?;
        }
        put(link, &format!("BATCH -{r}"))
            .await
            .map_err(|e| format!("{e}{MAYBE_SENT}"))?;
        sent.store(true, Ordering::SeqCst);
    } else {
        for (i, line) in d.lines.iter().enumerate() {
            if i >= BURST {
                tokio::time::sleep(LINE_GAP).await;
            }
            put(link, &format!("{tags}PRIVMSG {target} :{line}"))
                .await
                .map_err(|e| format!("{e}{MAYBE_SENT}"))?;
            sent.store(true, Ordering::SeqCst);
        }
    }
    let token = format!("dsc-sched-{}", d.id);
    put(link, &format!("PING :{token}"))
        .await
        .map_err(|e| format!("{e}{MAYBE_SENT}"))?;
    loop {
        let m = next(link).await.map_err(|e| format!("{e}{MAYBE_SENT}"))?;
        if m.command == "PONG" && m.last() == token {
            break;
        }
        if (m.is_error_numeric() && m.command != "422") || m.command == "FAIL" {
            return Err(format!(
                "The IRC server refused the message: {}",
                clean(m.last())
            ));
        }
    }
    let _ = link.send("QUIT :Scheduled send").await;
    Ok(())
}

/// Deliver `d` to `up`, signing in with `ticket`. `Err` is a readable reason.
pub async fn deliver(up: &Upstream, d: &Delivery, ticket: &str) -> std::result::Result<(), String> {
    let sent = AtomicBool::new(false);
    let run = async {
        let mut link = connect(up).await?;
        let out = converse(&mut link, d, ticket, &sent).await;
        link.close().await;
        out
    };
    match tokio::time::timeout(DELIVERY_TIMEOUT, run).await {
        Ok(out) => out,
        Err(_) if sent.load(Ordering::SeqCst) => Err(format!(
            "Timed out waiting for the IRC server to confirm.{MAYBE_SENT}"
        )),
        Err(_) => Err("Timed out talking to the IRC server, so it was not sent.".into()),
    }
}

// ---------------------------------------------------------------- worker

/// Look the row up again just before sending: the author must still see
/// the conversation (and the thread root), and the text must still split.
pub fn prepare(conn: &Connection, due: &Due) -> Result<std::result::Result<Delivery, String>> {
    let Some(conv) = Conv::from_key(&due.conv) else {
        return Ok(Err("Unknown conversation.".into()));
    };
    let (target, channel) = irc_target(&conv, &due.account);
    // IRC channel names are case-exact: join the spelling of the latest rename.
    let target = if channel {
        crate::renames::spelling(conn, &target)?
    } else {
        target
    };
    if !conv.visible_to(conn, &due.account)? {
        return Ok(Err(format!(
            "You are no longer a member of {target}, so it was not sent."
        )));
    }
    if !reply_ok(conn, &due.account, &conv, &due.reply_to)? {
        return Ok(Err(
            "The thread this replied to is no longer available, so it was not sent.".into(),
        ));
    }
    let lines = outgoing_lines(&due.text, max_message_bytes(&due.account, &target));
    if lines.is_empty() {
        return Ok(Err("There was nothing to send.".into()));
    }
    Ok(Ok(Delivery {
        id: due.id,
        account: due.account.clone(),
        target,
        channel,
        reply_to: (!due.reply_to.is_empty()).then(|| due.reply_to.clone()),
        broadcast: due.broadcast && !due.reply_to.is_empty(),
        lines,
        text: multiline_text(&due.text),
    }))
}

/// What the worker needs: its own database connection, the upstream, and
/// the ticket key. No account passwords.
pub struct Ctx {
    conn: Arc<Mutex<Connection>>,
    upstream: Arc<Upstream>,
    key: TicketKey,
    ticket_ttl_secs: u64,
    /// Change feed: each recorded outcome is a `scheduled` hint for its author.
    changes: Option<Arc<crate::changes::Hub>>,
}

impl Ctx {
    pub fn new(conn: Connection, upstream: Upstream, key: TicketKey, ticket_ttl_secs: u64) -> Self {
        Self {
            conn: Arc::new(Mutex::new(conn)),
            upstream: Arc::new(upstream),
            key,
            ticket_ttl_secs,
            changes: None,
        }
    }

    /// Publish a `scheduled` change hint for each delivery outcome.
    pub fn with_changes(mut self, hub: Arc<crate::changes::Hub>) -> Self {
        self.changes = Some(hub);
        self
    }
}

async fn on_db<T, F>(conn: &Arc<Mutex<Connection>>, f: F) -> Result<T>
where
    F: FnOnce(&Connection) -> Result<T> + Send + 'static,
    T: Send + 'static,
{
    let conn = Arc::clone(conn);
    tokio::task::spawn_blocking(move || {
        let c = conn.lock().unwrap_or_else(|e| e.into_inner());
        f(&c)
    })
    .await
    .context("join db task")?
}

async fn deliver_due(ctx: &Ctx, due: Due) -> std::result::Result<(), String> {
    let d = on_db(&ctx.conn, move |c| prepare(c, &due))
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "scheduled send: prepare failed");
            "The sidecar could not read this message, so it was not sent.".to_string()
        })??;
    let exp = unix_now() + ctx.ticket_ttl_secs.clamp(1, WORKER_TICKET_TTL);
    let ticket = ctx
        .key
        .mint(&d.account, exp)
        .ok_or_else(|| "This account name cannot use session tickets.".to_string())?;
    deliver(&ctx.upstream, &d, &ticket).await
}

/// One pass: prune old rows, claim due ones, deliver each, record the
/// outcome. Returns how many rows were claimed.
pub async fn run_once(ctx: &Ctx, now: i64) -> Result<usize> {
    let due = on_db(&ctx.conn, move |c| {
        prune(c, now)?;
        claim_due(c, now, BATCH)
    })
    .await?;
    let n = due.len();
    for job in due {
        let id = job.id;
        let account = job.account.clone();
        let outcome = deliver_due(ctx, job).await;
        match &outcome {
            Ok(()) => tracing::info!(id, "scheduled message sent"),
            Err(reason) => tracing::warn!(id, %reason, "scheduled message failed"),
        }
        on_db(&ctx.conn, move |c| finish(c, id, &outcome, now_ms())).await?;
        if let Some(hub) = &ctx.changes {
            hub.publish(
                crate::changes::topic::SCHEDULED,
                crate::changes::Scope::account(&account),
            );
        }
    }
    Ok(n)
}

/// Lets the API wake the worker (a new row, or "send now").
#[derive(Default)]
pub struct Scheduler {
    wake: Notify,
}

impl Scheduler {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn wake(&self) {
        self.wake.notify_one();
    }
}

/// The background delivery task. Stop it with [`Worker::stop`].
pub struct Worker {
    stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
}

impl Worker {
    /// Signal the task; give an in-flight delivery a few seconds, then
    /// abort. A row aborted mid-delivery is marked failed at next start.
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

/// Deliver due rows now, then whenever woken or every [`TICK`].
pub fn spawn_worker(ctx: Ctx, sched: Arc<Scheduler>) -> Worker {
    let (tx, mut rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        loop {
            loop {
                match run_once(&ctx, now_ms()).await {
                    Ok(n) if n == BATCH => continue,
                    Ok(_) => break,
                    Err(e) => {
                        tracing::warn!(error = %e, "scheduled send pass failed");
                        break;
                    }
                }
            }
            tokio::select! {
                _ = &mut rx => break,
                () = sched.wake.notified() => {}
                () = tokio::time::sleep(TICK) => {}
            }
        }
    });
    Worker { stop: tx, task }
}

// ---------------------------------------------------------------- API

pub fn routes() -> Router<Shared> {
    Router::new()
        .route(
            "/v1/scheduled",
            routing::get(list_scheduled).post(create_scheduled).layer(
                axum::extract::DefaultBodyLimit::max(MAX_TEXT_BYTES * 2 + 4096),
            ),
        )
        .route(
            "/v1/scheduled/{id}",
            routing::patch(patch_scheduled)
                .delete(delete_scheduled)
                .layer(axum::extract::DefaultBodyLimit::max(
                    MAX_TEXT_BYTES * 2 + 4096,
                )),
        )
}

/// The caller, once scheduled send is known to be configured.
fn enabled(st: &Shared, headers: &HeaderMap) -> ApiResult<(String, Arc<Scheduler>)> {
    let me = caller(st, headers)?;
    let sched = st.scheduled.clone().ok_or(ApiError::new(
        StatusCode::NOT_FOUND,
        "scheduled send is not configured",
    ))?;
    Ok((me, sched))
}

fn parse_id(raw: &str) -> ApiResult<i64> {
    match raw.parse::<i64>() {
        Ok(n) if n > 0 => Ok(n),
        _ => Err(Refused::NotFound.api()),
    }
}

fn parse_time(raw: &str) -> ApiResult<i64> {
    parse_send_at(raw).ok_or(ApiError::bad_request(
        "send_at must be an RFC 3339 time such as 2026-12-29T15:00:00Z",
    ))
}

#[derive(Deserialize)]
struct ListQuery {
    status: Option<String>,
}

async fn list_scheduled(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<Value>> {
    let (me, _) = enabled(&st, &headers)?;
    let status = match q.status.as_deref().filter(|s| !s.is_empty()) {
        None => None,
        Some(s @ ("pending" | "sent" | "failed" | "canceled")) => Some(s.to_string()),
        Some(_) => {
            return Err(ApiError::bad_request(
                "status must be pending, sent, failed, or canceled",
            ))
        }
    };
    let rows = with_db(&st, move |c| list(c, &me, status.as_deref())).await?;
    Ok(Json(
        json!({ "scheduled": rows, "max_pending": MAX_PENDING }),
    ))
}

#[derive(Deserialize)]
struct NewBody {
    conv: Option<String>,
    reply_to: Option<String>,
    /// With `reply_to`: also send the reply to the conversation.
    #[serde(default)]
    broadcast: bool,
    #[serde(default)]
    text: String,
    send_at: Option<String>,
}

async fn create_scheduled(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Response> {
    let (me, sched) = enabled(&st, &headers)?;
    let body: NewBody = json_body(&body)?;
    let conv = parse_conv(body.conv.as_deref(), &me)?;
    let reply_to = match body.reply_to.as_deref().filter(|s| !s.is_empty()) {
        Some(id) => {
            check_msgid(id)?;
            id.to_string()
        }
        None => String::new(),
    };
    let send_at = parse_time(
        body.send_at
            .as_deref()
            .ok_or(ApiError::bad_request("missing send_at"))?,
    )?;
    if body.text.len() > MAX_TEXT_BYTES {
        return Err(Refused::TooLong.api());
    }
    // A DM goes to a configured account, or IRC would refuse it later.
    if let Conv::Dm(..) = &conv {
        let (peer, _) = irc_target(&conv, &me);
        if !st
            .accounts
            .names()
            .iter()
            .any(|n| n.eq_ignore_ascii_case(&peer))
        {
            return Err(Refused::NotVisible.api());
        }
    }
    let text = body.text;
    let broadcast = body.broadcast;
    let now = now_ms();
    let out = with_db(&st, move |c| {
        // An earlier name of a renamed channel means the channel.
        let conv = crate::renames::resolve(c, conv)?;
        create_with(c, &me, &conv, &reply_to, broadcast, &text, send_at, now)
    })
    .await?;
    let row = out.map_err(Refused::api)?;
    sched.wake();
    Ok((StatusCode::CREATED, Json(json!(row))).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PatchBody {
    text: Option<String>,
    send_at: Option<String>,
    #[serde(default)]
    send_now: bool,
}

async fn patch_scheduled(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let (me, sched) = enabled(&st, &headers)?;
    let id = parse_id(&id)?;
    let body: PatchBody = json_body(&body)?;
    if body.text.as_ref().is_some_and(|t| t.len() > MAX_TEXT_BYTES) {
        return Err(Refused::TooLong.api());
    }
    let send_at_ms = match body.send_at.as_deref().filter(|s| !s.is_empty()) {
        Some(raw) if !body.send_now => Some(parse_time(raw)?),
        _ => None,
    };
    let patch = Patch {
        text: body.text,
        send_at_ms,
        send_now: body.send_now,
    };
    let now = now_ms();
    let out = with_db(&st, move |c| update(c, &me, id, &patch, now)).await?;
    let row = out.map_err(Refused::api)?;
    sched.wake();
    Ok(Json(json!(row)))
}

async fn delete_scheduled(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Response> {
    let (me, _) = enabled(&st, &headers)?;
    let id = parse_id(&id)?;
    let now = now_ms();
    let out = with_db(&st, move |c| cancel(c, &me, id, now)).await?;
    match out.map_err(Refused::api)? {
        Removed::Canceled(row) => Ok(Json(json!(row)).into_response()),
        Removed::Deleted => Ok(StatusCode::NO_CONTENT.into_response()),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};
    use std::sync::atomic::AtomicUsize;
    use tokio::net::TcpListener;

    /// A made-up secret for tests only. Not used anywhere else.
    pub(crate) const TEST_SECRET: &[u8] = b"test-only-session-secret-0123456789abcdef";
    const MIN: i64 = 60_000;

    fn seed(fx: &Fx) {
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec("c1", "PRIVMSG", "alice", "#lab", "first", json!({})));
        fx.feed(rec("c2", "PRIVMSG", "bob", "#lab", "bob says", json!({})));
        fx.feed(rec("d1", "PRIVMSG", "alice", "bob", "dm to bob", json!({})));
        fx.feed(rec("j3", "JOIN", "carol", "#side", "", json!({})));
        fx.feed(rec(
            "s1",
            "PRIVMSG",
            "carol",
            "#side",
            "side talk",
            json!({}),
        ));
    }

    pub(crate) fn b64_decode(s: &str) -> Vec<u8> {
        const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = Vec::new();
        let mut acc = 0u32;
        let mut bits = 0;
        for c in s.bytes().filter(|&c| c != b'=') {
            let v = T.iter().position(|&t| t == c).expect("base64 digit") as u32;
            acc = (acc << 6) | v;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push((acc >> bits) as u8);
                acc &= (1 << bits) - 1;
            }
        }
        out
    }

    // ------------------------------------------------------------ pure helpers

    #[test]
    fn parses_send_at() {
        assert_eq!(parse_send_at("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_send_at("1970-01-01T00:00:01.5Z"), Some(1500));
        assert_eq!(parse_send_at("1970-01-01T00:00:00.123456789Z"), Some(123));
        assert_eq!(parse_send_at("1970-01-01T01:00:00+01:00"), Some(0));
        assert_eq!(parse_send_at("1969-12-31T23:00:00-01:00"), Some(0));
        let t = parse_send_at("2026-12-28T15:04:09.870Z").unwrap();
        assert_eq!(clock::format_ts(t), "2026-12-28T15:04:09.870Z");
        for bad in [
            "",
            "2026-12-28",
            "2026-12-28 15:04:09Z",
            "2026-12-28T15:04:09",
            "2026-12-28T24:00:00Z",
            "2026-02-30T10:00:00Z",
            "2026-12-28T15:04:09.Z",
            "2026-12-28T15:04:09+0100",
            "2026-12-28T15:04:09Zjunk",
            "tomorrow at noon",
        ] {
            assert_eq!(parse_send_at(bad), None, "{bad}");
        }
    }

    #[test]
    fn multiline_text_matches_the_web_client() {
        assert_eq!(
            multiline_text("\n\n  hello  \r\n\r\nworld\t\n\n"),
            "  hello\n\nworld"
        );
        assert_eq!(multiline_text("a\rb\u{2028}c"), "a\nb\nc");
        assert_eq!(multiline_text("bo\u{2}ld\u{0} \u{85}x"), "bold x");
        assert_eq!(multiline_text(" \n\t\n "), "");
        assert_eq!(multiline_text("one\n\n\nthree"), "one\n\n\nthree");

        let words: Vec<String> = (0..120).map(|i| format!("word{i}")).collect();
        let line = words.join(" ");
        let pieces = split_wire_line(&line, 50);
        assert_eq!(pieces.concat(), line, "pieces join back exactly");
        assert!(pieces.iter().all(|p| p.len() <= 50));
        assert!(pieces[..pieces.len() - 1].iter().all(|p| p.ends_with(' ')));
        let emoji = "😀".repeat(30);
        let e = split_wire_line(&emoji, 10);
        assert_eq!(e.concat(), emoji);
        assert!(e.iter().all(|p| p.len() <= 10));
        let spaced = format!("{}{}b", "a".repeat(8), " ".repeat(12));
        let s = split_wire_line(&spaced, 8);
        assert_eq!(s.concat(), spaced);
        assert!(
            s.iter().all(|p| !p.trim().is_empty()),
            "no blank concat piece"
        );
        assert!(split_wire_line("", 8).is_empty());

        let long = "x".repeat(WIRE_LINE_BYTES + 10);
        let value = format!("first\n\n{long}\nlast");
        let lines = multiline_lines(&value, WIRE_LINE_BYTES);
        let shape: Vec<(usize, bool)> = lines.iter().map(|(t, c)| (t.len(), *c)).collect();
        assert_eq!(
            shape,
            [
                (5, false),
                (0, false),
                (WIRE_LINE_BYTES, false),
                (10, true),
                (4, false)
            ]
        );
        assert!(multiline_lines("", WIRE_LINE_BYTES).is_empty());

        assert!(fits_multiline("a\n\nb"));
        assert!(!fits_multiline(" \n "));
        assert!(!fits_multiline(&"y".repeat(MULTILINE_MAX_BYTES + 1)));
        assert!(fits_multiline(&"y".repeat(MULTILINE_MAX_BYTES)));
        assert!(!fits_multiline(&"a\n".repeat(MULTILINE_MAX_LINES + 1)));

        assert_eq!(
            parse_multiline_cap("max-bytes=16384,max-lines=200"),
            (16384, 200)
        );
        assert_eq!(parse_multiline_cap("max-bytes=4096"), (4096, usize::MAX));
        assert_eq!(
            parse_multiline_cap("max-bytes=0,max-lines=x,odd,y=2"),
            (MULTILINE_MAX_BYTES, usize::MAX)
        );
    }

    #[test]
    fn outgoing_lines_match_the_web_client() {
        assert_eq!(
            outgoing_lines("hi\n\n  \nthere  \r\nyou", 400),
            ["hi", "there", "you"]
        );
        assert_eq!(outgoing_lines("a\u{1}b\u{3}c", 400), ["abc"]);
        assert!(outgoing_lines(" \n\t", 400).is_empty());
        // Block markup stays one payload with U+2028 between lines.
        assert_eq!(
            outgoing_lines("look:\n- one\n- two\n", 400),
            ["look:\u{2028}- one\u{2028}- two"]
        );
        assert!(has_block_markup("```\ncode\n```"));
        assert!(has_block_markup("> quoted"));
        assert!(has_block_markup("1. first"));
        assert!(!has_block_markup("-not a list"));
        assert!(!has_block_markup("2026 was fine."));
        // Long lines split at a space, never inside a code point.
        let long = "word ".repeat(40);
        let parts = outgoing_lines(&long, 64);
        assert!(parts.len() > 1);
        assert!(parts.iter().all(|p| p.len() <= 64 && !p.ends_with(' ')));
        let wide = "é".repeat(100);
        assert!(outgoing_lines(&wide, 64).iter().all(|p| p.len() <= 64));
        assert_eq!(
            max_message_bytes("alice", "#lab"),
            512 - (1 + 5 + 1 + 5 + 1 + 63 + 9 + 4 + 4)
        );
        assert_eq!(max_message_bytes(&"n".repeat(300), "#lab"), 64);
    }

    #[test]
    fn upstream_urls() {
        let u = parse_upstream("ircs://irc.example.com").unwrap();
        assert_eq!(
            (u.scheme, u.host.as_str(), u.port),
            (Scheme::Ircs, "irc.example.com", 6697)
        );
        let u = parse_upstream("wss://127.0.0.1:7668/").unwrap();
        assert_eq!(
            (u.scheme, u.port, u.path.as_str()),
            (Scheme::Wss, 7668, "/")
        );
        assert_eq!(u.host_header(), "127.0.0.1:7668");
        let u = parse_upstream("wss://[::1]:7668/irc").unwrap();
        assert_eq!((u.host.as_str(), u.path.as_str()), ("::1", "/irc"));
        assert_eq!(u.host_header(), "[::1]:7668");
        assert_eq!(
            parse_upstream("wss://chat.example").unwrap().host_header(),
            "chat.example"
        );
        for bad in [
            "irc.example.com:6697",
            "https://irc.example.com",
            "ircs://",
            "ircs://user:pw@irc.example.com",
            "ircs://irc.example.com:0",
            "ircs://irc.example.com:http",
            "ircs://irc.example.com/path",
            "wss://[::1",
        ] {
            assert!(parse_upstream(bad).is_err(), "{bad}");
        }
        // Plaintext only for loopback tests, and only when asked for.
        assert!(check_upstream("ircs://irc.example.com", false).is_ok());
        assert!(check_upstream("irc://127.0.0.1:6667", false).is_err());
        assert!(check_upstream("irc://127.0.0.1:6667", true).is_ok());
        assert!(check_upstream("ws://localhost:7667/", true).is_ok());
        assert!(check_upstream("irc://irc.example.com", true).is_err());
    }

    #[test]
    fn parses_irc_lines() {
        let m = parse_line("@time=x :srv 404 alice #lab :Cannot send to channel").unwrap();
        assert_eq!(m.command, "404");
        assert_eq!(m.params, ["alice", "#lab", "Cannot send to channel"]);
        assert!(m.is_error_numeric());
        let m = parse_line(":alice!a@h JOIN #lab").unwrap();
        assert_eq!((m.nick(), m.param(0)), ("alice", "#lab"));
        assert!(!m.is_error_numeric());
        let m = parse_line("PING :abc").unwrap();
        assert_eq!((m.command.as_str(), m.last()), ("PING", "abc"));
        assert_eq!(escape_tag("a b;c\\"), "a\\sb\\:c\\\\");
        assert_eq!(b64(b"\0alice\0pw"), "AGFsaWNlAHB3");
        assert_eq!(b64(b"ab"), "YWI=");
        // RFC 6455 section 1.3 example.
        assert_eq!(
            ws_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    // ------------------------------------------------------------ queue, author-only

    #[test]
    fn queue_is_author_only() {
        let fx = Fx::new();
        seed(&fx);
        let conn = fx.state.db.lock().unwrap();
        let now = 1_800_000_000_000;
        let lab = Conv::channel("#lab");
        let row = create(&conn, "Alice", &lab, "c2", "later", now + MIN, now)
            .unwrap()
            .unwrap();
        assert_eq!(row.conv, "#lab");
        assert_eq!(row.reply_to.as_deref(), Some("c2"));
        assert_eq!(row.status, "pending");
        assert_eq!(row.send_at, clock::format_ts(now + MIN));
        let dm = Conv::dm("alice", "bob");
        let dm_row = create(&conn, "alice", &dm, "", "psst", now + 2 * MIN, now)
            .unwrap()
            .unwrap();
        assert_eq!(dm_row.conv, "@bob");

        // Bob shares both conversations but sees and changes nothing of alice's.
        assert!(list(&conn, "bob", None).unwrap().is_empty());
        assert!(get(&conn, "bob", row.id).unwrap().is_none());
        let patch = Patch {
            text: Some("bob was here".into()),
            ..Patch::default()
        };
        assert_eq!(
            update(&conn, "bob", row.id, &patch, now).unwrap(),
            Err(Refused::NotFound)
        );
        assert_eq!(
            cancel(&conn, "bob", row.id, now).unwrap(),
            Err(Refused::NotFound)
        );
        assert_eq!(get(&conn, "alice", row.id).unwrap().unwrap().text, "later");

        // Alice lists, edits, reschedules, and cancels her own.
        let mine = list(&conn, "ALICE", None).unwrap();
        assert_eq!(
            mine.iter().map(|r| r.id).collect::<Vec<_>>(),
            [row.id, dm_row.id]
        );
        let edited = update(&conn, "alice", row.id, &patch, now)
            .unwrap()
            .unwrap();
        assert_eq!(edited.text, "bob was here");
        let moved = update(
            &conn,
            "alice",
            row.id,
            &Patch {
                send_at_ms: Some(now + 5 * MIN),
                ..Patch::default()
            },
            now,
        )
        .unwrap()
        .unwrap();
        assert_eq!(moved.send_at, clock::format_ts(now + 5 * MIN));
        assert_eq!(
            list(&conn, "alice", None).unwrap()[0].id,
            dm_row.id,
            "soonest first"
        );
        let Removed::Canceled(c) = cancel(&conn, "alice", dm_row.id, now).unwrap().unwrap() else {
            panic!("canceled");
        };
        assert_eq!(c.status, "canceled");
        assert_eq!(
            update(&conn, "alice", dm_row.id, &patch, now).unwrap(),
            Err(Refused::Finished)
        );
        // Deleting a finished row removes it.
        assert_eq!(
            cancel(&conn, "alice", dm_row.id, now).unwrap(),
            Ok(Removed::Deleted)
        );
        assert_eq!(list(&conn, "alice", None).unwrap().len(), 1);
        assert_eq!(list(&conn, "alice", Some("canceled")).unwrap().len(), 0);

        // Migration is idempotent.
        migrate(&conn).unwrap();
        migrate(&conn).unwrap();
        assert_eq!(list(&conn, "alice", None).unwrap().len(), 1);
    }

    #[test]
    fn queue_checks_time_text_visibility_and_cap() {
        let fx = Fx::new();
        seed(&fx);
        let conn = fx.state.db.lock().unwrap();
        let now = 1_800_000_000_000;
        let lab = Conv::channel("#lab");
        let side = Conv::channel("#side");
        let c = |conv: &Conv, reply: &str, text: &str, at: i64| {
            create(&conn, "alice", conv, reply, text, at, now).unwrap()
        };
        assert_eq!(c(&lab, "", "x", now).unwrap_err(), Refused::Past);
        assert_eq!(c(&lab, "", "x", now - MIN).unwrap_err(), Refused::Past);
        assert_eq!(
            c(&lab, "", "x", now + MAX_AHEAD_MS + 1).unwrap_err(),
            Refused::TooFar
        );
        assert_eq!(c(&lab, "", " \n ", now + MIN).unwrap_err(), Refused::Empty);
        // More than MAX_LINES lines is fine as one multiline batch ...
        let paragraphs = "line\n\n".repeat(MAX_LINES + 1);
        assert!(check_text("alice", &lab, &paragraphs).is_ok());
        // ... but not past the batch's line limit.
        let many = "line\n".repeat(MULTILINE_MAX_LINES + 1);
        assert_eq!(c(&lab, "", &many, now + MIN).unwrap_err(), Refused::TooLong);
        assert_eq!(
            c(&side, "", "x", now + MIN).unwrap_err(),
            Refused::NotVisible
        );
        assert_eq!(
            c(&lab, "s1", "x", now + MIN).unwrap_err(),
            Refused::BadReply
        );
        assert_eq!(
            c(&lab, "d1", "x", now + MIN).unwrap_err(),
            Refused::BadReply
        );
        assert_eq!(
            c(&lab, "nope", "x", now + MIN).unwrap_err(),
            Refused::BadReply
        );

        let mut ids = Vec::new();
        for i in 0..MAX_PENDING {
            ids.push(c(&lab, "", &format!("m{i}"), now + MIN + i).unwrap().id);
        }
        assert_eq!(
            c(&lab, "", "one more", now + MIN).unwrap_err(),
            Refused::Full
        );
        // Other accounts have their own cap.
        assert!(create(&conn, "bob", &lab, "", "bob's", now + MIN, now)
            .unwrap()
            .is_ok());
        // Canceling frees a slot.
        cancel(&conn, "alice", ids[0], now).unwrap().unwrap();
        assert!(c(&lab, "", "one more", now + MIN).is_ok());
    }

    #[test]
    fn claims_finish_and_recover() {
        let fx = Fx::new();
        seed(&fx);
        let conn = fx.state.db.lock().unwrap();
        let now = 1_800_000_000_000;
        let lab = Conv::channel("#lab");
        let a = create(&conn, "alice", &lab, "", "a", now + MIN, now)
            .unwrap()
            .unwrap();
        let b = create(&conn, "alice", &lab, "", "b", now + 2 * MIN, now)
            .unwrap()
            .unwrap();
        assert!(
            claim_due(&conn, now, 10).unwrap().is_empty(),
            "nothing due yet"
        );
        let due = claim_due(&conn, now + MIN, 10).unwrap();
        assert_eq!(due.iter().map(|d| d.id).collect::<Vec<_>>(), [a.id]);
        assert!(
            claim_due(&conn, now + MIN, 10).unwrap().is_empty(),
            "claimed once"
        );
        // A claimed row cannot be edited or canceled.
        assert!(get(&conn, "alice", a.id).unwrap().unwrap().sending);
        assert_eq!(
            cancel(&conn, "alice", a.id, now).unwrap(),
            Err(Refused::Sending)
        );
        assert_eq!(
            update(
                &conn,
                "alice",
                a.id,
                &Patch {
                    send_now: true,
                    ..Patch::default()
                },
                now
            )
            .unwrap(),
            Err(Refused::Sending)
        );
        finish(&conn, a.id, &Ok(()), now + MIN).unwrap();
        let a = get(&conn, "alice", a.id).unwrap().unwrap();
        assert_eq!((a.status.as_str(), a.sending), ("sent", false));
        assert!(a.sent_at.is_some());

        // A failed row can be retried with a new time, not without one.
        claim_due(&conn, now + 2 * MIN, 10).unwrap();
        finish(&conn, b.id, &Err("nope".into()), now + 2 * MIN).unwrap();
        let failed = get(&conn, "alice", b.id).unwrap().unwrap();
        assert_eq!(
            (failed.status.as_str(), failed.error.as_deref()),
            ("failed", Some("nope"))
        );
        let later = now + 3 * MIN;
        assert_eq!(
            update(&conn, "alice", b.id, &Patch::default(), later).unwrap(),
            Err(Refused::NeedTime)
        );
        let retry = update(
            &conn,
            "alice",
            b.id,
            &Patch {
                send_now: true,
                ..Patch::default()
            },
            later,
        )
        .unwrap()
        .unwrap();
        assert_eq!((retry.status.as_str(), retry.error), ("pending", None));

        // A crash mid-delivery is recorded as failed, never resent blindly.
        assert_eq!(claim_due(&conn, later, 10).unwrap().len(), 1);
        assert_eq!(recover(&conn).unwrap(), 1);
        let r = get(&conn, "alice", b.id).unwrap().unwrap();
        assert_eq!(
            (r.status.as_str(), r.error.as_deref()),
            ("failed", Some(INTERRUPTED))
        );
        assert!(claim_due(&conn, later, 10).unwrap().is_empty());

        // Old finished rows are pruned; pending ones never are.
        let c = create(&conn, "alice", &lab, "", "c", later + MIN, later)
            .unwrap()
            .unwrap();
        // Past every updated_at above (fake times, and recover's real clock).
        let far = now.max(now_ms()) + KEEP_DONE_MS + 10 * MIN;
        assert_eq!(prune(&conn, far).unwrap(), 2);
        let left: Vec<_> = list(&conn, "alice", None)
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(left, [c.id]);
    }

    // ------------------------------------------------------------ routes

    #[tokio::test]
    async fn routes_are_author_only() {
        let fx = Fx::with_scheduled();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let soon = clock::format_ts(now_ms() + 10 * MIN);

        assert_eq!(
            fx.get("/v1/scheduled", None).await.0,
            StatusCode::UNAUTHORIZED
        );
        let (s, b) = fx
            .send(
                "POST",
                "/v1/scheduled",
                Some(&alice),
                Some(json!({"conv": "#lab", "reply_to": "c2", "text": "standup notes", "send_at": soon})),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED, "{b}");
        assert_eq!(b["conv"], "#lab");
        assert_eq!(b["reply_to"], "c2");
        assert_eq!(b["status"], "pending");
        assert_eq!(b["sending"], false);
        let id = b["id"].as_i64().unwrap();
        let (s, b) = fx
            .send(
                "POST",
                "/v1/scheduled",
                Some(&alice),
                Some(json!({"conv": "@bob", "text": "dm later", "send_at": soon})),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED, "{b}");
        let dm_id = b["id"].as_i64().unwrap();

        let (s, b) = fx.get("/v1/scheduled", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["scheduled"].as_array().unwrap().len(), 2);
        assert_eq!(b["max_pending"], MAX_PENDING);
        let (_, b) = fx.get("/v1/scheduled?status=sent", Some(&alice)).await;
        assert!(b["scheduled"].as_array().unwrap().is_empty());
        assert_eq!(
            fx.get("/v1/scheduled?status=bogus", Some(&alice)).await.0,
            StatusCode::BAD_REQUEST
        );

        // Bob is in #lab and in the DM, yet cannot see or touch alice's rows.
        let (_, b) = fx.get("/v1/scheduled", Some(&bob)).await;
        assert!(b["scheduled"].as_array().unwrap().is_empty());
        for path in [
            format!("/v1/scheduled/{id}"),
            format!("/v1/scheduled/{dm_id}"),
        ] {
            let (s, _) = fx
                .send("PATCH", &path, Some(&bob), Some(json!({"text": "hijack"})))
                .await;
            assert_eq!(s, StatusCode::NOT_FOUND);
            let (s, _) = fx
                .send("PATCH", &path, Some(&bob), Some(json!({"send_now": true})))
                .await;
            assert_eq!(s, StatusCode::NOT_FOUND);
            assert_eq!(
                fx.send("DELETE", &path, Some(&bob), None).await.0,
                StatusCode::NOT_FOUND
            );
        }
        let (_, b) = fx.get("/v1/scheduled", Some(&alice)).await;
        let rows = b["scheduled"].as_array().unwrap();
        assert!(rows
            .iter()
            .all(|r| r["status"] == "pending" && r["text"] != "hijack"));

        // Alice edits and reschedules.
        let later = clock::format_ts(now_ms() + 60 * MIN);
        let (s, b) = fx
            .send(
                "PATCH",
                &format!("/v1/scheduled/{id}"),
                Some(&alice),
                Some(json!({"text": "standup notes v2", "send_at": later})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["text"], "standup notes v2");
        assert_eq!(b["send_at"], later);
        // The conversation cannot be changed by PATCH.
        let (s, _) = fx
            .send(
                "PATCH",
                &format!("/v1/scheduled/{id}"),
                Some(&alice),
                Some(json!({"conv": "#side"})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        // Cancel, then delete the canceled row.
        let (s, b) = fx
            .send(
                "DELETE",
                &format!("/v1/scheduled/{dm_id}"),
                Some(&alice),
                None,
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["status"], "canceled");
        let (s, b) = fx
            .send(
                "PATCH",
                &format!("/v1/scheduled/{dm_id}"),
                Some(&alice),
                Some(json!({"send_now": true})),
            )
            .await;
        assert_eq!(s, StatusCode::CONFLICT, "{b}");
        assert_eq!(
            fx.send(
                "DELETE",
                &format!("/v1/scheduled/{dm_id}"),
                Some(&alice),
                None
            )
            .await
            .0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            fx.send(
                "DELETE",
                &format!("/v1/scheduled/{dm_id}"),
                Some(&alice),
                None
            )
            .await
            .0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.send("DELETE", "/v1/scheduled/abc", Some(&alice), None)
                .await
                .0,
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn routes_validate_input() {
        let fx = Fx::with_scheduled();
        seed(&fx);
        let alice = fx.login("alice").await;
        let soon = clock::format_ts(now_ms() + 10 * MIN);
        let past = clock::format_ts(now_ms() - MIN);
        let post = |body: Value| {
            let fx = &fx;
            let alice = alice.clone();
            async move {
                fx.send("POST", "/v1/scheduled", Some(&alice), Some(body))
                    .await
            }
        };
        for (body, want) in [
            (
                json!({"text": "x", "send_at": soon}),
                StatusCode::BAD_REQUEST,
            ),
            (
                json!({"conv": "lab", "text": "x", "send_at": soon}),
                StatusCode::BAD_REQUEST,
            ),
            (
                json!({"conv": "#lab", "text": "x"}),
                StatusCode::BAD_REQUEST,
            ),
            (
                json!({"conv": "#lab", "text": "x", "send_at": "soon"}),
                StatusCode::BAD_REQUEST,
            ),
            (
                json!({"conv": "#lab", "text": "x", "send_at": past}),
                StatusCode::BAD_REQUEST,
            ),
            (
                json!({"conv": "#lab", "text": "  ", "send_at": soon}),
                StatusCode::BAD_REQUEST,
            ),
            (
                json!({"conv": "#lab", "reply_to": "a\u{1}b", "text": "x", "send_at": soon}),
                StatusCode::BAD_REQUEST,
            ),
            (
                json!({"conv": "#side", "text": "x", "send_at": soon}),
                StatusCode::NOT_FOUND,
            ),
            (
                json!({"conv": "@nobody", "text": "x", "send_at": soon}),
                StatusCode::NOT_FOUND,
            ),
            (
                json!({"conv": "#lab", "reply_to": "s1", "text": "x", "send_at": soon}),
                StatusCode::NOT_FOUND,
            ),
            (
                json!({"conv": "#lab", "text": "x".repeat(MAX_TEXT_BYTES + 1), "send_at": soon}),
                StatusCode::PAYLOAD_TOO_LARGE,
            ),
        ] {
            let (s, b) = post(body.clone()).await;
            assert_eq!(s, want, "{body} -> {b}");
        }
        for i in 0..MAX_PENDING {
            let (s, _) =
                post(json!({"conv": "#lab", "text": format!("m{i}"), "send_at": soon})).await;
            assert_eq!(s, StatusCode::CREATED);
        }
        let (s, b) = post(json!({"conv": "#lab", "text": "full", "send_at": soon})).await;
        assert_eq!(s, StatusCode::CONFLICT);
        assert!(b["error"].as_str().unwrap().contains("50"));
    }

    #[tokio::test]
    async fn routes_are_404_when_not_configured() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let (s, b) = fx.get("/v1/scheduled", Some(&alice)).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        assert_eq!(b["error"], "scheduled send is not configured");
        assert_eq!(
            fx.get("/v1/scheduled", None).await.0,
            StatusCode::UNAUTHORIZED
        );
    }

    // ------------------------------------------------------------ worker, fake IRC peer

    #[derive(Clone, Copy, Default)]
    pub(crate) struct Script {
        pub(crate) sasl_fail: bool,
        pub(crate) join_error: bool,
        pub(crate) privmsg_error: bool,
        pub(crate) no_message_tags: bool,
        /// Offer `batch` and `draft/multiline` (ircd org mode).
        pub(crate) multiline: bool,
        /// Answer `BATCH -` with `FAIL BATCH MULTILINE_MAX_BYTES`.
        pub(crate) batch_fail: bool,
        /// Refuse a `CAP REQ` that asks for `draft/multiline`.
        pub(crate) nak_multiline: bool,
        /// The channel was renamed to this: a `JOIN` of any other name is
        /// redirected (`470` and a server-side join, or with
        /// `fail_join_renamed` a `FAIL JOIN CHANNEL_RENAMED`).
        pub(crate) renamed_to: Option<&'static str>,
        pub(crate) fail_join_renamed: bool,
    }

    type Lines = Arc<Mutex<Vec<String>>>;

    pub(crate) struct Peer {
        pub(crate) url: UpstreamUrl,
        lines: Lines,
        conns: Arc<AtomicUsize>,
    }

    impl Peer {
        pub(crate) fn lines(&self) -> Vec<String> {
            self.lines.lock().unwrap().clone()
        }

        pub(crate) fn conns(&self) -> usize {
            self.conns.load(Ordering::SeqCst)
        }
    }

    /// What a dsc-ircd-like server answers to one client line.
    fn reply(script: Script, nick: &mut String, line: &str) -> (Vec<String>, bool) {
        let m = parse_line(line).unwrap();
        let n = if nick.is_empty() {
            "*".to_string()
        } else {
            nick.clone()
        };
        let out = match m.command.as_str() {
            "CAP" => match m.param(0) {
                "LS" => vec![
                    ":srv CAP * LS * :sasl=PLAIN server-time".to_string(),
                    if script.no_message_tags {
                        ":srv CAP * LS :echo-message".to_string()
                    } else if script.multiline {
                        ":srv CAP * LS :message-tags echo-message batch \
                         draft/multiline=max-bytes=16384,max-lines=200"
                            .to_string()
                    } else {
                        ":srv CAP * LS :message-tags echo-message".to_string()
                    },
                ],
                "REQ" if script.nak_multiline && m.last().contains("draft/multiline") => {
                    vec![format!(":srv CAP {n} NAK :{}", m.last())]
                }
                "REQ" => vec![format!(":srv CAP {n} ACK :{}", m.last())],
                "END" => vec![
                    format!(":srv 001 {n} :Welcome to DSC"),
                    format!(":srv 422 {n} :MOTD File is missing"),
                ],
                _ => vec![],
            },
            "NICK" => {
                *nick = m.param(0).to_string();
                vec![]
            }
            "AUTHENTICATE" if m.param(0) == "PLAIN" => vec!["AUTHENTICATE +".to_string()],
            "AUTHENTICATE" if script.sasl_fail => {
                vec![format!(":srv 904 {n} :SASL authentication failed")]
            }
            "AUTHENTICATE" => vec![
                format!(":srv 900 {n} {n}!{n}@dsc.local {n} :You are now logged in as {n}"),
                format!(":srv 903 {n} :SASL authentication successful"),
            ],
            "PING" => vec![format!(":srv PONG srv :{}", m.last())],
            "JOIN" if script.join_error => {
                vec![format!(
                    ":srv 473 {n} {} :Cannot join channel (+i)",
                    m.param(0)
                )]
            }
            "JOIN" if script.renamed_to.is_some_and(|to| m.param(0) != to) => {
                let to = script.renamed_to.unwrap_or_default();
                if script.fail_join_renamed {
                    vec![format!(
                        ":srv FAIL JOIN CHANNEL_RENAMED {} {to} :The channel has been renamed",
                        m.param(0)
                    )]
                } else {
                    vec![
                        format!(
                            ":srv 470 {n} {} {to} :The channel has been renamed",
                            m.param(0)
                        ),
                        format!(":{n}!{n}@dsc.local JOIN {to}"),
                        format!(":srv 366 {n} {to} :End of /NAMES list."),
                    ]
                }
            }
            "JOIN" => vec![
                format!(":{n}!{n}@dsc.local JOIN {}", m.param(0)),
                format!(":srv 366 {n} {} :End of /NAMES list.", m.param(0)),
            ],
            "BATCH" if script.batch_fail && m.param(0).starts_with('-') => vec![
                ":srv FAIL BATCH MULTILINE_MAX_BYTES 16384 :Multiline batch max-bytes exceeded"
                    .to_string(),
            ],
            "PRIVMSG" if script.privmsg_error => {
                vec![format!(
                    ":srv 404 {n} {} :Cannot send to channel",
                    m.param(0)
                )]
            }
            "QUIT" => return (vec![format!("ERROR :Closing Link: {n} (Quit)")], true),
            _ => vec![],
        };
        (out, false)
    }

    async fn serve_plain(sock: TcpStream, script: Script, lines: Lines) {
        let (r, mut w) = sock.into_split();
        let mut r = BufReader::new(r).lines();
        let mut nick = String::new();
        while let Ok(Some(line)) = r.next_line().await {
            lines.lock().unwrap().push(line.clone());
            let (out, close) = reply(script, &mut nick, &line);
            for o in out {
                if w.write_all(format!("{o}\r\n").as_bytes()).await.is_err() {
                    return;
                }
            }
            if close {
                return;
            }
        }
    }

    fn server_frame(opcode: u8, p: &[u8]) -> Vec<u8> {
        let mut f = vec![0x80 | opcode];
        if p.len() < 126 {
            f.push(p.len() as u8);
        } else {
            f.push(126);
            f.extend_from_slice(&(p.len() as u16).to_be_bytes());
        }
        f.extend_from_slice(p);
        f
    }

    async fn serve_ws(sock: TcpStream, script: Script, lines: Lines) {
        let mut s = BufReader::new(sock);
        let mut key = String::new();
        let mut proto = false;
        loop {
            let mut l = String::new();
            if s.read_line(&mut l).await.unwrap_or(0) == 0 {
                return;
            }
            let t = l.trim_end();
            if t.is_empty() {
                break;
            }
            if let Some((k, v)) = t.split_once(':') {
                if k.eq_ignore_ascii_case("sec-websocket-key") {
                    key = v.trim().to_string();
                }
                if k.eq_ignore_ascii_case("sec-websocket-protocol") && v.contains("irc") {
                    proto = true;
                }
            }
        }
        lines
            .lock()
            .unwrap()
            .push(format!("WS-HANDSHAKE irc={proto}"));
        let resp = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
             Sec-WebSocket-Accept: {}\r\nSec-WebSocket-Protocol: irc\r\n\r\n",
            ws_accept(&key)
        );
        s.get_mut().write_all(resp.as_bytes()).await.unwrap();
        // A ping first: the client must answer it with a pong.
        s.get_mut()
            .write_all(&server_frame(0x9, b"hi"))
            .await
            .unwrap();
        let mut nick = String::new();
        loop {
            let mut h = [0u8; 2];
            if s.read_exact(&mut h).await.is_err() {
                return;
            }
            let opcode = h[0] & 0x0f;
            assert!(h[1] & 0x80 != 0, "client frames are masked");
            let mut len = usize::from(h[1] & 0x7f);
            if len == 126 {
                let mut b = [0u8; 2];
                s.read_exact(&mut b).await.unwrap();
                len = usize::from(u16::from_be_bytes(b));
            }
            let mut mask = [0u8; 4];
            s.read_exact(&mut mask).await.unwrap();
            let mut p = vec![0u8; len];
            s.read_exact(&mut p).await.unwrap();
            for (i, b) in p.iter_mut().enumerate() {
                *b ^= mask[i % 4];
            }
            match opcode {
                0xA => lines
                    .lock()
                    .unwrap()
                    .push(format!("WS-PONG {}", String::from_utf8_lossy(&p))),
                0x1 => {
                    let line = String::from_utf8(p).unwrap();
                    lines.lock().unwrap().push(line.clone());
                    let (out, close) = reply(script, &mut nick, &line);
                    for o in out {
                        if s.get_mut()
                            .write_all(&server_frame(0x1, o.as_bytes()))
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                    if close {
                        return;
                    }
                }
                _ => return,
            }
        }
    }

    pub(crate) async fn fake_irc(script: Script, ws: bool) -> Peer {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let lines: Lines = Arc::default();
        let conns = Arc::new(AtomicUsize::new(0));
        let (l2, c2) = (Arc::clone(&lines), Arc::clone(&conns));
        tokio::spawn(async move {
            while let Ok((sock, _)) = listener.accept().await {
                c2.fetch_add(1, Ordering::SeqCst);
                let lines = Arc::clone(&l2);
                tokio::spawn(async move {
                    if ws {
                        serve_ws(sock, script, lines).await;
                    } else {
                        serve_plain(sock, script, lines).await;
                    }
                });
            }
        });
        Peer {
            url: UpstreamUrl {
                scheme: if ws { Scheme::Ws } else { Scheme::Irc },
                host: "127.0.0.1".into(),
                port,
                path: "/".into(),
            },
            lines,
            conns,
        }
    }

    fn worker_ctx(fx: &Fx, url: UpstreamUrl) -> Ctx {
        let conn = store::open(&fx.db_path()).unwrap();
        Ctx::new(
            conn,
            Upstream::plain(url),
            TicketKey::new(TEST_SECRET, None).unwrap(),
            300,
        )
    }

    /// Queue a row for alice that is due one minute from `now`.
    fn queue(fx: &Fx, conv: &Conv, reply_to: &str, text: &str, now: i64) -> i64 {
        let conn = fx.state.db.lock().unwrap();
        create(&conn, "alice", conv, reply_to, text, now + MIN, now)
            .unwrap()
            .unwrap()
            .id
    }

    fn row(fx: &Fx, id: i64) -> Scheduled {
        let conn = fx.state.db.lock().unwrap();
        get(&conn, "alice", id).unwrap().unwrap()
    }

    /// The SASL secret alice sent, checked as a ticket for alice.
    fn assert_ticket_login(lines: &[String]) {
        let payload = lines
            .iter()
            .find_map(|l| l.strip_prefix("AUTHENTICATE ").filter(|p| *p != "PLAIN"))
            .expect("SASL payload");
        let plain = String::from_utf8(b64_decode(payload)).unwrap();
        let parts: Vec<&str> = plain.split('\0').collect();
        assert_eq!(parts[..2], ["", "alice"]);
        let ticket: Vec<&str> = parts[2].split('.').collect();
        assert_eq!(ticket[..2], ["dsc-t1", "alice"]);
        let exp: u64 = ticket[2].parse().unwrap();
        assert!(exp > unix_now() && exp <= unix_now() + WORKER_TICKET_TTL + 1);
        let key = TicketKey::new(TEST_SECRET, None).unwrap();
        assert_eq!(
            ticket[3],
            key.sign("alice", exp),
            "a valid ticket, never a password"
        );
        assert!(!plain.contains("alice-pw"));
    }

    #[tokio::test]
    async fn delivery_follows_a_channel_rename() {
        let fx = Fx::with_scheduled();
        seed(&fx);
        let now = now_ms();
        // Renamed after queueing, before the sidecar ingested the RENAME:
        // the server redirects the JOIN and the message goes to the new name.
        for fail in [false, true] {
            let script = Script {
                renamed_to: Some("#Lab2"),
                fail_join_renamed: fail,
                ..Script::default()
            };
            let peer = fake_irc(script, false).await;
            let id = queue(&fx, &Conv::channel("#lab"), "", "hello again", now);
            run_once(&worker_ctx(&fx, peer.url.clone()), now + MIN)
                .await
                .unwrap();
            let r = row(&fx, id);
            assert_eq!(r.status, "sent", "{r:?}");
            let lines = peer.lines();
            assert!(
                lines.contains(&"PRIVMSG #Lab2 :hello again".to_string()),
                "{lines:?}"
            );
            assert_eq!(
                lines.iter().any(|l| l == "JOIN #Lab2"),
                fail,
                "joins the new name itself only after FAIL"
            );
        }
        // Queued for the old name, delivered after the rename was ingested:
        // the row moved, and the worker joins the new spelling at once.
        let id = queue(&fx, &Conv::channel("#lab"), "", "after ingest", now);
        fx.feed(rec("r1", "RENAME", "alice", "#lab", "#Lab2", json!({})));
        let peer = fake_irc(
            Script {
                renamed_to: Some("#Lab2"),
                ..Script::default()
            },
            false,
        )
        .await;
        run_once(&worker_ctx(&fx, peer.url.clone()), now + MIN)
            .await
            .unwrap();
        let r = row(&fx, id);
        assert_eq!(
            (r.status.as_str(), r.conv.as_str()),
            ("sent", "#lab2"),
            "{r:?}"
        );
        let lines = peer.lines();
        assert!(lines.contains(&"JOIN #Lab2".to_string()), "{lines:?}");
        assert!(lines.contains(&"PRIVMSG #Lab2 :after ingest".to_string()));
    }

    #[tokio::test]
    async fn due_message_is_delivered() {
        let fx = Fx::with_scheduled();
        seed(&fx);
        let peer = fake_irc(Script::default(), false).await;
        let ctx = worker_ctx(&fx, peer.url.clone()).with_changes(Arc::clone(&fx.state.changes));
        let now = now_ms();
        let id = queue(
            &fx,
            &Conv::channel("#lab"),
            "c2",
            "first line\nsecond line",
            now,
        );
        let later = queue(
            &fx,
            &Conv::dm("alice", "bob"),
            "",
            "not yet",
            now + 10 * MIN,
        );

        assert_eq!(run_once(&ctx, now).await.unwrap(), 0, "nothing is due yet");
        assert_eq!(peer.conns(), 0);
        let hints_before = fx.state.changes.topics_since(0).len();
        assert_eq!(run_once(&ctx, now + MIN).await.unwrap(), 1);
        let hints = fx.state.changes.topics_since(0);
        assert_eq!(
            hints.len(),
            hints_before + 1,
            "one hint per recorded outcome"
        );
        assert_eq!(
            hints.last().unwrap(),
            &("scheduled", crate::changes::Scope::account("alice"))
        );
        let r = row(&fx, id);
        assert_eq!(r.status, "sent", "{r:?}");
        assert!(r.error.is_none() && r.sent_at.is_some());
        assert_eq!(row(&fx, later).status, "pending");

        let lines = peer.lines();
        assert_eq!(
            lines[..3],
            ["CAP LS 302", "NICK alice", "USER alice 0 * :Scheduled send"]
        );
        assert!(lines.contains(&"CAP REQ :sasl message-tags".to_string()));
        assert_ticket_login(&lines);
        let join = lines.iter().position(|l| l == "JOIN #lab").expect("joined");
        let sends: Vec<_> = lines.iter().filter(|l| l.contains("PRIVMSG")).collect();
        assert_eq!(
            sends,
            [
                "@+draft/reply=c2 PRIVMSG #lab :first line",
                "@+draft/reply=c2 PRIVMSG #lab :second line"
            ]
        );
        let first_send = lines.iter().position(|l| l.contains("PRIVMSG")).unwrap();
        assert!(join < first_send, "joins before sending");
        assert!(lines.contains(&format!("PING :dsc-sched-{id}")));

        // A DM: no JOIN, no reply tag, no message-tags needed.
        let peer2 = fake_irc(
            Script {
                no_message_tags: true,
                ..Script::default()
            },
            false,
        )
        .await;
        let ctx2 = worker_ctx(&fx, peer2.url.clone());
        assert_eq!(run_once(&ctx2, now + 11 * MIN).await.unwrap(), 1);
        assert_eq!(row(&fx, later).status, "sent");
        let lines = peer2.lines();
        assert!(lines.contains(&"CAP REQ :sasl".to_string()));
        assert!(!lines.iter().any(|l| l.starts_with("JOIN")));
        assert!(lines.contains(&"PRIVMSG bob :not yet".to_string()));
        // Sent rows are not sent again.
        assert_eq!(run_once(&ctx2, now + 12 * MIN).await.unwrap(), 0);
        assert_eq!(peer2.conns(), 1);
    }

    #[tokio::test]
    async fn broadcast_replies_carry_the_tag() {
        let fx = Fx::with_scheduled();
        seed(&fx);
        let alice = fx.login("alice").await;
        let soon = clock::format_ts(now_ms() + 10 * MIN);
        let (s, b) = fx
            .send(
                "POST",
                "/v1/scheduled",
                Some(&alice),
                Some(json!({"conv": "#lab", "reply_to": "c2", "broadcast": true, "text": "wide", "send_at": soon})),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED, "{b}");
        assert_eq!(b["broadcast"], true);
        // Without a thread there is nothing to broadcast from.
        let (s, b) = fx
            .send(
                "POST",
                "/v1/scheduled",
                Some(&alice),
                Some(json!({"conv": "#lab", "broadcast": true, "text": "plain", "send_at": soon})),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED, "{b}");
        assert_eq!(b["broadcast"], false);

        let peer = fake_irc(Script::default(), false).await;
        let ctx = worker_ctx(&fx, peer.url.clone());
        assert_eq!(run_once(&ctx, now_ms() + 11 * MIN).await.unwrap(), 2);
        let lines = peer.lines();
        assert!(
            lines.contains(&"@+draft/reply=c2;+dsc/broadcast PRIVMSG #lab :wide".to_string()),
            "{lines:?}"
        );
        assert!(
            lines.contains(&"PRIVMSG #lab :plain".to_string()),
            "{lines:?}"
        );
    }

    #[tokio::test]
    async fn delivers_over_websocket() {
        let fx = Fx::with_scheduled();
        seed(&fx);
        let peer = fake_irc(Script::default(), true).await;
        let ctx = worker_ctx(&fx, peer.url.clone());
        let now = now_ms();
        let id = queue(&fx, &Conv::channel("#lab"), "", "over websocket", now);
        assert_eq!(run_once(&ctx, now + MIN).await.unwrap(), 1);
        assert_eq!(row(&fx, id).status, "sent", "{:?}", row(&fx, id));
        let lines = peer.lines();
        assert_eq!(lines[0], "WS-HANDSHAKE irc=true");
        assert!(
            lines.contains(&"WS-PONG hi".to_string()),
            "answered the ping: {lines:?}"
        );
        assert!(lines.contains(&"PRIVMSG #lab :over websocket".to_string()));
        assert_ticket_login(&lines);
    }

    #[tokio::test]
    async fn multiline_server_gets_one_batch() {
        let fx = Fx::with_scheduled();
        seed(&fx);
        let peer = fake_irc(
            Script {
                multiline: true,
                ..Script::default()
            },
            false,
        )
        .await;
        let ctx = worker_ctx(&fx, peer.url.clone());
        let now = now_ms();
        let long = "word ".repeat(100);
        let text = format!("Para one\n\nPara two  \n{}", long.trim_end());
        let id = queue(&fx, &Conv::channel("#lab"), "c2", &text, now);
        let short = queue(
            &fx,
            &Conv::dm("alice", "bob"),
            "",
            "just one line",
            now + 2 * MIN,
        );
        assert_eq!(run_once(&ctx, now + MIN).await.unwrap(), 1);
        assert_eq!(row(&fx, id).status, "sent", "{:?}", row(&fx, id));

        let lines = peer.lines();
        assert!(lines.contains(&"CAP REQ :sasl message-tags batch draft/multiline".to_string()));
        let open = lines
            .iter()
            .position(|l| *l == format!("@+draft/reply=c2 BATCH +s{id} draft/multiline #lab"))
            .expect("opening BATCH with the reply tag");
        let close = lines
            .iter()
            .position(|l| *l == format!("BATCH -s{id}"))
            .expect("closed");
        let body: Vec<&String> = lines[open + 1..close].iter().collect();
        assert_eq!(body[0], &format!("@batch=s{id} PRIVMSG #lab :Para one"));
        assert_eq!(body[1], &format!("@batch=s{id} PRIVMSG #lab :"));
        assert_eq!(body[2], &format!("@batch=s{id} PRIVMSG #lab :Para two"));
        assert!(body[4].starts_with(&format!(
            "@batch=s{id};draft/multiline-concat PRIVMSG #lab :"
        )));
        let rebuilt: String = body[3..]
            .iter()
            .map(|l| l.split_once(" :").unwrap().1)
            .collect();
        assert_eq!(rebuilt, long.trim_end(), "concat pieces rebuild the line");
        assert!(!lines
            .iter()
            .any(|l| l.starts_with("@+draft/reply=c2 PRIVMSG")));
        assert!(
            close
                < lines
                    .iter()
                    .position(|l| *l == format!("PING :dsc-sched-{id}"))
                    .unwrap()
        );

        // A single short line stays one plain PRIVMSG, without the batch caps.
        let peer2 = fake_irc(
            Script {
                multiline: true,
                ..Script::default()
            },
            false,
        )
        .await;
        assert_eq!(
            run_once(&worker_ctx(&fx, peer2.url.clone()), now + 3 * MIN)
                .await
                .unwrap(),
            1
        );
        assert_eq!(row(&fx, short).status, "sent");
        let lines = peer2.lines();
        assert!(lines.contains(&"CAP REQ :sasl".to_string()));
        assert!(lines.contains(&"PRIVMSG bob :just one line".to_string()));
        assert!(!lines.iter().any(|l| l.contains("BATCH")));
    }

    #[tokio::test]
    async fn multiline_refusals_and_fallbacks() {
        let fx = Fx::with_scheduled();
        seed(&fx);
        let now = now_ms();
        let lab = Conv::channel("#lab");
        let bob = Conv::dm("alice", "bob");

        // FAIL BATCH: the row fails with the server's reason.
        let peer = fake_irc(
            Script {
                multiline: true,
                batch_fail: true,
                ..Script::default()
            },
            false,
        )
        .await;
        let id = queue(&fx, &lab, "", "one\ntwo", now);
        run_once(&worker_ctx(&fx, peer.url.clone()), now + MIN)
            .await
            .unwrap();
        let r = row(&fx, id);
        assert_eq!(r.status, "failed");
        assert_eq!(
            r.error.as_deref(),
            Some("The IRC server refused the message: Multiline batch max-bytes exceeded")
        );
        assert!(peer
            .lines()
            .contains(&"CAP REQ :sasl message-tags batch draft/multiline".to_string()));

        // NAK for multiline: retried without it, sent the old way.
        let peer = fake_irc(
            Script {
                multiline: true,
                nak_multiline: true,
                ..Script::default()
            },
            false,
        )
        .await;
        let id = queue(&fx, &bob, "", "first\n\nsecond", now + MIN);
        run_once(&worker_ctx(&fx, peer.url.clone()), now + 2 * MIN)
            .await
            .unwrap();
        assert_eq!(row(&fx, id).status, "sent", "{:?}", row(&fx, id));
        let lines = peer.lines();
        assert!(lines.contains(&"CAP REQ :sasl".to_string()));
        let sends: Vec<_> = lines.iter().filter(|l| l.contains("PRIVMSG")).collect();
        assert_eq!(sends, ["PRIVMSG bob :first", "PRIVMSG bob :second"]);

        // No multiline and more than MAX_LINES lines: refused, nothing sent.
        let tall = "line\n".repeat(MAX_LINES + 5);
        let peer = fake_irc(Script::default(), false).await;
        let id = queue(&fx, &lab, "", &tall, now + 2 * MIN);
        run_once(&worker_ctx(&fx, peer.url.clone()), now + 3 * MIN)
            .await
            .unwrap();
        let r = row(&fx, id);
        assert_eq!(r.status, "failed");
        assert_eq!(r.error.as_deref(), Some(NO_MULTILINE));
        assert!(!peer
            .lines()
            .iter()
            .any(|l| l.contains("PRIVMSG") || l.starts_with("CAP REQ")));

        // Multiline NAK with a text the old split cannot carry.
        let peer = fake_irc(
            Script {
                multiline: true,
                nak_multiline: true,
                ..Script::default()
            },
            false,
        )
        .await;
        let id = queue(&fx, &lab, "", &tall, now + 3 * MIN);
        run_once(&worker_ctx(&fx, peer.url.clone()), now + 4 * MIN)
            .await
            .unwrap();
        let r = row(&fx, id);
        assert_eq!(r.status, "failed");
        assert_eq!(r.error.as_deref(), Some(NO_MULTILINE));
        assert!(!peer.lines().iter().any(|l| l.contains("PRIVMSG")));
    }

    #[tokio::test]
    async fn failures_are_recorded_with_a_reason() {
        let fx = Fx::with_scheduled();
        seed(&fx);
        let now = now_ms();
        let lab = Conv::channel("#lab");

        // The channel refuses the message (archived, moderated, ...).
        let peer = fake_irc(
            Script {
                privmsg_error: true,
                ..Script::default()
            },
            false,
        )
        .await;
        let id = queue(&fx, &lab, "", "refused", now);
        run_once(&worker_ctx(&fx, peer.url.clone()), now + MIN)
            .await
            .unwrap();
        let r = row(&fx, id);
        assert_eq!(r.status, "failed");
        assert_eq!(
            r.error.as_deref(),
            Some("The IRC server refused the message: Cannot send to channel")
        );

        // The daemon refuses the ticket.
        let peer = fake_irc(
            Script {
                sasl_fail: true,
                ..Script::default()
            },
            false,
        )
        .await;
        let id = queue(&fx, &lab, "", "no ticket", now);
        run_once(&worker_ctx(&fx, peer.url.clone()), now + MIN)
            .await
            .unwrap();
        let r = row(&fx, id);
        assert_eq!(r.status, "failed");
        assert!(r.error.unwrap().contains("refused the session ticket"));
        assert!(!peer.lines().iter().any(|l| l.contains("PRIVMSG")));

        // JOIN is refused.
        let peer = fake_irc(
            Script {
                join_error: true,
                ..Script::default()
            },
            false,
        )
        .await;
        let id = queue(&fx, &lab, "", "cannot join", now);
        run_once(&worker_ctx(&fx, peer.url.clone()), now + MIN)
            .await
            .unwrap();
        let r = row(&fx, id);
        assert_eq!(r.status, "failed");
        assert!(r.error.unwrap().starts_with("Could not join #lab"));
        assert!(!peer.lines().iter().any(|l| l.contains("PRIVMSG")));

        // A thread reply needs message-tags.
        let peer = fake_irc(
            Script {
                no_message_tags: true,
                ..Script::default()
            },
            false,
        )
        .await;
        let id = queue(&fx, &lab, "c2", "threaded", now);
        run_once(&worker_ctx(&fx, peer.url.clone()), now + MIN)
            .await
            .unwrap();
        assert!(row(&fx, id).error.unwrap().contains("message-tags"));

        // Nothing listens.
        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let id = queue(&fx, &lab, "", "nobody home", now);
        let url = UpstreamUrl {
            scheme: Scheme::Irc,
            host: "127.0.0.1".into(),
            port,
            path: "/".into(),
        };
        run_once(&worker_ctx(&fx, url), now + MIN).await.unwrap();
        let r = row(&fx, id);
        assert_eq!(r.status, "failed");
        assert!(r
            .error
            .unwrap()
            .starts_with("Could not reach the IRC server"));

        // Alice left #lab after scheduling: nothing is sent, nobody is contacted.
        let peer = fake_irc(Script::default(), false).await;
        let id = queue(&fx, &lab, "", "after leaving", now);
        fx.feed(rec("p1", "PART", "alice", "#lab", "", json!({})));
        run_once(&worker_ctx(&fx, peer.url.clone()), now + MIN)
            .await
            .unwrap();
        let r = row(&fx, id);
        assert_eq!(r.status, "failed");
        assert_eq!(
            r.error.as_deref(),
            Some("You are no longer a member of #lab, so it was not sent.")
        );
        assert_eq!(peer.conns(), 0);
    }

    #[tokio::test]
    async fn cancel_prevents_send() {
        let fx = Fx::with_scheduled();
        seed(&fx);
        let peer = fake_irc(Script::default(), false).await;
        let ctx = worker_ctx(&fx, peer.url.clone());
        let alice = fx.login("alice").await;
        let send_at = clock::format_ts(now_ms() + MIN);
        let (s, b) = fx
            .send(
                "POST",
                "/v1/scheduled",
                Some(&alice),
                Some(json!({"conv": "#lab", "text": "never mind", "send_at": send_at})),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED, "{b}");
        let id = b["id"].as_i64().unwrap();
        let (s, b) = fx
            .send("DELETE", &format!("/v1/scheduled/{id}"), Some(&alice), None)
            .await;
        assert_eq!(
            (s, b["status"].as_str()),
            (StatusCode::OK, Some("canceled"))
        );

        assert_eq!(run_once(&ctx, now_ms() + 2 * MIN).await.unwrap(), 0);
        assert_eq!(peer.conns(), 0, "the IRC server was never contacted");
        assert_eq!(row(&fx, id).status, "canceled");
    }

    #[tokio::test]
    async fn send_now_wakes_the_worker() {
        let fx = Fx::with_scheduled();
        seed(&fx);
        let peer = fake_irc(Script::default(), false).await;
        let sched = Arc::clone(fx.state.scheduled.as_ref().unwrap());
        let worker = spawn_worker(worker_ctx(&fx, peer.url.clone()), sched);
        let alice = fx.login("alice").await;
        let send_at = clock::format_ts(now_ms() + 60 * MIN);
        let (_, b) = fx
            .send(
                "POST",
                "/v1/scheduled",
                Some(&alice),
                Some(json!({"conv": "@bob", "text": "right away", "send_at": send_at})),
            )
            .await;
        let id = b["id"].as_i64().unwrap();
        let (s, b) = fx
            .send(
                "PATCH",
                &format!("/v1/scheduled/{id}"),
                Some(&alice),
                Some(json!({"send_now": true})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        let mut status = String::new();
        for _ in 0..200 {
            status = row(&fx, id).status;
            if status == "sent" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(status, "sent");
        assert!(peer
            .lines()
            .contains(&"PRIVMSG bob :right away".to_string()));
        worker.stop().await;
    }
}
