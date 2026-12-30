//! Retention: `[retention] messages_days` (0 or absent = keep forever).
//!
//! A message whose `ts` is more than `messages_days` days old stops being
//! served. Expiry is not a delete (`edits`): the row is removed, never
//! marked `deleted`, and nothing takes its place.
//!
//! - **Sweep.** At startup, before the API serves, and then every
//!   [`TICK`], [`sweep`] removes old messages in batches. For each one it
//!   runs the shared cascade ([`store::forget_derived`]: search entry,
//!   reactions, pins, saves, Activity, link previews and preview jobs),
//!   records a thread root that still has replies in `expired_roots`,
//!   deletes the row (its quote and file link go with it), and drops thread
//!   follows, read markers, and mentions once the last message of a thread
//!   is gone. After the batches it drops link-preview cache rows (and their
//!   images) that no message uses any more.
//! - **Ingest.** `ingest::apply_message` never stores a `PRIVMSG` or
//!   `NOTICE` older than the window. It marks the msgid seen and records it
//!   in `expired_roots` (see [`on_expired`]), so a rebuild or a replay of an
//!   older log cannot bring it back. State records (membership, operator,
//!   archive, rename) are always applied, whatever their age. Edits,
//!   deletes, and reactions naming an expired message are dropped because
//!   their target is not found.
//! - **`expired_roots`** (`msgid`, `conv`, `root`) holds no text, author,
//!   or time. Only the threading lookup at ingest reads it, so a surviving
//!   reply to an expired root stays a reply, live and after a rebuild. Rows
//!   go when the last reply of their thread goes; rows ingest added for a
//!   message nobody replied to go at the first sweep after ingest has
//!   caught up with the log.
//! - **The event log is not rewritten.** It still holds expired lines until
//!   the operator archives it (docs/dev/operations.md, "Retention").
//!
//! The window is stored in the database ([`configure`]) so the ingest thread,
//! the sweep worker, and the API read one value.

use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::{clock, store};

/// One day in milliseconds.
pub const DAY_MS: i64 = 86_400_000;
/// Time between sweeps after the startup sweep.
pub const TICK: Duration = Duration::from_secs(3600);
/// Messages examined per sweep transaction.
pub const BATCH: usize = 500;
/// The sweep preselects rows by comparing `ts` as text (the event log
/// writes one fixed UTC format) with this much slack, then checks each
/// candidate's parsed time, so an unusual offset is never expired early.
const PRESELECT_SLACK_MS: i64 = DAY_MS;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS retention_policy (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    messages_days INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS expired_roots (
    msgid TEXT PRIMARY KEY,
    conv TEXT NOT NULL,
    root TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS expired_roots_root ON expired_roots (root);
CREATE INDEX IF NOT EXISTS messages_ts ON messages (ts);
";

/// Idempotent.
pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// Store the configured window (0 = keep forever). Called at startup
/// before ingest or the API run.
pub fn configure(conn: &Connection, messages_days: u32) -> Result<()> {
    conn.execute(
        "INSERT INTO retention_policy (id, messages_days) VALUES (1, ?1)
         ON CONFLICT (id) DO UPDATE SET messages_days = excluded.messages_days",
        params![i64::from(messages_days)],
    )?;
    Ok(())
}

/// The stored window in days; 0 (keep forever) when never configured.
pub fn messages_days(conn: &Connection) -> Result<u32> {
    let days: Option<i64> = conn
        .prepare_cached("SELECT messages_days FROM retention_policy WHERE id = 1")?
        .query_row([], |r| r.get(0))
        .optional()?;
    Ok(days.map_or(0, |d| d.clamp(0, i64::from(u32::MAX)) as u32))
}

/// Oldest kept time (Unix ms) for a window of `days` at `now`, or `None`
/// when retention is off.
pub fn cutoff(days: u32, now: i64) -> Option<i64> {
    (days > 0).then(|| now.saturating_sub(i64::from(days).saturating_mul(DAY_MS)))
}

/// [`cutoff`] for the stored window.
pub fn cutoff_ms(conn: &Connection, now: i64) -> Result<Option<i64>> {
    Ok(cutoff(messages_days(conn)?, now))
}

/// Whether a message accepted at `ts` (RFC 3339) is older than `cutoff`.
/// A `ts` that does not parse is never expired.
pub fn is_expired(ts: &str, cutoff: i64) -> bool {
    crate::push::parse_ts(ts).is_some_and(|t| t < cutoff)
}

// ---------------------------------------------------------------- threading

/// Threading only: the conversation key and thread root of an expired
/// message, if one is recorded. Never use this for anything a user sees.
pub fn expired_parent(conn: &Connection, msgid: &str) -> Result<Option<(String, String)>> {
    Ok(conn
        .prepare_cached("SELECT conv, COALESCE(root, msgid) FROM expired_roots WHERE msgid = ?1")?
        .query_row(params![msgid], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?)
}

/// Ingest: record that message `msgid` in conversation key `conv` was too
/// old to store. `root` is its thread root when it was itself a reply.
pub fn on_expired(conn: &Connection, msgid: &str, conv: &str, root: Option<&str>) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO expired_roots (msgid, conv, root) VALUES (?1, ?2, ?3)",
        params![msgid, conv, root],
    )?;
    Ok(())
}

// ---------------------------------------------------------------- sweep

/// What one [`sweep`] removed.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Swept {
    /// Message rows removed.
    pub messages: usize,
    /// Link-preview cache rows no message used any more.
    pub previews: usize,
    /// `expired_roots` rows with no surviving reply, removed once ingest
    /// had caught up with the log.
    pub roots: usize,
}

