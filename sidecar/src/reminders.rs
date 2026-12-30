//! Reminders: personal, per-account "remind me about this" items
//! (`/v1/reminders`, see `docs/API.md`, "Reminders").
//!
//! - A reminder belongs to the account that wrote it. Every route is scoped
//!   to the bearer's account and no route takes an account name, so another
//!   account can neither see nor change one (it gets 404, as for a missing
//!   id).
//! - It has its own `text`, an optional linked message (`msgid`), a due
//!   time, and a state: `pending` (waiting), `due` (fired, not done yet), or
//!   `done`. At most [`MAX_OPEN`] are open (`pending` or `due`).
//! - The linked message is resolved for the owner on every read: when it
//!   was deleted, or the owner can no longer see its conversation, its
//!   content (text, author, conversation) is dropped and `message_gone` is
//!   set. Nothing of the message is copied into the reminder.
//! - The [`Worker`] fires a due reminder once: `pending` becomes `due` in
//!   one guarded `UPDATE`, together with its `reminder` push rows, so a
//!   restart neither loses nor repeats one. While the owner is in
//!   do-not-disturb or quiet hours, firing waits until they end
//!   ([`pause_end`]). Each firing publishes a `reminders` change for the
//!   owner.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result};
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing;
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::api::{caller, check_msgid, json_body, with_db, ApiError, ApiResult, Shared};
use crate::changes::{self, Scope};
use crate::clock;
use crate::prefs::{self, Prefs};
use crate::push::{self, now_ms, parse_ts};
use crate::store::Conv;

/// Most open (`pending` or `due`) reminders per account.
pub const MAX_OPEN: i64 = 200;
/// Longest reminder text, in characters.
pub const MAX_TEXT_CHARS: usize = 1000;
/// Furthest ahead a reminder may be due: 366 days.
pub const MAX_AHEAD_MS: i64 = 366 * 24 * 3600 * 1000;
/// Most rows `GET /v1/reminders` returns (every open one, then the most
/// recently finished).
pub const LIST_LIMIT: i64 = 400;
/// `done` reminders are deleted this long after they were finished.
pub const KEEP_DONE_MS: i64 = 30 * 24 * 3600 * 1000;
/// Reminders fired per worker pass.
pub const BATCH: usize = 50;
/// How often the worker looks for due reminders.
pub const TICK: Duration = Duration::from_secs(1);

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account TEXT NOT NULL,
    msgid TEXT NOT NULL DEFAULT '',
    conv TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL DEFAULT '',
    due_at TEXT NOT NULL,
    due_ms INTEGER NOT NULL,
    notify_ms INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'due', 'done')),
    fired_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS reminders_fire ON reminders (state, notify_ms);
CREATE INDEX IF NOT EXISTS reminders_account ON reminders (account, state);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

// ---------------------------------------------------------------- rows

/// The linked message as its reminder's owner may see it now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Linked {
    pub msgid: String,
    /// `#channel` or `@peer`, as the owner sees it.
    pub conv: String,
    /// The author's account (or nick when the log had none).
    pub from: String,
    pub text: String,
    pub ts: String,
    /// The thread root when the message is a reply.
    pub reply_to: Option<String>,
}

/// One reminder, as its owner sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Reminder {
    pub id: i64,
    pub text: String,
    /// RFC 3339 UTC.
    pub due_at: String,
    /// `pending`, `due`, or `done`.
    pub state: String,
    /// The linked message, or `null` (none, or no longer visible).
    pub msgid: Option<String>,
    /// Its conversation, `null` with `message_gone`.
    pub conv: Option<String>,
    pub message: Option<Linked>,
    /// A message was linked, but it was deleted or is no longer visible.
    pub message_gone: bool,
    /// Past its due time but waiting for do-not-disturb or quiet hours to end.
    pub held: bool,
    pub fired_at: Option<String>,
    pub completed_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Why a request was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    NotFound,
    /// The linked message is missing, deleted, or invisible to the caller.
    BadMessage,
    /// Neither text nor a message.
    Empty,
    TooLong,
    Control,
    Past,
    TooFar,
    /// [`MAX_OPEN`] reminders are already open.
    Full,
    /// Reopening needs a new due time.
    NeedTime,
}

impl Refused {
    pub fn api(self) -> ApiError {
        match self {
            Refused::NotFound => ApiError::new(StatusCode::NOT_FOUND, "unknown reminder"),
            Refused::BadMessage => ApiError::new(StatusCode::NOT_FOUND, "unknown message"),
            Refused::Empty => ApiError::bad_request("a reminder needs text or a msgid"),
            Refused::TooLong => ApiError::bad_request("text is longer than 1000 characters"),
            Refused::Control => ApiError::bad_request("text has control characters"),
            Refused::Past => ApiError::bad_request("due_at must be in the future"),
            Refused::TooFar => ApiError::bad_request("due_at is more than 366 days ahead"),
            Refused::Full => ApiError::new(
                StatusCode::CONFLICT,
                "too many open reminders (at most 200)",
            ),
            Refused::NeedTime => ApiError::bad_request("pick a new due_at to reopen a reminder"),
        }
    }
}

const COLS: &str = "id, account, msgid, conv, text, due_at, due_ms, notify_ms, state, fired_at, \
                    completed_at, created_at, updated_at";

#[derive(Debug, Clone)]
struct Row {
    id: i64,
    account: String,
    msgid: String,
    conv: String,
    text: String,
    due_at: String,
    due_ms: i64,
    notify_ms: i64,
    state: String,
    fired_at: Option<String>,
    completed_at: Option<String>,
    created_at: String,
    updated_at: String,
}

fn read_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Row> {
    Ok(Row {
        id: r.get(0)?,
        account: r.get(1)?,
        msgid: r.get(2)?,
        conv: r.get(3)?,
        text: r.get(4)?,
        due_at: r.get(5)?,
        due_ms: r.get(6)?,
        notify_ms: r.get(7)?,
        state: r.get(8)?,
        fired_at: r.get(9)?,
        completed_at: r.get(10)?,
        created_at: r.get(11)?,
        updated_at: r.get(12)?,
    })
}