struct Candidate {
    seq: i64,
    msgid: String,
    conv: String,
    ts: String,
    reply_to: Option<String>,
}

/// Remove every stored message older than the stored window at `now`, and
/// everything derived from it. `event_log`: the log ingest reads, to tell
/// whether it has caught up (orphan `expired_roots` rows are kept until
/// then). Does nothing when retention is off.
pub fn sweep(conn: &Connection, now: i64, event_log: Option<&Path>) -> Result<Swept> {
    let Some(cutoff) = cutoff_ms(conn, now)? else {
        return Ok(Swept::default());
    };
    let bound = clock::format_ts(cutoff.saturating_add(PRESELECT_SLACK_MS));
    let mut out = Swept::default();
    // Keyset position (ts, seq): rows inside the slack that are kept are
    // stepped over, never read twice in one sweep.
    let mut after_ts = String::new();
    let mut after_seq = 0_i64;
    loop {
        // IMMEDIATE: ingest writes on another connection.
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
        let batch: Vec<Candidate> = {
            let mut stmt = tx.prepare_cached(
                "SELECT seq, msgid, conv, ts, reply_to FROM messages
                  WHERE ts < ?1 AND (ts > ?2 OR (ts = ?2 AND seq > ?3))
                  ORDER BY ts, seq LIMIT ?4",
            )?;
            let rows = stmt
                .query_map(params![bound, after_ts, after_seq, BATCH as i64], |r| {
                    Ok(Candidate {
                        seq: r.get(0)?,
                        msgid: r.get(1)?,
                        conv: r.get(2)?,
                        ts: r.get(3)?,
                        reply_to: r.get(4)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for c in &batch {
            if is_expired(&c.ts, cutoff) {
                expire(&tx, c)?;
                out.messages += 1;
            }
        }
        if let Some(last) = batch.last() {
            after_ts.clone_from(&last.ts);
            after_seq = last.seq;
        }
        tx.commit()?;
        if batch.len() < BATCH {
            break;
        }
    }
    if out.messages > 0 {
        out.previews = forget_unused_previews(conn)?;
    }
    if let Some(log) = event_log {
        out.roots = forget_orphan_roots(conn, log)?;
    }
    Ok(out)
}

/// Remove one expired message and what hangs off it.
fn expire(conn: &Connection, c: &Candidate) -> Result<()> {
    store::forget_derived(conn, &c.msgid, c.seq)?;
    conn.execute(
        "DELETE FROM previews_removed WHERE msgid = ?1",
        params![c.msgid],
    )?;
    if c.reply_to.is_none() {
        let replies: bool = conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM messages WHERE reply_to = ?1)",
            params![c.msgid],
            |r| r.get(0),
        )?;
        if replies {
            on_expired(conn, &c.msgid, &c.conv, None)?;
        }
    }
    conn.execute("DELETE FROM messages WHERE seq = ?1", params![c.seq])?;
    let root = c.reply_to.as_deref().unwrap_or(&c.msgid);
    let left: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM messages WHERE msgid = ?1 OR reply_to = ?1)",
        params![root],
        |r| r.get(0),
    )?;
    if !left {
        forget_thread(conn, root)?;
    }
    Ok(())
}

/// The last message of the thread rooted at `root` is gone: drop its
/// follows, read markers, mentions, and threading hints.
fn forget_thread(conn: &Connection, root: &str) -> Result<()> {
    conn.execute("DELETE FROM thread_follows WHERE root = ?1", params![root])?;
    conn.execute("DELETE FROM thread_reads WHERE root = ?1", params![root])?;
    conn.execute("DELETE FROM thread_mentions WHERE root = ?1", params![root])?;
    conn.execute(
        "DELETE FROM expired_roots WHERE msgid = ?1 OR root = ?1",
        params![root],
    )?;
    Ok(())
}

/// Drop link-preview cache rows no message links to, and images no cache
/// row uses. They hold URLs people posted. Returns the cache rows dropped.
fn forget_unused_previews(conn: &Connection) -> Result<usize> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let n = tx.execute(
        "DELETE FROM link_previews
          WHERE NOT EXISTS (SELECT 1 FROM message_previews mp WHERE mp.url = link_previews.url)",
        [],
    )?;
    tx.execute(
        "DELETE FROM preview_images WHERE id NOT IN
            (SELECT image_id FROM link_previews WHERE image_id IS NOT NULL)",
        [],
    )?;
    tx.commit()?;
    Ok(n)
}