/// `msgid` if it exists, is not deleted, and `me` can see it now.
pub fn linked(conn: &Connection, me: &str, msgid: &str) -> Result<Option<(Conv, Linked)>> {
    if msgid.is_empty() {
        return Ok(None);
    }
    type Found = (
        String,
        Option<String>,
        String,
        String,
        String,
        Option<String>,
        bool,
    );
    let found: Option<Found> = conn
        .query_row(
            "SELECT conv, account, prefix, text, ts, reply_to, deleted FROM messages
              WHERE msgid = ?1",
            params![msgid],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )
        .optional()?;
    let Some((key, account, prefix, text, ts, reply_to, deleted)) = found else {
        return Ok(None);
    };
    let Some(conv) = Conv::from_key(&key) else {
        return Ok(None);
    };
    if deleted || !conv.visible_to(conn, me)? {
        return Ok(None);
    }
    let from = account
        .filter(|a| !a.is_empty())
        .unwrap_or_else(|| prefix.split('!').next().unwrap_or_default().to_string());
    let link = Linked {
        msgid: msgid.to_string(),
        conv: conv.label(me),
        from,
        text,
        ts,
        reply_to,
    };
    Ok(Some((conv, link)))
}

fn view(conn: &Connection, row: Row, now: i64) -> Result<Reminder> {
    let link = linked(conn, &row.account, &row.msgid)?.map(|(_, l)| l);
    let has_msg = !row.msgid.is_empty();
    let gone = has_msg && link.is_none();
    Ok(Reminder {
        id: row.id,
        text: row.text,
        due_at: row.due_at,
        held: row.state == "pending" && row.due_ms <= now && row.notify_ms > row.due_ms,
        state: row.state,
        msgid: (has_msg && !gone).then_some(row.msgid),
        conv: link.as_ref().map(|l| l.conv.clone()),
        message: link,
        message_gone: gone,
        fired_at: row.fired_at,
        completed_at: row.completed_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
    })
}

fn own_row(conn: &Connection, me: &str, id: i64) -> Result<Option<Row>> {
    Ok(conn
        .query_row(
            &format!("SELECT {COLS} FROM reminders WHERE id = ?1 AND account = ?2"),
            params![id, me.to_ascii_lowercase()],
            read_row,
        )
        .optional()?)
}

/// `me`'s reminder `id`.
pub fn get(conn: &Connection, me: &str, id: i64, now: i64) -> Result<Option<Reminder>> {
    own_row(conn, me, id)?
        .map(|r| view(conn, r, now))
        .transpose()
}

fn open_count(conn: &Connection, me_key: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM reminders WHERE account = ?1 AND state <> 'done'",
        params![me_key],
        |r| r.get(0),
    )?)
}

/// Trimmed text, or why it is refused.
pub fn check_text(text: &str) -> std::result::Result<String, Refused> {
    let t = text.trim();
    if t.chars().count() > MAX_TEXT_CHARS {
        return Err(Refused::TooLong);
    }
    if t.chars().any(char::is_control) {
        return Err(Refused::Control);
    }
    Ok(t.to_string())
}

/// A due time must be after `now` (any amount) and within [`MAX_AHEAD_MS`].
pub fn check_time(due_ms: i64, now: i64) -> std::result::Result<(), Refused> {
    if due_ms <= now {
        return Err(Refused::Past);
    }
    if due_ms - now > MAX_AHEAD_MS {
        return Err(Refused::TooFar);
    }
    Ok(())
}

/// Create a reminder for `me` due at `due_ms`, about `msgid` (may be empty)
/// and/or with `text`.
pub fn create(
    conn: &Connection,
    me: &str,
    text: &str,
    msgid: &str,
    due_ms: i64,
    now: i64,
) -> Result<std::result::Result<Reminder, Refused>> {
    let text = match check_text(text) {
        Ok(t) => t,
        Err(r) => return Ok(Err(r)),
    };
    if text.is_empty() && msgid.is_empty() {
        return Ok(Err(Refused::Empty));
    }
    if let Err(r) = check_time(due_ms, now) {
        return Ok(Err(r));
    }
    let conv = if msgid.is_empty() {
        String::new()
    } else {
        match linked(conn, me, msgid)? {
            Some((conv, _)) => conv.key(),
            None => return Ok(Err(Refused::BadMessage)),
        }
    };
    let me_key = me.to_ascii_lowercase();
    if open_count(conn, &me_key)? >= MAX_OPEN {
        return Ok(Err(Refused::Full));
    }
    let ts = clock::format_ts(now);
    conn.execute(
        "INSERT INTO reminders
             (account, msgid, conv, text, due_at, due_ms, notify_ms, state, created_at,
              updated_at, updated_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, 'pending', ?7, ?7, ?8)",
        params![
            me_key,
            msgid,
            conv,
            text,
            clock::format_ts(due_ms),
            due_ms,
            ts,
            now
        ],
    )?;
    let id = conn.last_insert_rowid();
    get(conn, me, id, now)?.map(Ok).context("reminder vanished")
}

/// Which reminders [`list`] returns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Filter {
    All,
    /// `pending` and `due`.
    Open,
    State(&'static str),
}

/// `me`'s reminders: `due` ones first (most recently fired first), then
/// `pending` (soonest first), then `done` (most recently finished first).
pub fn list(conn: &Connection, me: &str, filter: Filter, now: i64) -> Result<Vec<Reminder>> {
    let (cond, state): (&str, Option<&str>) = match filter {
        Filter::All => ("1", None),
        Filter::Open => ("state <> 'done'", None),
        Filter::State(s) => ("1", Some(s)),
    };
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLS} FROM reminders
          WHERE account = ?1 AND {cond} AND (?2 IS NULL OR ?2 = state)
          ORDER BY CASE state WHEN 'due' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                   CASE state WHEN 'pending' THEN due_ms ELSE -updated_ms END,
                   id DESC
          LIMIT ?3"
    ))?;
    let rows = stmt
        .query_map(
            params![me.to_ascii_lowercase(), state, LIST_LIMIT],
            read_row,
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter().map(|r| view(conn, r, now)).collect()
}

/// How many of `me`'s reminders are `due`.
pub fn due_count(conn: &Connection, me: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM reminders WHERE account = ?1 AND state = 'due'",
        params![me.to_ascii_lowercase()],
        |r| r.get(0),
    )?)
}

/// A change to one reminder.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Patch {
    pub text: Option<String>,
    /// Reschedule: back to `pending` at this time (reopens a `done` one).
    pub due_ms: Option<i64>,
    /// `true`: mark `done`; `false`: reopen (needs `due_ms`).
    pub done: Option<bool>,
}