/// Once ingest has read the whole log (stored offset and inode match the
/// file), drop `expired_roots` rows whose thread has no stored reply: no
/// later line can name them. Returns the rows dropped.
fn forget_orphan_roots(conn: &Connection, event_log: &Path) -> Result<usize> {
    // Inside one IMMEDIATE transaction: ingest saves its offset in the same
    // transaction as the rows a line produced, so this view is consistent.
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let caught_up = match (store::load_state(&tx)?, std::fs::metadata(event_log)) {
        (Some((offset, inode)), Ok(meta)) => meta.ino() == inode && meta.len() == offset,
        _ => false,
    };
    let n = if caught_up {
        tx.execute(
            "DELETE FROM expired_roots
              WHERE NOT EXISTS (SELECT 1 FROM messages m
                                 WHERE m.reply_to = COALESCE(expired_roots.root, expired_roots.msgid))",
            [],
        )?
    } else {
        0
    };
    tx.commit()?;
    Ok(n)
}

// ---------------------------------------------------------------- startup

/// The daemon's `[history] max_age_days` in `accounts_file` text, when the
/// file has a `[history]` table (missing key = 0, keep forever). `None` when
/// the file is not a dsc-ircd config with `[history]`, so nothing can be
/// compared.
pub fn daemon_max_age_days(accounts_toml: &str) -> Option<i64> {
    let v: toml::Value = toml::from_str(accounts_toml).ok()?;
    let history = v.get("history")?.as_table()?;
    Some(
        history
            .get("max_age_days")
            .and_then(toml::Value::as_integer)
            .unwrap_or(0),
    )
}

/// Best effort: warn when `accounts_file` is the dsc-ircd config and its
/// `[history] max_age_days` differs from `messages_days`. The two
/// processes own their own keys; nothing is copied.
pub fn warn_on_mismatch(accounts_file: &Path, messages_days: u32) {
    let Ok(text) = std::fs::read_to_string(accounts_file) else {
        return;
    };
    if let Some(daemon) = daemon_max_age_days(&text) {
        if daemon != i64::from(messages_days) {
            tracing::warn!(
                sidecar_messages_days = messages_days,
                daemon_max_age_days = daemon,
                file = %accounts_file.display(),
                "[retention] messages_days differs from dsc-ircd [history] max_age_days; \
                 set the same number in both so channel history and the sidecar expire together"
            );
        }
    }
}

/// The hourly sweep task. Stop it with [`Worker::stop`].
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

fn log_swept(s: &Swept) {
    if s.messages > 0 || s.roots > 0 {
        tracing::info!(
            messages = s.messages,
            previews = s.previews,
            roots = s.roots,
            "retention sweep removed expired messages"
        );
    }
}

/// Run the startup sweep on `conn` (on the blocking pool). The caller
/// awaits this before serving. Returns the connection for the worker.
pub async fn startup_sweep(conn: Connection, event_log: PathBuf) -> Result<Connection> {
    let (conn, swept) = tokio::task::spawn_blocking(move || {
        let s = sweep(&conn, crate::push::now_ms(), Some(event_log.as_path()));
        (conn, s)
    })
    .await?;
    log_swept(&swept?);
    Ok(conn)
}