/// Edit, reschedule, complete, or reopen `me`'s reminder `id`.
pub fn update(
    conn: &Connection,
    me: &str,
    id: i64,
    patch: &Patch,
    now: i64,
) -> Result<std::result::Result<Reminder, Refused>> {
    let Some(row) = own_row(conn, me, id)? else {
        return Ok(Err(Refused::NotFound));
    };
    let text = match patch.text.as_deref().map(check_text) {
        Some(Ok(t)) => t,
        Some(Err(r)) => return Ok(Err(r)),
        None => row.text.clone(),
    };
    if text.is_empty() && row.msgid.is_empty() {
        return Ok(Err(Refused::Empty));
    }
    let ts = clock::format_ts(now);
    let me_key = me.to_ascii_lowercase();
    if patch.done == Some(true) {
        conn.execute(
            "UPDATE reminders SET text = ?1, state = 'done', completed_at = ?2, updated_at = ?2,
                    updated_ms = ?3
              WHERE id = ?4 AND account = ?5",
            params![text, ts, now, id, me_key],
        )?;
    } else if let Some(due_ms) = patch.due_ms {
        if let Err(r) = check_time(due_ms, now) {
            return Ok(Err(r));
        }
        if row.state == "done" && open_count(conn, &me_key)? >= MAX_OPEN {
            return Ok(Err(Refused::Full));
        }
        conn.execute(
            "UPDATE reminders SET text = ?1, state = 'pending', due_at = ?2, due_ms = ?3,
                    notify_ms = ?3, fired_at = NULL, completed_at = NULL, updated_at = ?4,
                    updated_ms = ?5
              WHERE id = ?6 AND account = ?7",
            params![text, clock::format_ts(due_ms), due_ms, ts, now, id, me_key],
        )?;
    } else if patch.done == Some(false) && row.state == "done" {
        return Ok(Err(Refused::NeedTime));
    } else {
        conn.execute(
            "UPDATE reminders SET text = ?1, updated_at = ?2, updated_ms = ?3
              WHERE id = ?4 AND account = ?5",
            params![text, ts, now, id, me_key],
        )?;
    }
    Ok(get(conn, me, id, now)?.ok_or(Refused::NotFound))
}

/// Delete `me`'s reminder `id`. False when there is none.
pub fn remove(conn: &Connection, me: &str, id: i64) -> Result<bool> {
    let n = conn.execute(
        "DELETE FROM reminders WHERE id = ?1 AND account = ?2",
        params![id, me.to_ascii_lowercase()],
    )?;
    Ok(n == 1)
}

/// Delete `done` reminders finished more than [`KEEP_DONE_MS`] ago.
pub fn prune(conn: &Connection, now: i64) -> Result<usize> {
    Ok(conn.execute(
        "DELETE FROM reminders WHERE state = 'done' AND updated_ms < ?1",
        params![now - KEEP_DONE_MS],
    )?)
}

// ---------------------------------------------------------------- firing

/// When do-not-disturb and quiet hours both end, if either is on at `now`.
/// `None` when nothing holds a reminder back now.
pub fn pause_end(p: &Prefs, now: i64) -> Option<i64> {
    if !p.paused(now) {
        return None;
    }
    let mut t = now;
    // DND can end inside quiet hours and the other way round; a few steps
    // settle it (each step moves strictly forward).
    for _ in 0..4 {
        if p.dnd_on(t) {
            if let Some(until) = p.dnd_until.as_deref().and_then(parse_ts) {
                t = t.max(until);
            }
        }
        if p.quiet_on(t) {
            t = quiet_end_after(p, t);
        }
        if !p.paused(t) {
            break;
        }
    }
    Some(t)
}

/// The first instant at or after `t` outside the quiet window `t` is in.
fn quiet_end_after(p: &Prefs, t: i64) -> i64 {
    let Some(end) = p.quiet_end.as_deref().and_then(prefs::parse_hhmm) else {
        return t;
    };
    let offset = i64::from(p.quiet_tz.as_deref().and_then(prefs::parse_tz).unwrap_or(0));
    let local = t + offset * 60_000;
    let minute = local.div_euclid(60_000).rem_euclid(1440);
    let mut delta = (i64::from(end) - minute).rem_euclid(1440);
    if delta == 0 {
        delta = 1440;
    }
    t - local.rem_euclid(60_000) + delta * 60_000
}

/// What one pass of the worker did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Fired {
    /// Accounts with a reminder that became `due` (one entry per reminder).
    pub accounts: Vec<String>,
    /// Reminders held back by do-not-disturb or quiet hours.
    pub held: usize,
    /// Rows looked at (a full [`BATCH`] means: run again).
    pub seen: usize,
}

/// Fire what is due at `now`: `pending` → `due` once, with its push rows
/// (when `push_on` and the owner's `desktop_mode` is not `none`). A
/// reminder whose owner is paused waits until the pause ends.
pub fn fire_due(conn: &Connection, now: i64, push_on: bool) -> Result<Fired> {
    let rows: Vec<(i64, String)> = {
        let mut stmt = conn.prepare(
            "SELECT id, account FROM reminders
              WHERE state = 'pending' AND notify_ms <= ?1
              ORDER BY notify_ms, id LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![now, BATCH as i64], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let mut out = Fired {
        seen: rows.len(),
        ..Fired::default()
    };
    for (id, account) in rows {
        let p = prefs::get_prefs(conn, &account)?;
        if let Some(until) = pause_end(&p, now) {
            conn.execute(
                "UPDATE reminders SET notify_ms = ?1
                  WHERE id = ?2 AND state = 'pending' AND notify_ms <= ?3",
                params![until.max(now + 1), id, now],
            )?;
            out.held += 1;
            continue;
        }
        let tx = conn.unchecked_transaction()?;
        // Guarded: a reminder rescheduled or completed since the SELECT is left alone.
        let n = tx.execute(
            "UPDATE reminders SET state = 'due', fired_at = ?1, updated_ms = ?3
              WHERE id = ?2 AND state = 'pending' AND notify_ms <= ?3",
            params![clock::format_ts(now), id, now],
        )?;
        if n == 1 && push_on && p.desktop_mode != "none" {
            push::queue_reminder(&tx, &account, id, &format!("reminder:{id}:{now}"), now)?;
        }
        tx.commit()?;
        if n == 1 {
            out.accounts.push(account);
        }
    }
    Ok(out)
}

/// The push payload for `account`'s reminder `id`, built at delivery
/// time; `None` when it is gone or no longer `due` (completed meanwhile).
/// The text (the reminder's, else the linked message's) goes in only with
/// `preview`; a linked message that is gone leaves no trace.
pub fn push_payload(
    conn: &Connection,
    account: &str,
    id: i64,
    preview: bool,
) -> Result<Option<Value>> {
    let Some(r) = get(conn, account, id, now_ms())? else {
        return Ok(None);
    };
    if r.state != "due" {
        return Ok(None);
    }
    let mut v = json!({
        "v": 1,
        "kind": push::KIND_REMINDER,
        "reminder": r.id,
        "conv": r.conv.clone().unwrap_or_default(),
        "from": "",
        "msgid": r.msgid.clone().unwrap_or_default(),
        "ts": r.fired_at.clone().unwrap_or(r.due_at.clone()),
    });
    if let Some(root) = r.message.as_ref().and_then(|m| m.reply_to.clone()) {
        v["root"] = Value::from(root);
    }
    if preview {
        let text = if r.text.is_empty() {
            r.message
                .as_ref()
                .map(|m| m.text.clone())
                // An encrypted message's envelope is never a preview.
                .filter(|t| !crate::e2ee::looks_encrypted(t))
                .unwrap_or_default()
        } else {
            r.text.clone()
        };
        if !text.is_empty() {
            v["body"] = Value::from(push::preview_text(&text));
        }
    }
    Ok(Some(v))
}

/// One worker pass: prune, fire, publish a `reminders` change per owner.
pub fn run_once(
    conn: &Connection,
    hub: Option<&changes::Hub>,
    push_on: bool,
    now: i64,
) -> Result<Fired> {
    prune(conn, now)?;
    let fired = fire_due(conn, now, push_on)?;
    if let Some(hub) = hub {
        let mut told: Vec<&str> = Vec::new();
        for a in &fired.accounts {
            if !told.contains(&a.as_str()) {
                told.push(a);
                hub.publish(changes::topic::REMINDERS, Scope::account(a));
            }
        }
    }
    Ok(fired)
}

/// The background firing task. Stop it with [`Worker::stop`].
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

/// Fire due reminders every [`TICK`] with its own connection. `push_on`:
/// Web Push is configured, so firing also queues `reminder` pushes.
pub fn spawn_worker(conn: Connection, hub: Arc<changes::Hub>, push_on: bool) -> Worker {
    let conn = Arc::new(Mutex::new(conn));
    let (tx, mut rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        loop {
            loop {
                let c = Arc::clone(&conn);
                let h = Arc::clone(&hub);
                let pass = tokio::task::spawn_blocking(move || {
                    let c = c.lock().unwrap_or_else(|e| e.into_inner());
                    run_once(&c, Some(h.as_ref()), push_on, now_ms())
                })
                .await;
                match pass {
                    Ok(Ok(f)) if f.seen == BATCH => continue,
                    Ok(Ok(_)) => break,
                    Ok(Err(e)) => {
                        tracing::warn!(error = %e, "reminder pass failed");
                        break;
                    }
                    Err(e) => {
                        tracing::warn!(error = %e, "reminder pass panicked");
                        break;
                    }
                }
            }
            tokio::select! {
                _ = &mut rx => break,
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
            "/v1/reminders",
            routing::get(list_route)
                .post(create_route)
                .layer(axum::extract::DefaultBodyLimit::max(16 * 1024)),
        )
        .route(
            "/v1/reminders/{id}",
            routing::patch(patch_route)
                .delete(delete_route)
                .layer(axum::extract::DefaultBodyLimit::max(16 * 1024)),
        )
}

fn parse_id(raw: &str) -> ApiResult<i64> {
    match raw.parse::<i64>() {
        Ok(n) if n > 0 => Ok(n),
        _ => Err(Refused::NotFound.api()),
    }
}

fn parse_due(raw: &str) -> ApiResult<i64> {
    crate::scheduled::parse_send_at(raw).ok_or(ApiError::bad_request(
        "due_at must be an RFC 3339 time such as 2026-12-29T15:00:00Z",
    ))
}

#[derive(Deserialize)]
struct ListQuery {
    state: Option<String>,
}

async fn list_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let filter = match q.state.as_deref().filter(|s| !s.is_empty()) {
        None => Filter::All,
        Some("open") => Filter::Open,
        Some("pending") => Filter::State("pending"),
        Some("due") => Filter::State("due"),
        Some("done") => Filter::State("done"),
        Some(_) => {
            return Err(ApiError::bad_request(
                "state must be open, pending, due, or done",
            ))
        }
    };
    let now = now_ms();
    let (rows, due) = with_db(&st, move |c| {
        Ok((list(c, &me, filter, now)?, due_count(c, &me)?))
    })
    .await?;
    Ok(Json(json!({
        "reminders": rows,
        "due_count": due,
        "max_open": MAX_OPEN,
    })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewBody {
    #[serde(default)]
    text: String,
    msgid: Option<String>,
    due_at: Option<String>,
}

async fn create_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Response> {
    let me = caller(&st, &headers)?;
    let body: NewBody = json_body(&body)?;
    let msgid = match body.msgid.as_deref().filter(|s| !s.is_empty()) {
        Some(id) => {
            check_msgid(id)?;
            id.to_string()
        }
        None => String::new(),
    };
    let due = parse_due(
        body.due_at
            .as_deref()
            .ok_or(ApiError::bad_request("missing due_at"))?,
    )?;
    let text = body.text;
    let now = now_ms();
    let out = with_db(&st, move |c| create(c, &me, &text, &msgid, due, now)).await?;
    let row = out.map_err(Refused::api)?;
    Ok((StatusCode::CREATED, Json(json!(row))).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PatchBody {
    text: Option<String>,
    due_at: Option<String>,
    state: Option<String>,
}

async fn patch_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let id = parse_id(&id)?;
    let body: PatchBody = json_body(&body)?;
    let done = match body.state.as_deref() {
        None => None,
        Some("done") => Some(true),
        Some("pending") => Some(false),
        Some(_) => return Err(ApiError::bad_request("state must be done or pending")),
    };
    let due_ms = match body.due_at.as_deref().filter(|s| !s.is_empty()) {
        Some(raw) => Some(parse_due(raw)?),
        None => None,
    };
    if done == Some(true) && due_ms.is_some() {
        return Err(ApiError::bad_request(
            "send either state done or a new due_at",
        ));
    }
    let patch = Patch {
        text: body.text,
        due_ms,
        done,
    };
    let now = now_ms();
    let out = with_db(&st, move |c| update(c, &me, id, &patch, now)).await?;
    Ok(Json(json!(out.map_err(Refused::api)?)))
}

async fn delete_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    let id = parse_id(&id)?;
    if with_db(&st, move |c| remove(c, &me, id)).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(Refused::NotFound.api())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};

    const MIN: i64 = 60_000;

    /// alice and bob in #lab with message m1 by bob; d1 a DM bob → alice.
    fn seed(fx: &Fx) {
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec("m1", "PRIVMSG", "bob", "#lab", "ship it?", json!({})));
        fx.feed(rec(
            "r1",
            "PRIVMSG",
            "bob",
            "#lab",
            "in thread",
            json!({"+draft/reply": "m1"}),
        ));
        fx.feed(rec("d1", "PRIVMSG", "bob", "alice", "psst", json!({})));
        fx.feed(rec(
            "s1",
            "PRIVMSG",
            "carol",
            "#side",
            "elsewhere",
            json!({}),
        ));
    }

    fn db(fx: &Fx) -> std::sync::MutexGuard<'_, Connection> {
        fx.state.db.lock().unwrap()
    }

    #[test]
    fn create_checks_input_and_links_messages() {
        let fx = Fx::new();
        seed(&fx);
        let now = 1_000_000_000_000;
        let c = db(&fx);
        let r = create(&c, "Alice", "  call the vendor ", "", now + 5_000, now)
            .unwrap()
            .unwrap();
        assert_eq!(r.text, "call the vendor");
        assert_eq!(r.state, "pending");
        assert_eq!(
            (r.msgid.as_deref(), r.conv.as_deref(), r.message_gone),
            (None, None, false)
        );
        assert_eq!(
            r.due_at,
            clock::format_ts(now + 5_000),
            "a few seconds ahead is fine"
        );
        assert!(!r.held && r.fired_at.is_none() && r.completed_at.is_none());

        let m = create(&c, "alice", "", "m1", now + MIN, now)
            .unwrap()
            .unwrap();
        assert_eq!(m.msgid.as_deref(), Some("m1"));
        assert_eq!(m.conv.as_deref(), Some("#lab"));
        let msg = m.message.clone().unwrap();
        assert_eq!((msg.from.as_str(), msg.text.as_str()), ("bob", "ship it?"));
        let r1 = create(&c, "alice", "", "r1", now + MIN, now)
            .unwrap()
            .unwrap();
        assert_eq!(r1.message.unwrap().reply_to.as_deref(), Some("m1"));
        let dm = create(&c, "alice", "", "d1", now + MIN, now)
            .unwrap()
            .unwrap();
        assert_eq!(dm.conv.as_deref(), Some("@bob"));

        let bad = |text: &str, msgid: &str, due: i64| {
            create(&c, "alice", text, msgid, due, now)
                .unwrap()
                .unwrap_err()
        };
        assert_eq!(bad("  ", "", now + MIN), Refused::Empty);
        assert_eq!(bad("x", "", now), Refused::Past);
        assert_eq!(bad("x", "", now + MAX_AHEAD_MS + 1), Refused::TooFar);
        assert_eq!(
            bad(&"y".repeat(MAX_TEXT_CHARS + 1), "", now + MIN),
            Refused::TooLong
        );
        assert_eq!(bad("a\u{7}b", "", now + MIN), Refused::Control);
        assert_eq!(
            bad("", "s1", now + MIN),
            Refused::BadMessage,
            "not a member of #side"
        );
        assert_eq!(bad("", "nope", now + MIN), Refused::BadMessage);
        assert!(
            get(&c, "bob", r.id, now).unwrap().is_none(),
            "private to alice"
        );
        for e in [
            Refused::NotFound,
            Refused::BadMessage,
            Refused::Empty,
            Refused::TooLong,
            Refused::Control,
            Refused::Past,
            Refused::TooFar,
            Refused::Full,
            Refused::NeedTime,
        ] {
            assert!(e.api().status.is_client_error());
        }
    }

    #[test]
    fn open_reminders_are_capped() {
        let fx = Fx::new();
        let now = 1_000_000_000_000;
        let c = db(&fx);
        for i in 0..MAX_OPEN {
            create(&c, "alice", &format!("r{i}"), "", now + MIN + i, now)
                .unwrap()
                .unwrap();
        }
        assert_eq!(
            create(&c, "alice", "one more", "", now + MIN, now).unwrap(),
            Err(Refused::Full)
        );
        assert!(
            create(&c, "bob", "bob's", "", now + MIN, now)
                .unwrap()
                .is_ok(),
            "per account"
        );
        // Completing one frees a slot; reopening it needs one again.
        let first = list(&c, "alice", Filter::Open, now).unwrap()[0].id;
        let done = Patch {
            done: Some(true),
            ..Patch::default()
        };
        update(&c, "alice", first, &done, now).unwrap().unwrap();
        let extra = create(&c, "alice", "fits", "", now + MIN, now)
            .unwrap()
            .unwrap();
        let reopen = Patch {
            due_ms: Some(now + MIN),
            ..Patch::default()
        };
        assert_eq!(
            update(&c, "alice", first, &reopen, now).unwrap(),
            Err(Refused::Full)
        );
        assert!(remove(&c, "alice", extra.id).unwrap());
        assert_eq!(
            update(&c, "alice", first, &reopen, now)
                .unwrap()
                .unwrap()
                .state,
            "pending"
        );
    }

    #[test]
    fn update_list_and_remove() {
        let fx = Fx::new();
        seed(&fx);
        let now = 1_000_000_000_000;
        let c = db(&fx);
        let a = create(&c, "alice", "a", "", now + 3 * MIN, now)
            .unwrap()
            .unwrap();
        let b = create(&c, "alice", "", "m1", now + MIN, now)
            .unwrap()
            .unwrap();
        let d = create(&c, "alice", "d", "", now + 2 * MIN, now)
            .unwrap()
            .unwrap();
        let ids = |f: Filter| -> Vec<i64> {
            list(&c, "alice", f, now)
                .unwrap()
                .iter()
                .map(|r| r.id)
                .collect()
        };
        assert_eq!(
            ids(Filter::All),
            [b.id, d.id, a.id],
            "pending: soonest first"
        );

        let p = |patch: Patch, id: i64, at: i64| update(&c, "alice", id, &patch, at).unwrap();
        // Text only.
        let r = p(
            Patch {
                text: Some(" renamed ".into()),
                ..Patch::default()
            },
            a.id,
            now + 1,
        )
        .unwrap();
        assert_eq!((r.text.as_str(), r.state.as_str()), ("renamed", "pending"));
        // A message reminder may lose its text; a plain one may not.
        assert!(p(
            Patch {
                text: Some(String::new()),
                ..Patch::default()
            },
            b.id,
            now
        )
        .is_ok());
        assert_eq!(
            p(
                Patch {
                    text: Some(" ".into()),
                    ..Patch::default()
                },
                a.id,
                now
            ),
            Err(Refused::Empty)
        );
        assert_eq!(
            p(
                Patch {
                    text: Some("\u{1}".into()),
                    ..Patch::default()
                },
                a.id,
                now
            ),
            Err(Refused::Control)
        );
        // Done, then reopen with and without a time.
        let r = p(
            Patch {
                done: Some(true),
                ..Patch::default()
            },
            d.id,
            now + 2,
        )
        .unwrap();
        assert_eq!(r.state, "done");
        assert!(r.completed_at.is_some());
        assert_eq!(
            p(
                Patch {
                    done: Some(false),
                    ..Patch::default()
                },
                d.id,
                now
            ),
            Err(Refused::NeedTime)
        );
        assert_eq!(
            p(
                Patch {
                    due_ms: Some(now - 1),
                    ..Patch::default()
                },
                d.id,
                now
            ),
            Err(Refused::Past)
        );
        assert_eq!(ids(Filter::Open), [b.id, a.id]);
        assert_eq!(ids(Filter::State("done")), [d.id]);
        let r = p(
            Patch {
                due_ms: Some(now + 10 * MIN),
                done: Some(false),
                ..Patch::default()
            },
            d.id,
            now,
        )
        .unwrap();
        assert_eq!(
            (r.state.as_str(), r.completed_at.as_deref()),
            ("pending", None)
        );
        assert_eq!(r.due_at, clock::format_ts(now + 10 * MIN));
        // Somebody else's id, and a missing one.
        assert_eq!(
            update(&c, "bob", a.id, &Patch::default(), now).unwrap(),
            Err(Refused::NotFound)
        );
        assert!(!remove(&c, "bob", a.id).unwrap());
        assert!(remove(&c, "alice", a.id).unwrap());
        assert!(!remove(&c, "alice", a.id).unwrap());
        assert_eq!(due_count(&c, "alice").unwrap(), 0);
    }

    #[test]
    fn deleted_or_hidden_messages_drop_their_content() {
        let fx = Fx::new();
        seed(&fx);
        let now = push::now_ms();
        let (m, d) = {
            let c = db(&fx);
            let m = create(&c, "alice", "", "m1", now + MIN, now)
                .unwrap()
                .unwrap();
            let d = create(&c, "alice", "about this", "d1", now + MIN, now)
                .unwrap()
                .unwrap();
            (m, d)
        };
        fx.feed(rec(
            "x1",
            "TAGMSG",
            "bob",
            "alice",
            "",
            json!({"+dsc/delete": "d1"}),
        ));
        fx.feed(rec("p1", "PART", "alice", "#lab", "", json!({})));
        let c = db(&fx);
        for id in [m.id, d.id] {
            let r = get(&c, "alice", id, now).unwrap().unwrap();
            assert!(r.message_gone, "{r:?}");
            assert_eq!((r.msgid, r.conv, r.message), (None, None, None));
        }
        assert_eq!(
            get(&c, "alice", d.id, now).unwrap().unwrap().text,
            "about this"
        );
        assert!(linked(&c, "alice", "").unwrap().is_none());
    }

    #[test]
    fn pause_end_covers_dnd_and_quiet_hours() {
        let day = 1_000_000_000_000 - 1_000_000_000_000 % 86_400_000; // 00:00 UTC
        let at = |h: i64, m: i64| day + (h * 60 + m) * MIN;
        let mut p = Prefs::default();
        assert_eq!(pause_end(&p, at(12, 0)), None);
        p.dnd_until = Some(clock::format_ts(at(13, 30)));
        assert_eq!(pause_end(&p, at(12, 0)), Some(at(13, 30)));
        assert_eq!(pause_end(&p, at(14, 0)), None, "DND over");
        // Quiet hours 22:00-07:00 UTC wrap past midnight.
        p.dnd_until = None;
        p.quiet_start = Some("22:00".into());
        p.quiet_end = Some("07:00".into());
        assert_eq!(pause_end(&p, at(23, 15) + 1234), Some(at(31, 0)));
        assert_eq!(pause_end(&p, at(3, 0)), Some(at(7, 0)));
        assert_eq!(pause_end(&p, at(7, 0)), None, "end is exclusive");
        // DND ends inside quiet hours: wait for both.
        let q = Prefs {
            dnd_until: Some(clock::format_ts(at(23, 0))),
            ..p.clone()
        };
        assert_eq!(pause_end(&q, at(20, 0)), Some(at(31, 0)));
        // A +02:00 offset: 22:00-07:00 local is 20:00-05:00 UTC.
        let mut z = Prefs {
            quiet_start: Some("22:00".into()),
            quiet_end: Some("07:00".into()),
            quiet_tz: Some("+02:00".into()),
            ..Prefs::default()
        };
        assert_eq!(pause_end(&z, at(21, 0)), Some(at(29, 0)));
        // Unreadable end: no window, nothing held.
        z.quiet_end = Some("bad".into());
        assert_eq!(pause_end(&z, at(21, 0)), None);
        assert_eq!(quiet_end_after(&z, 5), 5);
    }

    #[test]
    fn worker_fires_once_and_honors_dnd() {
        let fx = Fx::new();
        seed(&fx);
        let hub = changes::Hub::new();
        let now = push::now_ms();
        let c = db(&fx);
        let a = create(&c, "alice", "standup", "", now + 1000, now)
            .unwrap()
            .unwrap();
        let b = create(&c, "bob", "lunch", "", now + 1000, now)
            .unwrap()
            .unwrap();
        let later = create(&c, "alice", "later", "", now + 10 * MIN, now)
            .unwrap()
            .unwrap();
        // bob is in do-not-disturb for another 5 minutes.
        prefs::put_prefs(
            &c,
            "bob",
            &Prefs {
                dnd_until: Some(clock::format_ts(now + 5 * MIN)),
                ..Prefs::default()
            },
        )
        .unwrap();

        let f = run_once(&c, Some(&hub), false, now).unwrap();
        assert_eq!(f, Fired::default(), "nothing due yet");
        let f = run_once(&c, Some(&hub), false, now + 2000).unwrap();
        assert_eq!(
            (f.accounts.clone(), f.held, f.seen),
            (vec!["alice".to_string()], 1, 2)
        );
        assert_eq!(
            hub.topics_since(0),
            vec![("reminders", Scope::account("alice"))]
        );
        let r = get(&c, "alice", a.id, now + 2000).unwrap().unwrap();
        assert_eq!(r.state, "due");
        assert_eq!(r.fired_at, Some(clock::format_ts(now + 2000)));
        let held = get(&c, "bob", b.id, now + 2000).unwrap().unwrap();
        assert_eq!(held.state, "pending");
        assert!(held.held, "past due, waiting for DND to end");
        assert_eq!(due_count(&c, "alice").unwrap(), 1);
        assert_eq!(
            list(&c, "alice", Filter::All, now).unwrap()[0].id,
            a.id,
            "due first"
        );

        // Fires once: nothing again, even much later.
        let f = run_once(&c, Some(&hub), false, now + 3000).unwrap();
        assert!(
            f.accounts.is_empty() && f.seen == 0,
            "bob waits without being looked at: {f:?}"
        );
        // DND over: bob's fires.
        let f = run_once(&c, None, false, now + 5 * MIN).unwrap();
        assert_eq!(f.accounts, ["bob"]);
        assert_eq!(get(&c, "bob", b.id, now).unwrap().unwrap().state, "due");
        // Rescheduling a fired one makes it pending again; it fires again.
        let r = update(
            &c,
            "alice",
            a.id,
            &Patch {
                due_ms: Some(now + 6 * MIN),
                ..Patch::default()
            },
            now + 5 * MIN,
        )
        .unwrap()
        .unwrap();
        assert_eq!((r.state.as_str(), r.fired_at.as_deref()), ("pending", None));
        let f = run_once(&c, None, false, now + 10 * MIN).unwrap();
        assert_eq!(f.accounts, ["alice", "alice"], "{f:?}");
        assert_eq!(
            get(&c, "alice", later.id, now).unwrap().unwrap().state,
            "due"
        );
    }

    #[test]
    fn done_reminders_are_pruned() {
        let fx = Fx::new();
        let now = 1_000_000_000_000;
        let c = db(&fx);
        let a = create(&c, "alice", "old", "", now + MIN, now)
            .unwrap()
            .unwrap();
        let b = create(&c, "alice", "open", "", now + MIN, now)
            .unwrap()
            .unwrap();
        update(
            &c,
            "alice",
            a.id,
            &Patch {
                done: Some(true),
                ..Patch::default()
            },
            now,
        )
        .unwrap()
        .unwrap();
        assert_eq!(prune(&c, now + KEEP_DONE_MS - 1).unwrap(), 0);
        assert_eq!(prune(&c, now + KEEP_DONE_MS + 1).unwrap(), 1);
        assert!(get(&c, "alice", a.id, now).unwrap().is_none());
        assert!(
            get(&c, "alice", b.id, now).unwrap().is_some(),
            "open ones stay"
        );
    }

    #[test]
    fn firing_queues_reminder_pushes() {
        let dir = tempfile::tempdir().unwrap();
        let fx = Fx::with_push(push::test_push(dir.path(), true, true));
        seed(&fx);
        let now = push::now_ms();
        let c = db(&fx);
        for (i, who) in ["alice", "alice", "bob"].iter().enumerate() {
            c.execute(
                "INSERT INTO push_subscriptions (id, account, endpoint, p256dh, auth, label, created)
                 VALUES (?1, ?2, ?3, 'k', 'a', '', 't')",
                params![format!("s{i}"), who, format!("https://push.example.test/{i}")],
            )
            .unwrap();
        }
        let a = create(&c, "alice", "", "r1", now + 1000, now)
            .unwrap()
            .unwrap();
        let plain = create(&c, "alice", "water plants", "", now + 1000, now)
            .unwrap()
            .unwrap();
        // bob turned desktop notifications off: fired in the app, no push.
        let b = create(&c, "bob", "quiet", "", now + 1000, now)
            .unwrap()
            .unwrap();
        prefs::put_prefs(
            &c,
            "bob",
            &Prefs {
                desktop_mode: "none".into(),
                ..Prefs::default()
            },
        )
        .unwrap();
        let f = fire_due(&c, now + 2000, true).unwrap();
        assert_eq!(f.accounts.len(), 3);
        let queued: Vec<(String, String)> = c
            .prepare("SELECT sub_id, kind FROM push_outbox ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            queued.len(),
            4,
            "two reminders × alice's two subscriptions: {queued:?}"
        );
        assert!(queued.iter().all(|(s, k)| s != "s2" && k == "reminder"));

        let jobs = push::due_jobs(&c, now + 3000, 10, true).unwrap();
        let payloads: Vec<Value> = jobs.iter().filter_map(|j| j.payload.clone()).collect();
        assert_eq!(payloads.len(), 4);
        let linked = payloads.iter().find(|p| p["reminder"] == a.id).unwrap();
        assert_eq!(linked["kind"], "reminder");
        assert_eq!(linked["conv"], "#lab");
        assert_eq!(linked["msgid"], "r1");
        assert_eq!(linked["root"], "m1");
        assert_eq!(
            linked["body"], "in thread",
            "the message text with previews on"
        );
        let own = payloads.iter().find(|p| p["reminder"] == plain.id).unwrap();
        assert_eq!(
            (own["conv"].as_str(), own["msgid"].as_str()),
            (Some(""), Some(""))
        );
        assert_eq!(own["body"], "water plants");
        // Without previews, no text.
        let quiet = push_payload(&c, "alice", plain.id, false).unwrap().unwrap();
        assert!(quiet.get("body").is_none());

        // Completed before delivery, or deleted: nothing to send.
        update(
            &c,
            "alice",
            plain.id,
            &Patch {
                done: Some(true),
                ..Patch::default()
            },
            now,
        )
        .unwrap()
        .unwrap();
        assert_eq!(push_payload(&c, "alice", plain.id, true).unwrap(), None);
        assert_eq!(push_payload(&c, "alice", 9999, true).unwrap(), None);
        assert_eq!(
            push_payload(&c, "bob", a.id, true).unwrap(),
            None,
            "not bob's"
        );
        let jobs = push::due_jobs(&c, now + 3000, 10, true).unwrap();
        assert_eq!(jobs.iter().filter(|j| j.payload.is_some()).count(), 2);
        let _ = b;
    }

    #[tokio::test]
    async fn routes_are_private_and_publish_changes() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        assert_eq!(
            fx.get("/v1/reminders", None).await.0,
            StatusCode::UNAUTHORIZED
        );
        let (_, c0) = fx.get("/v1/changes", Some(&alice)).await;
        let cursor = c0["cursor"].as_str().unwrap().to_string();

        let soon = clock::format_ts(now_ms() + 3000);
        let (s, r) = fx
            .send(
                "POST",
                "/v1/reminders",
                Some(&alice),
                Some(json!({"msgid": "m1", "due_at": soon})),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED, "{r}");
        assert_eq!(r["state"], "pending");
        assert_eq!(r["conv"], "#lab");
        assert_eq!(r["message"]["text"], "ship it?");
        let id = r["id"].as_i64().unwrap();
        let (s, b) = fx
            .get(&format!("/v1/changes?since={cursor}"), Some(&alice))
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["changes"], json!([{"topic": "reminders"}]), "{b}");

        for (body, want) in [
            (json!({"text": "x"}), StatusCode::BAD_REQUEST),
            (
                json!({"text": "x", "due_at": "tomorrow"}),
                StatusCode::BAD_REQUEST,
            ),
            (
                json!({"text": "x", "due_at": soon, "extra": 1}),
                StatusCode::BAD_REQUEST,
            ),
            (
                json!({"msgid": "a\u{1}b", "due_at": soon}),
                StatusCode::BAD_REQUEST,
            ),
            (
                json!({"msgid": "s1", "due_at": soon}),
                StatusCode::NOT_FOUND,
            ),
            (json!({"text": "", "due_at": soon}), StatusCode::BAD_REQUEST),
        ] {
            let (s, b) = fx
                .send("POST", "/v1/reminders", Some(&alice), Some(body.clone()))
                .await;
            assert_eq!(s, want, "{body} → {b}");
        }

        let (s, list) = fx.get("/v1/reminders", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(list["reminders"].as_array().unwrap().len(), 1);
        assert_eq!(
            (list["due_count"].as_i64(), list["max_open"].as_i64()),
            (Some(0), Some(MAX_OPEN))
        );
        for q in ["open", "pending", "due", "done", ""] {
            assert_eq!(
                fx.get(&format!("/v1/reminders?state={q}"), Some(&alice))
                    .await
                    .0,
                StatusCode::OK
            );
        }
        assert_eq!(
            fx.get("/v1/reminders?state=x", Some(&alice)).await.0,
            StatusCode::BAD_REQUEST
        );
        let (_, other) = fx.get("/v1/reminders", Some(&bob)).await;
        assert_eq!(other["reminders"], json!([]), "bob sees none of alice's");

        let path = format!("/v1/reminders/{id}");
        let later = clock::format_ts(now_ms() + 3_600_000);
        let (s, b) = fx
            .send("PATCH", &path, Some(&bob), Some(json!({"state": "done"})))
            .await;
        assert_eq!(s, StatusCode::NOT_FOUND, "{b}");
        let (s, b) = fx
            .send(
                "PATCH",
                &path,
                Some(&alice),
                Some(json!({"due_at": later, "text": "ship"})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(
            (b["text"].as_str(), b["due_at"].as_str()),
            (Some("ship"), Some(later.as_str()))
        );
        let (s, b) = fx
            .send("PATCH", &path, Some(&alice), Some(json!({"state": "done"})))
            .await;
        assert_eq!((s, b["state"].as_str()), (StatusCode::OK, Some("done")));
        for (body, want) in [
            (json!({"state": "later"}), StatusCode::BAD_REQUEST),
            (
                json!({"state": "done", "due_at": later}),
                StatusCode::BAD_REQUEST,
            ),
            (json!({"state": "pending"}), StatusCode::BAD_REQUEST),
            (json!({"due_at": "x"}), StatusCode::BAD_REQUEST),
            (json!({"color": "red"}), StatusCode::BAD_REQUEST),
        ] {
            let (s, b) = fx
                .send("PATCH", &path, Some(&alice), Some(body.clone()))
                .await;
            assert_eq!(s, want, "{body} → {b}");
        }
        assert_eq!(
            fx.send("PATCH", "/v1/reminders/0", Some(&alice), None)
                .await
                .0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.send("PATCH", "/v1/reminders/x", Some(&alice), None)
                .await
                .0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.send("DELETE", &path, Some(&bob), None).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.send("DELETE", &path, Some(&alice), None).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            fx.send("DELETE", &path, Some(&alice), None).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.send("DELETE", "/v1/reminders/-1", Some(&alice), None)
                .await
                .0,
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn worker_task_fires_and_stops() {
        let fx = Fx::new();
        let now = now_ms();
        let id = {
            let c = db(&fx);
            create(&c, "alice", "soon", "", now + 200, now)
                .unwrap()
                .unwrap()
                .id
        };
        let hub = Arc::new(changes::Hub::new());
        let conn = crate::store::open(&fx.db_path()).unwrap();
        let worker = spawn_worker(conn, Arc::clone(&hub), false);
        let mut state = String::new();
        for _ in 0..60 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            state = get(&db(&fx), "alice", id, now_ms()).unwrap().unwrap().state;
            if state == "due" {
                break;
            }
        }
        worker.stop().await;
        assert_eq!(state, "due");
        assert_eq!(
            hub.topics_since(0),
            vec![("reminders", Scope::account("alice"))]
        );
    }
}