/// Sweep every [`TICK`] with its own connection. A failed pass logs a
/// warning and is retried at the next tick.
pub fn spawn_worker(conn: Connection, event_log: PathBuf) -> Worker {
    let conn = Arc::new(Mutex::new(conn));
    let event_log = Arc::new(event_log);
    let (tx, mut rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut rx => break,
                () = tokio::time::sleep(TICK) => {}
            }
            let c = Arc::clone(&conn);
            let log = Arc::clone(&event_log);
            let pass = tokio::task::spawn_blocking(move || {
                let c = c.lock().unwrap_or_else(|e| e.into_inner());
                sweep(&c, crate::push::now_ms(), Some(log.as_path()))
            })
            .await;
            match pass {
                Ok(Ok(s)) => log_swept(&s),
                Ok(Err(e)) => tracing::warn!(error = %e, "retention sweep failed"),
                Err(e) => tracing::warn!(error = %e, "retention sweep panicked"),
            }
        }
    });
    Worker { stop: tx, task }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingest::{self, Applied, Tailer};
    use crate::push::now_ms;
    use crate::store::Conv;
    use crate::testutil::{rec, Fx};
    use crate::{activity, pins, saves, search};
    use axum::http::StatusCode;
    use serde_json::{json, Value};
    use std::io::Write;

    /// `days` days before now, in the event log's format.
    fn ago(days: i64) -> String {
        clock::format_ts(now_ms() - days * DAY_MS)
    }

    /// `rec` with its `ts` set.
    fn at(mut v: Value, ts: &str) -> Value {
        v["ts"] = Value::from(ts);
        v
    }

    fn count(conn: &Connection, sql: &str, msgid: &str) -> i64 {
        conn.query_row(sql, params![msgid], |r| r.get(0)).unwrap()
    }

    fn stored(conn: &Connection, msgid: &str) -> bool {
        store::get_message(conn, msgid).unwrap().is_some()
    }

    fn append(path: &Path, values: &[Value]) {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        for v in values {
            f.write_all(v.to_string().as_bytes()).unwrap();
            f.write_all(b"\n").unwrap();
        }
    }

    fn drain(t: &mut Tailer) {
        while t.poll_once().unwrap().lines > 0 {}
    }

    #[test]
    fn cutoff_and_expiry_rules() {
        assert_eq!(cutoff(0, 1_000), None, "0 keeps forever");
        assert_eq!(cutoff(1, 2 * DAY_MS), Some(DAY_MS));
        let now = now_ms();
        let c = cutoff(30, now).unwrap();
        assert!(is_expired(&ago(31), c));
        assert!(!is_expired(&ago(29), c));
        assert!(!is_expired("", c), "an unreadable ts is kept");
        assert!(!is_expired("yesterday", c));
    }

    #[test]
    fn policy_is_stored_and_defaults_to_off() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        assert_eq!(messages_days(&conn).unwrap(), 0);
        assert_eq!(cutoff_ms(&conn, now_ms()).unwrap(), None);
        configure(&conn, 90).unwrap();
        assert_eq!(messages_days(&conn).unwrap(), 90);
        configure(&conn, 0).unwrap();
        assert_eq!(messages_days(&conn).unwrap(), 0);
    }

    #[test]
    fn daemon_setting_is_read_only_from_a_history_table() {
        assert_eq!(daemon_max_age_days("[[accounts]]\nname = \"a\"\n"), None);
        assert_eq!(daemon_max_age_days("[history]\nenabled = true\n"), Some(0));
        assert_eq!(
            daemon_max_age_days("[history]\nenabled = true\nmax_age_days = 90\n"),
            Some(90)
        );
        assert_eq!(daemon_max_age_days("not toml ["), None);
        // Never panics on a missing or unreadable file.
        warn_on_mismatch(Path::new("/nonexistent/config.toml"), 30);
    }

    #[tokio::test]
    async fn zero_changes_nothing() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        let old = at(
            rec("c1", "PRIVMSG", "alice", "#lab", "ancient", json!({})),
            &ago(4000),
        );
        // Never configured, then explicitly 0: both keep forever.
        assert_eq!(fx.feed(old), Applied::Message);
        {
            let conn = fx.state.db.lock().unwrap();
            assert_eq!(sweep(&conn, now_ms(), None).unwrap(), Swept::default());
            configure(&conn, 0).unwrap();
        }
        let old2 = at(
            rec("c2", "PRIVMSG", "alice", "#lab", "older", json!({})),
            &ago(9000),
        );
        assert_eq!(fx.feed(old2), Applied::Message);
        {
            let conn = fx.state.db.lock().unwrap();
            assert_eq!(
                sweep(&conn, now_ms() + 365 * DAY_MS, None).unwrap(),
                Swept::default()
            );
            assert!(stored(&conn, "c1") && stored(&conn, "c2"));
        }
        let alice = fx.login("alice").await;
        let (s, _) = fx.get("/v1/messages/c1/context", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
    }

    #[tokio::test]
    async fn sweep_removes_the_message_and_everything_derived_and_keeps_state() {
        let fx = Fx::new();
        {
            let conn = fx.state.db.lock().unwrap();
            configure(&conn, 30).unwrap();
        }
        // State records apply whatever their age.
        let j1 = at(rec("j1", "JOIN", "alice", "#lab", "", json!({})), &ago(400));
        let j2 = at(rec("j2", "JOIN", "bob", "#lab", "", json!({})), &ago(400));
        assert_eq!(fx.feed(j1), Applied::Joined);
        assert_eq!(fx.feed(j2), Applied::Joined);
        let old = ago(20);
        let new = ago(1);
        let msgs = [
            at(
                rec(
                    "c1",
                    "PRIVMSG",
                    "alice",
                    "#lab",
                    "zebra plan @bob https://example.com/a",
                    json!({}),
                ),
                &old,
            ),
            at(
                rec(
                    "c2",
                    "PRIVMSG",
                    "bob",
                    "#lab",
                    "@alice zebra reply",
                    json!({"+draft/reply": "c1"}),
                ),
                &old,
            ),
            at(
                rec(
                    "r1",
                    "TAGMSG",
                    "bob",
                    "#lab",
                    "",
                    json!({"+draft/react": "👍", "+draft/reply": "c1"}),
                ),
                &old,
            ),
            at(
                rec(
                    "q1",
                    "PRIVMSG",
                    "bob",
                    "#lab",
                    "fwd",
                    json!({"+dsc/quote": "c3"}),
                ),
                &old,
            ),
            at(
                rec(
                    "c3",
                    "PRIVMSG",
                    "alice",
                    "#lab",
                    "zebra fresh https://example.com/b",
                    json!({}),
                ),
                &new,
            ),
            at(
                rec("d1", "PRIVMSG", "alice", "bob", "zebra dm", json!({})),
                &old,
            ),
        ];
        for m in msgs {
            assert_ne!(fx.feed(m), Applied::Expired, "inside the window at ingest");
        }
        {
            let conn = fx.state.db.lock().unwrap();
            pins::pin(&conn, "c1", "c:#lab", "bob").unwrap();
            saves::save(&conn, "bob", "c1", None).unwrap();
            conn.execute_batch(
                "INSERT INTO thread_follows (account, root, following) VALUES ('carol', 'c1', 1);
                 INSERT INTO thread_reads (account, root, seq) VALUES ('alice', 'c1', 2);
                 INSERT INTO previews_removed (msgid) VALUES ('c1');
                 INSERT INTO preview_jobs (msgid, queued_ms) VALUES ('c1', 0);
                 INSERT INTO message_previews (msgid, pos, url) VALUES ('c1', 0, 'https://example.com/a');
                 INSERT INTO message_previews (msgid, pos, url) VALUES ('c3', 0, 'https://example.com/b');
                 INSERT INTO preview_images (id, mime, bytes, size, created_ms)
                     VALUES ('img-a', 'image/png', x'00', 1, 0), ('img-b', 'image/png', x'00', 1, 0);
                 INSERT INTO link_previews (url, ok, image_id, fetched_ms, expires_ms)
                     VALUES ('https://example.com/a', 1, 'img-a', 0, 0),
                            ('https://example.com/b', 1, 'img-b', 0, 0);",
            )
            .unwrap();
            assert!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM activity WHERE msgid = ?1",
                    "c1"
                ) > 0
            );
            assert!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM thread_mentions WHERE root = ?1",
                    "c1"
                ) > 0
            );

            // Fifteen days later: the 20-day-old messages are past 30 days.
            let swept = sweep(&conn, now_ms() + 15 * DAY_MS, None).unwrap();
            assert_eq!(swept.messages, 4, "c1, c2, q1, d1");
            assert_eq!(swept.previews, 1);

            for id in ["c1", "c2", "q1", "d1"] {
                assert!(!stored(&conn, id), "{id} removed, not a tombstone");
            }
            assert_eq!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM messages WHERE deleted = 1 OR msgid = ?1",
                    "c1"
                ),
                0,
                "retention never marks anything deleted"
            );
            for (sql, id) in [
                ("SELECT COUNT(*) FROM reactions WHERE msgid = ?1", "c1"),
                ("SELECT COUNT(*) FROM pins WHERE msgid = ?1", "c1"),
                ("SELECT COUNT(*) FROM saves WHERE msgid = ?1", "c1"),
                ("SELECT COUNT(*) FROM activity WHERE msgid = ?1", "c1"),
                ("SELECT COUNT(*) FROM activity WHERE msgid = ?1", "c2"),
                (
                    "SELECT COUNT(*) FROM message_previews WHERE msgid = ?1",
                    "c1",
                ),
                ("SELECT COUNT(*) FROM preview_jobs WHERE msgid = ?1", "c1"),
                (
                    "SELECT COUNT(*) FROM previews_removed WHERE msgid = ?1",
                    "c1",
                ),
                (
                    "SELECT COUNT(*) FROM link_previews WHERE url = ?1",
                    "https://example.com/a",
                ),
                ("SELECT COUNT(*) FROM preview_images WHERE id = ?1", "img-a"),
                ("SELECT COUNT(*) FROM thread_follows WHERE root = ?1", "c1"),
                ("SELECT COUNT(*) FROM thread_reads WHERE root = ?1", "c1"),
                ("SELECT COUNT(*) FROM thread_mentions WHERE root = ?1", "c1"),
                ("SELECT COUNT(*) FROM expired_roots WHERE msgid = ?1", "c1"),
                ("SELECT COUNT(*) FROM messages WHERE quote_msgid = ?1", "c3"),
            ] {
                assert_eq!(count(&conn, sql, id), 0, "{sql} [{id}]");
            }
            let fts: i64 = conn
                .query_row("SELECT COUNT(*) FROM messages_fts", [], |r| r.get(0))
                .unwrap();
            assert_eq!(fts, 1, "only c3 is indexed");
            // The kept message and its preview are untouched.
            assert!(stored(&conn, "c3"));
            assert_eq!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM link_previews WHERE url = ?1",
                    "https://example.com/b"
                ),
                1
            );
            assert_eq!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM preview_images WHERE id = ?1",
                    "img-b"
                ),
                1
            );
            // State is untouched, and the msgids stay seen.
            assert!(store::is_member(&conn, "#lab", "alice").unwrap());
            assert!(store::is_member(&conn, "#lab", "bob").unwrap());
            assert!(!store::mark_seen(&conn, "c1").unwrap());
            let q = search::parse_query("zebra").unwrap();
            let (hits, _) = search::search(&conn, "alice", &q, None, 10, 0).unwrap();
            let ids: Vec<&str> = hits.iter().map(|h| h.message.msgid.as_str()).collect();
            assert_eq!(ids, ["c3"]);
            let f = activity::feed(&conn, "bob", None, 50).unwrap();
            assert!(f.items.iter().all(|i| i.msgid != "c1"));
        }
        let alice = fx.login("alice").await;
        let (s, _) = fx.get("/v1/messages/c1/context", Some(&alice)).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        let (s, _) = fx.get("/v1/threads/c1", Some(&alice)).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        let (s, b) = fx.get("/v1/messages?conv=%40bob", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(
            b["messages"],
            json!([]),
            "the DM conversation just starts later"
        );
        // A second sweep has nothing left to do.
        let conn = fx.state.db.lock().unwrap();
        assert_eq!(
            sweep(&conn, now_ms() + 15 * DAY_MS, None).unwrap().messages,
            0
        );
    }

    #[test]
    fn sweep_works_in_batches() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        configure(&conn, 1).unwrap();
        let old = ago(0);
        for i in 0..(BATCH + 7) {
            let v = at(
                rec(&format!("m{i}"), "PRIVMSG", "alice", "#lab", "x", json!({})),
                &old,
            );
            ingest::apply_line(&conn, v.to_string().as_bytes()).unwrap();
        }
        let swept = sweep(&conn, now_ms() + 2 * DAY_MS, None).unwrap();
        assert_eq!(swept.messages, BATCH + 7);
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn rebuild_from_a_log_with_old_messages_stores_none_of_them() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("events.ndjson");
        let db = dir.path().join("db").join("h.sqlite3");
        let old = ago(400);
        append(
            &log,
            &[
                at(rec("j1", "JOIN", "alice", "#lab", "", json!({})), &old),
                at(rec("j2", "JOIN", "bob", "#lab", "", json!({})), &old),
                at(
                    rec(
                        "c1",
                        "PRIVMSG",
                        "alice",
                        "#lab",
                        "secret plan @bob https://example.com/",
                        json!({}),
                    ),
                    &old,
                ),
                at(
                    rec("n1", "NOTICE", "alice", "#lab", "old notice", json!({})),
                    &old,
                ),
                at(
                    rec("d1", "PRIVMSG", "alice", "bob", "old dm", json!({})),
                    &old,
                ),
                at(
                    rec(
                        "r1",
                        "TAGMSG",
                        "bob",
                        "#lab",
                        "",
                        json!({"+draft/react": "x", "+draft/reply": "c1"}),
                    ),
                    &old,
                ),
                at(
                    rec(
                        "e1",
                        "PRIVMSG",
                        "alice",
                        "#lab",
                        "edited",
                        json!({"+dsc/edit": "c1"}),
                    ),
                    &old,
                ),
                at(
                    rec(
                        "x1",
                        "TAGMSG",
                        "alice",
                        "#lab",
                        "",
                        json!({"+dsc/delete": "n1"}),
                    ),
                    &old,
                ),
                at(
                    rec("c2", "PRIVMSG", "alice", "#lab", "new", json!({})),
                    &ago(1),
                ),
            ],
        );
        let conn = store::open(&db).unwrap();
        configure(&conn, 30).unwrap();
        let mut t = Tailer::new(log.clone(), conn);
        drain(&mut t);
        let conn = store::open(&db).unwrap();
        let ids: Vec<String> = conn
            .prepare("SELECT msgid FROM messages")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(ids, ["c2"]);
        for table in ["reactions", "activity", "push_outbox", "preview_jobs"] {
            let n: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 0, "{table}");
        }
        let fts: i64 = conn
            .query_row("SELECT COUNT(*) FROM messages_fts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(fts, 1);
        assert!(store::is_member(&conn, "#lab", "alice").unwrap());
        assert!(store::is_member(&conn, "#lab", "bob").unwrap());
        // The old content is marked seen; the edit, delete, and reaction
        // that named it were dropped (not seen, nothing stored).
        for id in ["c1", "n1", "d1"] {
            assert!(!store::mark_seen(&conn, id).unwrap(), "{id} seen");
        }
        for id in ["r1", "e1", "x1"] {
            assert!(store::mark_seen(&conn, id).unwrap(), "{id} dropped");
        }
        // Rebuilding again from the same log (new inode) changes nothing.
        let copy = dir.path().join("copy.ndjson");
        std::fs::copy(&log, &copy).unwrap();
        std::fs::rename(&copy, &log).unwrap();
        drain(&mut t);
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
        // Once ingest has caught up, threading hints nobody replied to go.
        let swept = sweep(&conn, now_ms(), Some(log.as_path())).unwrap();
        assert_eq!(swept.messages, 0);
        assert_eq!(swept.roots, 3, "c1, n1, d1");
    }

    #[test]
    fn rebuild_restore_is_trimmed_by_the_startup_sweep() {
        // A restored database with old rows: the sweep removes them, and
        // ingest of the same log does not bring them back.
        let fx = Fx::new();
        let old = at(
            rec("c1", "PRIVMSG", "alice", "#lab", "restored", json!({})),
            &ago(100),
        );
        assert_eq!(fx.feed(old.clone()), Applied::Message);
        let conn = fx.state.db.lock().unwrap();
        configure(&conn, 30).unwrap();
        assert_eq!(sweep(&conn, now_ms(), None).unwrap().messages, 1);
        assert_eq!(
            ingest::apply_line(&conn, old.to_string().as_bytes()).unwrap(),
            Applied::Duplicate
        );
        assert!(!stored(&conn, "c1"));
    }

    #[test]
    fn a_surviving_reply_to_an_expired_root_stays_a_reply_live() {
        let fx = Fx::new();
        {
            let conn = fx.state.db.lock().unwrap();
            configure(&conn, 30).unwrap();
        }
        let reply = |id: &str, to: &str, ts: &str| {
            at(
                rec(
                    id,
                    "PRIVMSG",
                    "bob",
                    "#lab",
                    "re",
                    json!({"+draft/reply": to}),
                ),
                ts,
            )
        };
        fx.feed(at(
            rec("j1", "JOIN", "bob", "#lab", "", json!({})),
            &ago(25),
        ));
        fx.feed(at(
            rec("root", "PRIVMSG", "alice", "#lab", "root", json!({})),
            &ago(25),
        ));
        assert_eq!(fx.feed(reply("y", "root", &ago(24))), Applied::Reply);
        assert_eq!(fx.feed(reply("x", "root", &ago(2))), Applied::Reply);
        {
            let conn = fx.state.db.lock().unwrap();
            conn.execute_batch(
                "INSERT INTO thread_follows (account, root, following) VALUES ('carol', 'root', 1);",
            )
            .unwrap();
            // Ten days on: root and y are past 30 days; x is not.
            let swept = sweep(&conn, now_ms() + 10 * DAY_MS, None).unwrap();
            assert_eq!(swept.messages, 2);
            assert!(!stored(&conn, "root") && !stored(&conn, "y"));
            let x = store::get_message(&conn, "x").unwrap().unwrap();
            assert_eq!(x.reply_to.as_deref(), Some("root"));
            assert_eq!(
                expired_parent(&conn, "root").unwrap(),
                Some(("c:#lab".to_string(), "root".to_string()))
            );
            assert_eq!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM thread_follows WHERE root = ?1",
                    "root"
                ),
                1,
                "followers stay while a reply remains"
            );
        }
        // New live replies to the expired root, or to a surviving reply,
        // join the same thread.
        assert_eq!(fx.feed(reply("z", "root", &ago(0))), Applied::Reply);
        assert_eq!(fx.feed(reply("w", "x", &ago(0))), Applied::Reply);
        let conn = fx.state.db.lock().unwrap();
        for id in ["z", "w"] {
            let m = store::get_message(&conn, id).unwrap().unwrap();
            assert_eq!(m.reply_to.as_deref(), Some("root"), "{id}");
        }
        // A reply in another conversation does not join it.
        drop(conn);
        let dm = at(
            rec(
                "o",
                "PRIVMSG",
                "bob",
                "alice",
                "re",
                json!({"+draft/reply": "root"}),
            ),
            &ago(0),
        );
        assert_eq!(fx.feed(dm), Applied::Message);
        // When the last reply expires, the threading hint and followers go.
        let conn = fx.state.db.lock().unwrap();
        let swept = sweep(&conn, now_ms() + 40 * DAY_MS, None).unwrap();
        assert_eq!(swept.messages, 4, "x, z, w, and the DM o");
        assert_eq!(expired_parent(&conn, "root").unwrap(), None);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM thread_follows WHERE root = ?1",
                "root"
            ),
            0
        );
    }

    #[test]
    fn threading_hints_follow_a_channel_rename() {
        let fx = Fx::new();
        {
            let conn = fx.state.db.lock().unwrap();
            configure(&conn, 30).unwrap();
        }
        fx.feed(at(
            rec("j1", "JOIN", "alice", "#lab", "", json!({})),
            &ago(400),
        ));
        assert_eq!(
            fx.feed(at(
                rec("root", "PRIVMSG", "alice", "#lab", "old", json!({})),
                &ago(40)
            )),
            Applied::Expired
        );
        let rename = at(
            rec("rn1", "RENAME", "alice", "#lab", "#bench", json!({})),
            &ago(0),
        );
        assert_eq!(fx.feed(rename), Applied::Renamed);
        let reply = at(
            rec(
                "x",
                "PRIVMSG",
                "alice",
                "#bench",
                "re",
                json!({"+draft/reply": "root"}),
            ),
            &ago(0),
        );
        assert_eq!(fx.feed(reply), Applied::Reply);
        let conn = fx.state.db.lock().unwrap();
        assert_eq!(
            expired_parent(&conn, "root").unwrap(),
            Some(("c:#bench".to_string(), "root".to_string()))
        );
    }

    #[test]
    fn a_surviving_reply_to_an_expired_root_stays_a_reply_after_a_rebuild() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("events.ndjson");
        let reply = |id: &str, to: &str, ts: &str| {
            at(
                rec(
                    id,
                    "PRIVMSG",
                    "bob",
                    "#lab",
                    "re",
                    json!({"+draft/reply": to}),
                ),
                ts,
            )
        };
        append(
            &log,
            &[
                at(
                    rec("root", "PRIVMSG", "alice", "#lab", "root", json!({})),
                    &ago(40),
                ),
                reply("y", "root", &ago(39)),
                at(
                    rec(
                        "lone",
                        "PRIVMSG",
                        "alice",
                        "#lab",
                        "nobody replied",
                        json!({}),
                    ),
                    &ago(39),
                ),
                reply("x", "root", &ago(2)),
                // A reply to the expired reply y joins root's thread, as it
                // did when y was live.
                reply("w", "y", &ago(1)),
            ],
        );
        let db = dir.path().join("db").join("h.sqlite3");
        let conn = store::open(&db).unwrap();
        configure(&conn, 30).unwrap();
        let mut t = Tailer::new(log.clone(), conn);
        drain(&mut t);
        let conn = store::open(&db).unwrap();
        for id in ["x", "w"] {
            let m = store::get_message(&conn, id).unwrap().unwrap();
            assert_eq!(m.reply_to.as_deref(), Some("root"), "{id}");
        }
        assert!(!stored(&conn, "root") && !stored(&conn, "y") && !stored(&conn, "lone"));
        assert_eq!(store::reply_count(&conn, "root").unwrap(), 2);

        // Not caught up (a line is waiting): hints are kept.
        append(&log, &[reply("v", "root", &ago(0))]);
        assert_eq!(
            sweep(&conn, now_ms(), Some(log.as_path())).unwrap().roots,
            0
        );
        assert!(expired_parent(&conn, "lone").unwrap().is_some());
        drain(&mut t);
        assert_eq!(
            store::get_message(&conn, "v")
                .unwrap()
                .unwrap()
                .reply_to
                .as_deref(),
            Some("root")
        );
        // Caught up: only the hint nobody replied to goes.
        assert_eq!(
            sweep(&conn, now_ms(), Some(log.as_path())).unwrap().roots,
            1
        );
        assert_eq!(expired_parent(&conn, "lone").unwrap(), None);
        assert!(expired_parent(&conn, "root").unwrap().is_some());
        assert!(expired_parent(&conn, "y").unwrap().is_some());
        // The thread route still treats the expired root as missing.
        assert!(store::thread(&conn, "bob", "root", 10).unwrap().is_none());
    }

    #[test]
    fn delete_edit_and_reaction_naming_an_expired_message_are_no_ops() {
        let fx = Fx::new();
        {
            let conn = fx.state.db.lock().unwrap();
            configure(&conn, 30).unwrap();
        }
        fx.feed(at(
            rec("j1", "JOIN", "alice", "#lab", "", json!({})),
            &ago(400),
        ));
        fx.feed(at(
            rec("j2", "JOIN", "bob", "#lab", "", json!({})),
            &ago(400),
        ));
        // c1 expired at ingest; c2 is stored, then swept.
        assert_eq!(
            fx.feed(at(
                rec("c1", "PRIVMSG", "alice", "#lab", "old", json!({})),
                &ago(40)
            )),
            Applied::Expired
        );
        assert_eq!(
            fx.feed(at(
                rec("c2", "PRIVMSG", "alice", "#lab", "aging", json!({})),
                &ago(25)
            )),
            Applied::Message
        );
        {
            let conn = fx.state.db.lock().unwrap();
            assert_eq!(
                sweep(&conn, now_ms() + 10 * DAY_MS, None).unwrap().messages,
                1
            );
        }
        let now = ago(0);
        for target in ["c1", "c2"] {
            let edit = at(
                rec(
                    &format!("e-{target}"),
                    "PRIVMSG",
                    "alice",
                    "#lab",
                    "back",
                    json!({"+dsc/edit": target}),
                ),
                &now,
            );
            let del = at(
                rec(
                    &format!("x-{target}"),
                    "TAGMSG",
                    "alice",
                    "#lab",
                    "",
                    json!({"+dsc/delete": target}),
                ),
                &now,
            );
            let react = at(
                rec(
                    &format!("r-{target}"),
                    "TAGMSG",
                    "bob",
                    "#lab",
                    "",
                    json!({"+draft/react": "x", "+draft/reply": target}),
                ),
                &now,
            );
            assert_eq!(fx.feed(edit), Applied::Dropped, "edit {target}");
            assert_eq!(fx.feed(del), Applied::Dropped, "delete {target}");
            assert_eq!(fx.feed(react), Applied::Dropped, "reaction {target}");
        }
        let conn = fx.state.db.lock().unwrap();
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0, "nothing came back, nothing became a tombstone");
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM reactions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
        assert!(
            store::mark_seen(&conn, "x-c1").unwrap(),
            "dropped, not seen"
        );
    }

    #[test]
    fn expired_records_skip_activity_push_and_unread() {
        let fx = Fx::new();
        {
            let conn = fx.state.db.lock().unwrap();
            configure(&conn, 30).unwrap();
        }
        fx.feed(at(
            rec("j1", "JOIN", "alice", "#lab", "", json!({})),
            &ago(400),
        ));
        fx.feed(at(
            rec("j2", "JOIN", "bob", "#lab", "", json!({})),
            &ago(400),
        ));
        let lab = Conv::channel("#lab").key();
        let before = {
            let conn = fx.state.db.lock().unwrap();
            crate::unread::marker(&conn, "bob", &lab).unwrap()
        };
        let old = at(
            rec(
                "c1",
                "PRIVMSG",
                "bob",
                "#lab",
                "@alice @channel hi",
                json!({}),
            ),
            &ago(31),
        );
        assert_eq!(fx.feed(old.clone()), Applied::Expired);
        assert_eq!(fx.feed(old), Applied::Duplicate);
        let conn = fx.state.db.lock().unwrap();
        for table in ["activity", "thread_mentions", "push_outbox", "messages_fts"] {
            let n: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 0, "{table}");
        }
        assert_eq!(
            crate::unread::marker(&conn, "bob", &lab).unwrap(),
            before,
            "the sender's read marker did not move"
        );
    }
}
