//! SQLite storage: schema, file permissions, ingest writes, and API reads.
//!
//! All SQL uses bound parameters. Channel names and account names are stored
//! ASCII-lowercased in key columns so comparisons follow `CASEMAPPING=ascii`.

use std::fs::{OpenOptions, Permissions};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;
use serde_json::Value;

use crate::files::FileInfo;
use crate::quotes::Quoted;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS ingest_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    byte_offset INTEGER NOT NULL,
    inode INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS seen (
    msgid TEXT PRIMARY KEY
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    msgid TEXT NOT NULL UNIQUE,
    conv TEXT NOT NULL,
    dm_a TEXT,
    dm_b TEXT,
    command TEXT NOT NULL,
    ts TEXT NOT NULL,
    prefix TEXT NOT NULL,
    account TEXT,
    target TEXT NOT NULL,
    target_account TEXT,
    text TEXT NOT NULL,
    tags TEXT NOT NULL,
    reply_to TEXT
);
CREATE INDEX IF NOT EXISTS messages_conv ON messages (conv, seq);
CREATE INDEX IF NOT EXISTS messages_reply ON messages (reply_to, seq);
CREATE INDEX IF NOT EXISTS messages_dm_a ON messages (dm_a, seq);
CREATE INDEX IF NOT EXISTS messages_dm_b ON messages (dm_b, seq);
CREATE TABLE IF NOT EXISTS reactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    msgid TEXT NOT NULL,
    account_key TEXT NOT NULL,
    account TEXT NOT NULL,
    reaction TEXT NOT NULL,
    UNIQUE (msgid, account_key, reaction)
);
CREATE TABLE IF NOT EXISTS members (
    channel TEXT NOT NULL,
    account TEXT NOT NULL,
    PRIMARY KEY (channel, account)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS migrations (
    name TEXT PRIMARY KEY
) WITHOUT ROWID;
";

/// Separator inside DM conversation keys. Never valid in an account name.
const DM_SEP: char = '\u{1f}';

/// Longest `conv` address accepted by [`Conv::parse`].
pub const MAX_CONV_LEN: usize = 257;

/// One conversation: a channel, or the unordered pair of two SASL accounts.
/// All names are ASCII-lowercased; DM accounts are sorted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Conv {
    Channel(String),
    Dm(String, String),
}

impl Conv {
    pub fn channel(name: &str) -> Self {
        Conv::Channel(name.to_ascii_lowercase())
    }

    pub fn dm(x: &str, y: &str) -> Self {
        let x = x.to_ascii_lowercase();
        let y = y.to_ascii_lowercase();
        if x <= y {
            Conv::Dm(x, y)
        } else {
            Conv::Dm(y, x)
        }
    }

    /// Stable string key stored in `messages.conv`.
    pub fn key(&self) -> String {
        match self {
            Conv::Channel(c) => format!("c:{c}"),
            Conv::Dm(a, b) => format!("d:{a}{DM_SEP}{b}"),
        }
    }

    pub fn from_key(key: &str) -> Option<Self> {
        if let Some(c) = key.strip_prefix("c:") {
            return Some(Conv::Channel(c.to_string()));
        }
        let rest = key.strip_prefix("d:")?;
        let (a, b) = rest.split_once(DM_SEP)?;
        Some(Conv::Dm(a.to_string(), b.to_string()))
    }

    /// Parse an API conversation address: `#channel`, or `@peer` for the
    /// caller's DM with `peer`. `None` for anything else.
    pub fn parse(raw: &str, me: &str) -> Option<Self> {
        if raw.len() < 2
            || raw.len() > MAX_CONV_LEN
            || raw
                .chars()
                .any(|c| c.is_control() || c.is_whitespace() || c == ',')
        {
            return None;
        }
        if raw.starts_with('#') {
            return Some(Conv::channel(raw));
        }
        let peer = raw.strip_prefix('@')?;
        if peer.contains(['@', '#', '!']) {
            return None;
        }
        Some(Conv::dm(me, peer))
    }

    /// The API address of this conversation as seen by `me`: `#channel`, or
    /// `@peer` for a DM (`@me` for a note-to-self DM).
    pub fn label(&self, me: &str) -> String {
        match self {
            Conv::Channel(c) => c.clone(),
            Conv::Dm(a, b) => {
                if a.eq_ignore_ascii_case(me) {
                    format!("@{b}")
                } else {
                    format!("@{a}")
                }
            }
        }
    }

    /// Whether `account` may read this conversation right now.
    pub fn visible_to(&self, conn: &Connection, account: &str) -> Result<bool> {
        match self {
            Conv::Channel(c) => is_member(conn, c, account),
            Conv::Dm(a, b) => {
                let me = account.to_ascii_lowercase();
                Ok(*a == me || *b == me)
            }
        }
    }
}

/// A stored message as returned by the API.
#[derive(Debug, Clone, Serialize)]
pub struct Message {
    #[serde(skip)]
    pub seq: i64,
    #[serde(skip)]
    pub conv: String,
    pub msgid: String,
    pub ts: String,
    pub command: String,
    pub prefix: String,
    pub account: Option<String>,
    pub target: String,
    pub target_account: Option<String>,
    pub text: String,
    pub tags: Value,
    pub reply_to: Option<String>,
    pub reply_count: i64,
    pub reactions: Vec<Reaction>,
    /// The author replaced the text (`+dsc/edit`).
    pub edited: bool,
    /// The author deleted the message (`+dsc/delete`); `text` is empty.
    pub deleted: bool,
    /// Pinned in its conversation.
    pub pinned: bool,
    /// Attached upload (`+dsc/file`), or `null`.
    pub file: Option<FileInfo>,
    #[serde(skip)]
    pub file_id: Option<String>,
    #[serde(skip)]
    pub quote_msgid: Option<String>,
    /// A forwarded message (`+dsc/quote`), resolved for the caller. Absent
    /// (not `null`) on ordinary and deleted messages.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quoted: Option<Quoted>,
    /// A thread reply also sent to the conversation (`+dsc/broadcast`): it
    /// shows in the main timeline too and counts as a top-level message.
    pub broadcast: bool,
    /// Link previews (`previews` module), in link order; empty when none.
    pub previews: Vec<crate::previews::Preview>,
}

/// One reaction value on a message with who added it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Reaction {
    pub reaction: String,
    pub count: i64,
    pub accounts: Vec<String>,
}

/// Values for a new row in `messages`.
#[derive(Debug, Clone)]
pub struct NewMessage<'a> {
    pub msgid: &'a str,
    pub conv: &'a Conv,
    pub command: &'a str,
    pub ts: &'a str,
    pub prefix: &'a str,
    pub account: Option<&'a str>,
    pub target: &'a str,
    pub target_account: Option<&'a str>,
    pub text: &'a str,
    pub tags: &'a str,
    pub reply_to: Option<&'a str>,
    /// Only meaningful with `reply_to` (see [`Message::broadcast`]).
    pub broadcast: bool,
}

/// A DM conversation in the caller's list.
#[derive(Debug, Clone, Serialize)]
pub struct DmSummary {
    pub peer: String,
    pub latest: Message,
}

/// A page of messages, oldest first.
#[derive(Debug, Clone, Serialize)]
pub struct Page {
    pub messages: Vec<Message>,
    pub has_more: bool,
}

/// Thread metadata for one channel message.
#[derive(Debug, Clone, Serialize)]
pub struct TagInfo {
    pub msgid: String,
    pub reply_to: Option<String>,
    pub reply_count: i64,
    pub reactions: Vec<Reaction>,
    pub edited: bool,
    pub deleted: bool,
    /// Current text, present only when the message was edited (and not deleted).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub pinned: bool,
    pub file: Option<FileInfo>,
    /// As in [`Message::quoted`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quoted: Option<Quoted>,
    /// As in [`Message::broadcast`].
    pub broadcast: bool,
    /// As in [`Message::previews`].
    pub previews: Vec<crate::previews::Preview>,
}

/// A thread root and its replies, oldest first.
#[derive(Debug, Clone, Serialize)]
pub struct Thread {
    pub parent: Message,
    pub replies: Vec<Message>,
    pub has_more: bool,
}

fn sidecar_paths(path: &Path) -> [PathBuf; 2] {
    let mut wal = path.as_os_str().to_owned();
    wal.push("-wal");
    let mut shm = path.as_os_str().to_owned();
    shm.push("-shm");
    [PathBuf::from(wal), PathBuf::from(shm)]
}

/// Create the parent directory `0700` and the database file `0600`.
/// Refuses a database path that exists but is not a regular file.
pub fn prepare_db_path(path: &Path) -> Result<()> {
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    std::fs::create_dir_all(parent)
        .with_context(|| format!("create db directory {}", parent.display()))?;
    std::fs::set_permissions(parent, Permissions::from_mode(0o700))
        .with_context(|| format!("chmod 700 {}", parent.display()))?;
    match std::fs::symlink_metadata(path) {
        Ok(meta) if !meta.file_type().is_file() => {
            bail!("db path {} is not a regular file", path.display())
        }
        _ => {}
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)
        .with_context(|| format!("open db {}", path.display()))?;
    file.set_permissions(Permissions::from_mode(0o600))
        .with_context(|| format!("chmod 600 {}", path.display()))?;
    Ok(())
}

/// Open (creating if needed) the database with private permissions and the
/// current schema. Safe to call repeatedly on the same file.
pub fn open(path: &Path) -> Result<Connection> {
    prepare_db_path(path)?;
    let mut conn = Connection::open(path).with_context(|| format!("open db {}", path.display()))?;
    conn.busy_timeout(Duration::from_secs(5))?;
    let _mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
    conn.execute_batch(SCHEMA).context("create schema")?;
    // IMMEDIATE: migrate writes. A deferred transaction that starts as a
    // reader can fail with SQLITE_BUSY_SNAPSHOT when another connection
    // (ingest) commits between the first read and the write.
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .context("begin migrate")?;
    migrate(&tx).context("migrate schema")?;
    tx.commit()?;
    for extra in sidecar_paths(path) {
        if extra.exists() {
            std::fs::set_permissions(&extra, Permissions::from_mode(0o600))
                .with_context(|| format!("chmod 600 {}", extra.display()))?;
        }
    }
    Ok(conn)
}

/// Schema additions after slice 4. Every step is idempotent, and one-time
/// backfills are recorded in `migrations`.
fn migrate(conn: &Connection) -> Result<()> {
    add_column(conn, "messages", "edited", "INTEGER NOT NULL DEFAULT 0")?;
    add_column(conn, "messages", "deleted", "INTEGER NOT NULL DEFAULT 0")?;
    add_column(conn, "messages", "file_id", "TEXT")?;
    // A thread reply also sent to the conversation (`+dsc/broadcast`).
    add_column(conn, "messages", "broadcast", "INTEGER NOT NULL DEFAULT 0")?;
    conn.execute_batch("CREATE INDEX IF NOT EXISTS messages_file ON messages (file_id);")?;
    // Before any backfill below: they read rows with `MSG_COLS`.
    crate::quotes::migrate(conn)?;
    reroot_threads(conn)?;
    crate::files::migrate(conn)?;
    crate::pins::migrate(conn)?;
    crate::saves::migrate(conn)?;
    crate::unread::migrate(conn)?;
    crate::threads::migrate(conn)?;
    // Before activity: its one-time backfill expands group mentions.
    crate::groups::migrate(conn)?;
    crate::activity::migrate(conn)?;
    crate::search::migrate(conn)?;
    crate::push::migrate(conn)?;
    crate::group_dms::migrate(conn)?;
    crate::emoji::migrate(conn)?;
    crate::drafts::migrate(conn)?;
    crate::scheduled::migrate(conn)?;
    crate::reminders::migrate(conn)?;
    crate::prefs::migrate(conn)?;
    crate::sections::migrate(conn)?;
    crate::ops::migrate(conn)?;
    crate::bookmarks::migrate(conn)?;
    crate::channel_meta::migrate(conn)?;
    crate::profiles::migrate(conn)?;
    crate::previews::migrate(conn)?;
    crate::renames::migrate(conn)?;
    crate::retention::migrate(conn)?;
    sessions_migrate(conn)?;
    Ok(())
}

/// Whether `table` has a column named `column`.
pub fn has_column(conn: &Connection, table: &str, column: &str) -> Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(names.iter().any(|n| n.eq_ignore_ascii_case(column)))
}

/// `ALTER TABLE ADD COLUMN` unless the column already exists. `table`,
/// `column`, and `decl` are compile-time constants, never user input.
pub fn add_column(conn: &Connection, table: &str, column: &str, decl: &str) -> Result<()> {
    if !has_column(conn, table, column)? {
        conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {decl}"))?;
    }
    Ok(())
}

/// Run `f` once per database, recorded under `name` in `migrations`.
/// Returns whether it ran.
pub fn once(
    conn: &Connection,
    name: &str,
    f: impl FnOnce(&Connection) -> Result<()>,
) -> Result<bool> {
    let fresh = conn.execute(
        "INSERT OR IGNORE INTO migrations (name) VALUES (?1)",
        params![name],
    )?;
    if fresh == 1 {
        f(conn)?;
    }
    Ok(fresh == 1)
}

/// Point every reply at its thread root. Older rows could reply to a reply;
/// new rows are rooted at ingest. Each pass lifts one level.
fn reroot_threads(conn: &Connection) -> Result<()> {
    loop {
        let n = conn.execute(
            "UPDATE messages
                SET reply_to = (SELECT p.reply_to FROM messages p
                                WHERE p.msgid = messages.reply_to)
              WHERE reply_to IN (SELECT msgid FROM messages WHERE reply_to IS NOT NULL)",
            [],
        )?;
        if n == 0 {
            return Ok(());
        }
    }
}

// ---------------------------------------------------------------- sessions

/// Bearer sessions kept across restarts (`persist_sessions`). Only the
/// SHA-256 of each token is stored (`auth::token_hash`), never the token.
fn sessions_migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sessions (
             token_hash TEXT PRIMARY KEY,
             account TEXT NOT NULL,
             expires_at INTEGER NOT NULL,
             ttl_secs INTEGER NOT NULL,
             created_at INTEGER NOT NULL
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS sessions_expires ON sessions (expires_at);",
    )?;
    Ok(())
}

/// One stored session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionRow {
    pub token_hash: String,
    pub account: String,
    pub expires_at: u64,
    pub ttl_secs: u64,
}

pub fn session_insert(
    conn: &Connection,
    token_hash: &str,
    account: &str,
    expires_at: u64,
    ttl_secs: u64,
    now: u64,
) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO sessions (token_hash, account, expires_at, ttl_secs, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            token_hash,
            account,
            expires_at as i64,
            ttl_secs as i64,
            now as i64
        ],
    )?;
    Ok(())
}

/// Move a session's expiry (sliding renewal). No-op for a deleted session.
pub fn session_touch(conn: &Connection, token_hash: &str, expires_at: u64) -> Result<()> {
    conn.execute(
        "UPDATE sessions SET expires_at = ?2 WHERE token_hash = ?1",
        params![token_hash, expires_at as i64],
    )?;
    Ok(())
}

pub fn session_delete(conn: &Connection, token_hash: &str) -> Result<()> {
    conn.execute(
        "DELETE FROM sessions WHERE token_hash = ?1",
        params![token_hash],
    )?;
    Ok(())
}

/// Drop sessions that expired at or before `now`.
pub fn sessions_prune(conn: &Connection, now: u64) -> Result<()> {
    conn.execute(
        "DELETE FROM sessions WHERE expires_at <= ?1",
        params![now as i64],
    )?;
    Ok(())
}

/// Drop every stored session (persistence turned off).
pub fn sessions_clear(conn: &Connection) -> Result<()> {
    conn.execute("DELETE FROM sessions", [])?;
    Ok(())
}

/// Live sessions, latest expiry first, at most `limit`.
pub fn sessions_load(conn: &Connection, now: u64, limit: usize) -> Result<Vec<SessionRow>> {
    let mut stmt = conn.prepare(
        "SELECT token_hash, account, expires_at, ttl_secs FROM sessions
          WHERE expires_at > ?1 ORDER BY expires_at DESC LIMIT ?2",
    )?;
    let rows = stmt
        .query_map(params![now as i64, limit as i64], |r| {
            Ok(SessionRow {
                token_hash: r.get(0)?,
                account: r.get(1)?,
                expires_at: r.get::<_, i64>(2)?.max(0) as u64,
                ttl_secs: r.get::<_, i64>(3)?.max(0) as u64,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

// ---------------------------------------------------------------- ingest state

/// Saved `(byte_offset, inode)` of the event log, if any.
pub fn load_state(conn: &Connection) -> Result<Option<(u64, u64)>> {
    let row: Option<(i64, i64)> = conn
        .query_row(
            "SELECT byte_offset, inode FROM ingest_state WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    Ok(row.map(|(o, i)| (o as u64, i as u64)))
}

pub fn save_state(conn: &Connection, offset: u64, inode: u64) -> Result<()> {
    conn.execute(
        "INSERT INTO ingest_state (id, byte_offset, inode) VALUES (1, ?1, ?2)
         ON CONFLICT (id) DO UPDATE SET byte_offset = excluded.byte_offset,
                                        inode = excluded.inode",
        params![offset as i64, inode as i64],
    )?;
    Ok(())
}

// ---------------------------------------------------------------- ingest writes

/// Record `msgid` as processed. Returns `false` if it was already seen.
pub fn mark_seen(conn: &Connection, msgid: &str) -> Result<bool> {
    let n = conn.execute(
        "INSERT OR IGNORE INTO seen (msgid) VALUES (?1)",
        params![msgid],
    )?;
    Ok(n == 1)
}

/// Insert a message and index its text. Returns its `seq`, or `None` when
/// the msgid was already stored.
pub fn insert_message(conn: &Connection, m: &NewMessage<'_>) -> Result<Option<i64>> {
    let (dm_a, dm_b) = match m.conv {
        Conv::Dm(a, b) => (Some(a.as_str()), Some(b.as_str())),
        Conv::Channel(_) => (None, None),
    };
    conn.execute(
        "INSERT OR IGNORE INTO messages
            (msgid, conv, dm_a, dm_b, command, ts, prefix, account, target,
             target_account, text, tags, reply_to, broadcast)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            m.msgid,
            m.conv.key(),
            dm_a,
            dm_b,
            m.command,
            m.ts,
            m.prefix,
            m.account,
            m.target,
            m.target_account,
            m.text,
            m.tags,
            m.reply_to,
            m.broadcast && m.reply_to.is_some(),
        ],
    )?;
    let changed = conn.changes() == 1;
    if !changed {
        return Ok(None);
    }
    let seq = conn.last_insert_rowid();
    crate::search::index(conn, seq, m.text)?;
    Ok(Some(seq))
}

/// The one cascade for "this message is gone": remove every derived copy of
/// message `msgid` (row `seq`): its search entry, reactions, pin, saves,
/// Activity items, link previews, and queued preview job. Used by a delete
/// (`edits::delete`, which keeps a blanked row) and by retention
/// (`retention`, which then removes the row). A new feature that copies
/// message text or hangs data off a message must clean it up here.
pub fn forget_derived(conn: &Connection, msgid: &str, seq: i64) -> Result<()> {
    crate::search::unindex(conn, seq)?;
    conn.execute("DELETE FROM reactions WHERE msgid = ?1", params![msgid])?;
    crate::pins::unpin(conn, msgid)?;
    crate::saves::remove_for_message(conn, msgid)?;
    crate::activity::remove_for_message(conn, msgid)?;
    crate::previews::forget_message(conn, msgid)?;
    Ok(())
}

/// Ingest-side facts about a stored message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MsgRef {
    pub seq: i64,
    pub conv: String,
    pub account: Option<String>,
    pub reply_to: Option<String>,
    pub deleted: bool,
}

pub fn message_ref(conn: &Connection, msgid: &str) -> Result<Option<MsgRef>> {
    Ok(conn
        .query_row(
            "SELECT seq, conv, account, reply_to, deleted FROM messages WHERE msgid = ?1",
            params![msgid],
            |r| {
                Ok(MsgRef {
                    seq: r.get(0)?,
                    conv: r.get(1)?,
                    account: r.get(2)?,
                    reply_to: r.get(3)?,
                    deleted: r.get(4)?,
                })
            },
        )
        .optional()?)
}

/// Conversation key of a stored message.
pub fn message_conv(conn: &Connection, msgid: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT conv FROM messages WHERE msgid = ?1",
            params![msgid],
            |r| r.get(0),
        )
        .optional()?)
}

pub fn add_reaction(conn: &Connection, msgid: &str, account: &str, reaction: &str) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO reactions (msgid, account_key, account, reaction)
         VALUES (?1, ?2, ?3, ?4)",
        params![msgid, account.to_ascii_lowercase(), account, reaction],
    )?;
    Ok(())
}

/// Remove `account`'s reaction `reaction` from `msgid`, or all of that
/// account's reactions on it when `reaction` is empty.
pub fn remove_reaction(
    conn: &Connection,
    msgid: &str,
    account: &str,
    reaction: &str,
) -> Result<()> {
    let key = account.to_ascii_lowercase();
    if reaction.is_empty() {
        conn.execute(
            "DELETE FROM reactions WHERE msgid = ?1 AND account_key = ?2",
            params![msgid, key],
        )?;
    } else {
        conn.execute(
            "DELETE FROM reactions WHERE msgid = ?1 AND account_key = ?2 AND reaction = ?3",
            params![msgid, key, reaction],
        )?;
    }
    Ok(())
}

/// Number of distinct reaction values on `msgid`, and whether `reaction` is
/// one of them.
pub fn reaction_values(conn: &Connection, msgid: &str, reaction: &str) -> Result<(i64, bool)> {
    Ok(conn.query_row(
        "SELECT COUNT(DISTINCT reaction), COALESCE(MAX(reaction = ?2), 0)
           FROM reactions WHERE msgid = ?1",
        params![msgid, reaction],
        |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0)),
    )?)
}

pub fn join(conn: &Connection, channel: &str, account: &str) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO members (channel, account) VALUES (?1, ?2)",
        params![channel.to_ascii_lowercase(), account.to_ascii_lowercase()],
    )?;
    Ok(())
}

pub fn leave(conn: &Connection, channel: &str, account: &str) -> Result<()> {
    conn.execute(
        "DELETE FROM members WHERE channel = ?1 AND account = ?2",
        params![channel.to_ascii_lowercase(), account.to_ascii_lowercase()],
    )?;
    Ok(())
}

// ---------------------------------------------------------------- reads

pub fn is_member(conn: &Connection, channel: &str, account: &str) -> Result<bool> {
    let hit: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM members WHERE channel = ?1 AND account = ?2",
            params![channel.to_ascii_lowercase(), account.to_ascii_lowercase()],
            |r| r.get(0),
        )
        .optional()?;
    Ok(hit.is_some())
}

/// Current members (lowercased accounts) of `channel`, sorted.
pub fn members_of(conn: &Connection, channel: &str) -> Result<Vec<String>> {
    let mut stmt =
        conn.prepare("SELECT account FROM members WHERE channel = ?1 ORDER BY account")?;
    let rows = stmt
        .query_map(params![channel.to_ascii_lowercase()], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(rows)
}

/// Channels `account` is currently a member of, sorted.
pub fn channels_of(conn: &Connection, account: &str) -> Result<Vec<String>> {
    let mut stmt =
        conn.prepare("SELECT channel FROM members WHERE account = ?1 ORDER BY channel")?;
    let rows = stmt
        .query_map(params![account.to_ascii_lowercase()], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(rows)
}

/// SQL condition: the message aliased `m` is visible to the lowercased
/// account bound at placeholder `me` (for example `?1`). DMs need the
/// account to be a party; channels need current membership.
pub fn visible_sql(me: &str) -> String {
    format!(
        "(m.dm_a = {me} OR m.dm_b = {me} OR (m.dm_a IS NULL AND EXISTS \
         (SELECT 1 FROM members mb WHERE mb.channel = substr(m.conv, 3) AND mb.account = {me})))"
    )
}

/// Columns read by [`row_to_message`], in order.
pub const MSG_COLS: &str = "seq, conv, msgid, ts, command, prefix, account, target, \
                            target_account, text, tags, reply_to, edited, deleted, file_id, quote_msgid, \
                            broadcast";

/// Build a [`Message`] from a row selected with [`MSG_COLS`].
pub fn row_to_message(r: &rusqlite::Row<'_>) -> rusqlite::Result<Message> {
    let tags: String = r.get(10)?;
    Ok(Message {
        seq: r.get(0)?,
        conv: r.get(1)?,
        msgid: r.get(2)?,
        ts: r.get(3)?,
        command: r.get(4)?,
        prefix: r.get(5)?,
        account: r.get(6)?,
        target: r.get(7)?,
        target_account: r.get(8)?,
        text: r.get(9)?,
        tags: serde_json::from_str(&tags).unwrap_or_else(|_| Value::Object(Default::default())),
        reply_to: r.get(11)?,
        reply_count: 0,
        reactions: Vec::new(),
        edited: r.get(12)?,
        deleted: r.get(13)?,
        pinned: false,
        file: None,
        file_id: r.get(14)?,
        quote_msgid: r.get(15)?,
        quoted: None,
        broadcast: r.get(16)?,
        previews: Vec::new(),
    })
}

/// Rows of `SELECT MSG_COLS FROM messages <tail>`, undecorated.
pub fn select_messages(
    conn: &Connection,
    tail: &str,
    params: impl rusqlite::Params,
) -> Result<Vec<Message>> {
    let sql = format!("SELECT {MSG_COLS} FROM messages {tail}");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params, row_to_message)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Reactions on `msgid`, grouped by value in first-added order.
pub fn reactions(conn: &Connection, msgid: &str) -> Result<Vec<Reaction>> {
    let mut stmt =
        conn.prepare("SELECT reaction, account FROM reactions WHERE msgid = ?1 ORDER BY id")?;
    let rows = stmt
        .query_map(params![msgid], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut out: Vec<Reaction> = Vec::new();
    for (reaction, account) in rows {
        match out.iter_mut().find(|x| x.reaction == reaction) {
            Some(x) => {
                x.count += 1;
                x.accounts.push(account);
            }
            None => out.push(Reaction {
                reaction,
                count: 1,
                accounts: vec![account],
            }),
        }
    }
    Ok(out)
}

pub fn reply_count(conn: &Connection, msgid: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM messages WHERE reply_to = ?1",
        params![msgid],
        |r| r.get(0),
    )?)
}

/// Fill reply count, reactions, pin state, file, quote, and link previews. `viewer` is the
/// caller: it decides how the file's `conv` is labelled and whether a quoted
/// message is visible (`quotes`). Always the account the response goes to.
pub fn decorate(conn: &Connection, m: &mut Message, viewer: &str) -> Result<()> {
    m.reply_count = reply_count(conn, &m.msgid)?;
    m.reactions = reactions(conn, &m.msgid)?;
    m.pinned = crate::pins::is_pinned(conn, &m.msgid)?;
    m.file = match &m.file_id {
        Some(id) => crate::files::get(conn, id, viewer)?,
        None => None,
    };
    m.quoted = crate::quotes::decorate(conn, m.quote_msgid.as_deref(), m.deleted, viewer)?;
    m.previews = crate::previews::for_message(conn, &m.msgid, m.deleted)?;
    Ok(())
}

/// One message by msgid, with reply count and reactions, labelled for its
/// own author.
pub fn get_message(conn: &Connection, msgid: &str) -> Result<Option<Message>> {
    get_message_as(conn, msgid, "")
}

/// One message by msgid, decorated for `viewer` (empty: its author). Does
/// not check visibility.
pub fn get_message_as(conn: &Connection, msgid: &str, viewer: &str) -> Result<Option<Message>> {
    let mut rows = select_messages(conn, "WHERE msgid = ?1", params![msgid])?;
    let Some(mut m) = rows.pop() else {
        return Ok(None);
    };
    let viewer = if viewer.is_empty() {
        m.account.clone().unwrap_or_default()
    } else {
        viewer.to_string()
    };
    decorate(conn, &mut m, &viewer)?;
    Ok(Some(m))
}

/// A message and its conversation, if both exist and `account` may see it.
pub fn visible_message(
    conn: &Connection,
    account: &str,
    msgid: &str,
) -> Result<Option<(Conv, Message)>> {
    let Some(m) = get_message_as(conn, msgid, account)? else {
        return Ok(None);
    };
    let Some(conv) = Conv::from_key(&m.conv) else {
        return Ok(None);
    };
    if !conv.visible_to(conn, account)? {
        return Ok(None);
    }
    Ok(Some((conv, m)))
}

/// Latest message of every DM conversation `account` is part of, newest first.
pub fn list_dms(conn: &Connection, account: &str) -> Result<Vec<DmSummary>> {
    let me = account.to_ascii_lowercase();
    let latest = select_messages(
        conn,
        "WHERE seq IN (SELECT MAX(seq) FROM messages
                       WHERE dm_a = ?1 OR dm_b = ?1 GROUP BY conv)
         ORDER BY seq DESC",
        params![me],
    )?;
    let mut out = Vec::with_capacity(latest.len());
    for mut m in latest {
        decorate(conn, &mut m, &me)?;
        let peer = peer_name(&m, &me);
        out.push(DmSummary { peer, latest: m });
    }
    Ok(out)
}

/// The other party of a DM message as the log spelled it.
fn peer_name(m: &Message, me: &str) -> String {
    let names = [m.account.as_deref(), m.target_account.as_deref()];
    if let Some(other) = names.iter().flatten().find(|n| !n.eq_ignore_ascii_case(me)) {
        return other.to_string();
    }
    match Conv::from_key(&m.conv) {
        Some(Conv::Dm(a, b)) if a == me => b,
        Some(Conv::Dm(a, _)) => a,
        _ => me.to_string(),
    }
}

/// A page of the DM conversation between `me` and `peer`, oldest first,
/// ending before `before` (exclusive) or at the newest message. `None` when
/// `before` is not a message in this conversation.
pub fn dm_page(
    conn: &Connection,
    me: &str,
    peer: &str,
    before: Option<&str>,
    limit: u32,
) -> Result<Option<Page>> {
    conv_page(conn, &Conv::dm(me, peer), me, before, limit, false)
}

/// A page of any conversation, oldest first, ending before `before`
/// (exclusive) or at the newest message. With `top_level`, thread replies
/// are left out, except those also sent to the conversation (`broadcast`). `None` when `before` is not a message in this
/// conversation. Does not check visibility.
pub fn conv_page(
    conn: &Connection,
    conv: &Conv,
    viewer: &str,
    before: Option<&str>,
    limit: u32,
    top_level: bool,
) -> Result<Option<Page>> {
    let conv = conv.key();
    let before_seq = match before {
        Some(id) => match seq_in_conv(conn, id, &conv)? {
            Some(s) => s,
            None => return Ok(None),
        },
        None => i64::MAX,
    };
    let tail = if top_level {
        "WHERE conv = ?1 AND seq < ?2 AND (reply_to IS NULL OR broadcast = 1)
         ORDER BY seq DESC LIMIT ?3"
    } else {
        "WHERE conv = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT ?3"
    };
    let mut messages =
        select_messages(conn, tail, params![conv, before_seq, i64::from(limit) + 1])?;
    let has_more = messages.len() > limit as usize;
    messages.truncate(limit as usize);
    messages.reverse();
    for m in &mut messages {
        decorate(conn, m, viewer)?;
    }
    Ok(Some(Page { messages, has_more }))
}

/// `seq` of `msgid` if it is a message in conversation key `conv`.
pub fn seq_in_conv(conn: &Connection, msgid: &str, conv: &str) -> Result<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT seq FROM messages WHERE msgid = ?1 AND conv = ?2",
            params![msgid, conv],
            |r| r.get(0),
        )
        .optional()?)
}

/// Messages around `msgid` in its conversation, oldest first.
#[derive(Debug, Clone, Serialize)]
pub struct ContextPage {
    pub messages: Vec<Message>,
    pub has_older: bool,
    pub has_newer: bool,
}

/// Up to `n` messages before and after `msgid` plus the message itself, in
/// conversation key `conv`. `None` if `msgid` is not in it.
pub fn context(
    conn: &Connection,
    conv: &str,
    msgid: &str,
    n: u32,
    viewer: &str,
) -> Result<Option<ContextPage>> {
    let Some(seq) = seq_in_conv(conn, msgid, conv)? else {
        return Ok(None);
    };
    let take = i64::from(n) + 1;
    let mut older = select_messages(
        conn,
        "WHERE conv = ?1 AND seq < ?2 ORDER BY seq DESC LIMIT ?3",
        params![conv, seq, take],
    )?;
    let has_older = older.len() > n as usize;
    older.truncate(n as usize);
    older.reverse();
    let mut rest = select_messages(
        conn,
        "WHERE conv = ?1 AND seq >= ?2 ORDER BY seq ASC LIMIT ?3",
        params![conv, seq, take + 1],
    )?;
    let has_newer = rest.len() > n as usize + 1;
    rest.truncate(n as usize + 1);
    older.extend(rest);
    for m in &mut older {
        decorate(conn, m, viewer)?;
    }
    Ok(Some(ContextPage {
        messages: older,
        has_older,
        has_newer,
    }))
}

/// Thread metadata for each requested msgid that is a message in `channel`,
/// with quotes resolved for `viewer` (the caller).
pub fn channel_tags(
    conn: &Connection,
    channel: &str,
    msgids: &[String],
    viewer: &str,
) -> Result<Vec<TagInfo>> {
    let conv = Conv::channel(channel).key();
    let mut out = Vec::new();
    for id in msgids {
        let mut rows = select_messages(conn, "WHERE msgid = ?1 AND conv = ?2", params![id, conv])?;
        let Some(mut m) = rows.pop() else {
            continue;
        };
        decorate(conn, &mut m, viewer)?;
        out.push(TagInfo {
            msgid: m.msgid,
            reply_to: m.reply_to,
            reply_count: m.reply_count,
            reactions: m.reactions,
            edited: m.edited,
            deleted: m.deleted,
            text: (m.edited && !m.deleted).then_some(m.text),
            pinned: m.pinned,
            file: m.file,
            quoted: m.quoted,
            broadcast: m.broadcast,
            previews: m.previews,
        });
    }
    Ok(out)
}

/// A message and its direct replies, if `account` may see its conversation.
/// Invisible and missing parents both return `None`.
pub fn thread(conn: &Connection, account: &str, msgid: &str, limit: u32) -> Result<Option<Thread>> {
    let Some(parent) = get_message_as(conn, msgid, account)? else {
        return Ok(None);
    };
    let Some(conv) = Conv::from_key(&parent.conv) else {
        return Ok(None);
    };
    if !conv.visible_to(conn, account)? {
        return Ok(None);
    }
    let mut replies = select_messages(
        conn,
        "WHERE reply_to = ?1 AND conv = ?2 ORDER BY seq ASC LIMIT ?3",
        params![msgid, parent.conv, i64::from(limit) + 1],
    )?;
    let has_more = replies.len() > limit as usize;
    replies.truncate(limit as usize);
    for m in &mut replies {
        decorate(conn, m, account)?;
    }
    Ok(Some(Thread {
        parent,
        replies,
        has_more,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let conn = open(&dir.path().join("data").join("h.sqlite3")).unwrap();
        (dir, conn)
    }

    fn put(conn: &Connection, msgid: &str, conv: &Conv, account: &str, reply_to: Option<&str>) {
        let target = match conv {
            Conv::Channel(c) => c.clone(),
            Conv::Dm(a, b) => {
                if a.eq_ignore_ascii_case(account) {
                    b.clone()
                } else {
                    a.clone()
                }
            }
        };
        let target_account = match conv {
            Conv::Dm(..) => Some(target.as_str()),
            Conv::Channel(_) => None,
        };
        insert_message(
            conn,
            &NewMessage {
                msgid,
                conv,
                command: "PRIVMSG",
                ts: "2026-12-28T00:00:00.000Z",
                prefix: "x!x@h",
                account: Some(account),
                target: &target,
                target_account,
                text: msgid,
                tags: "{}",
                reply_to,
                broadcast: false,
            },
        )
        .unwrap();
    }

    #[test]
    fn conv_keys_round_trip_and_fold_case() {
        assert_eq!(Conv::dm("Bob", "alice"), Conv::dm("ALICE", "bob"));
        assert_eq!(Conv::channel("#Lab"), Conv::Channel("#lab".into()));
        for c in [Conv::channel("#lab"), Conv::dm("alice", "bob")] {
            assert_eq!(Conv::from_key(&c.key()), Some(c));
        }
        assert_eq!(Conv::from_key("x:y"), None);
        assert_eq!(Conv::from_key("d:nosep"), None);
    }

    #[test]
    fn open_sets_private_permissions_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::set_permissions(&data, Permissions::from_mode(0o755)).unwrap();
        let path = data.join("h.sqlite3");
        drop(open(&path).unwrap());
        let conn = open(&path).unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&data), 0o700);
        assert_eq!(mode(&path), 0o600);
        conn.execute_batch("CREATE TABLE IF NOT EXISTS probe (x)")
            .unwrap();
        drop(conn);
        assert!(open(&path).is_ok());
    }

    #[test]
    fn sessions_table_is_idempotent_and_prunes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("h.sqlite3");
        drop(open(&path).unwrap());
        let conn = open(&path).unwrap(); // second migrate is a no-op
        assert!(has_column(&conn, "sessions", "token_hash").unwrap());
        let h = |c: char| c.to_string().repeat(64);
        session_insert(&conn, &h('a'), "alice", 100, 50, 10).unwrap();
        session_insert(&conn, &h('b'), "bob", 200, 50, 10).unwrap();
        session_insert(&conn, &h('c'), "carol", 300, 50, 10).unwrap();
        let rows = sessions_load(&conn, 150, 10).unwrap();
        assert_eq!(
            rows.iter().map(|r| r.account.as_str()).collect::<Vec<_>>(),
            ["carol", "bob"],
            "live only, latest expiry first"
        );
        assert_eq!(sessions_load(&conn, 0, 1).unwrap().len(), 1, "limit");
        session_touch(&conn, &h('a'), 400).unwrap();
        session_touch(&conn, &h('z'), 400).unwrap(); // unknown: no-op
        sessions_prune(&conn, 250).unwrap();
        let left: Vec<String> = sessions_load(&conn, 0, 10)
            .unwrap()
            .into_iter()
            .map(|r| r.account)
            .collect();
        assert_eq!(left, ["alice", "carol"]);
        session_delete(&conn, &h('c')).unwrap();
        assert_eq!(sessions_load(&conn, 0, 10).unwrap().len(), 1);
        sessions_clear(&conn).unwrap();
        assert!(sessions_load(&conn, 0, 10).unwrap().is_empty());
    }

    #[test]
    fn open_refuses_non_regular_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("h.sqlite3");
        std::fs::create_dir(&path).unwrap();
        assert!(open(&path).is_err());
    }

    #[test]
    fn ingest_state_round_trips() {
        let (_d, conn) = db();
        assert_eq!(load_state(&conn).unwrap(), None);
        save_state(&conn, 10, 99).unwrap();
        save_state(&conn, 20, 99).unwrap();
        assert_eq!(load_state(&conn).unwrap(), Some((20, 99)));
    }

    #[test]
    fn seen_dedups() {
        let (_d, conn) = db();
        assert!(mark_seen(&conn, "a").unwrap());
        assert!(!mark_seen(&conn, "a").unwrap());
    }

    #[test]
    fn membership_is_case_insensitive() {
        let (_d, conn) = db();
        join(&conn, "#Lab", "Alice").unwrap();
        join(&conn, "#lab", "alice").unwrap();
        assert!(is_member(&conn, "#LAB", "ALICE").unwrap());
        leave(&conn, "#lab", "ALICE").unwrap();
        assert!(!is_member(&conn, "#lab", "alice").unwrap());
    }

    #[test]
    fn reactions_group_and_remove() {
        let (_d, conn) = db();
        let c = Conv::channel("#lab");
        put(&conn, "m1", &c, "alice", None);
        add_reaction(&conn, "m1", "alice", "+1").unwrap();
        add_reaction(&conn, "m1", "Alice", "+1").unwrap();
        add_reaction(&conn, "m1", "bob", "+1").unwrap();
        add_reaction(&conn, "m1", "bob", "heart").unwrap();
        let r = reactions(&conn, "m1").unwrap();
        assert_eq!(r.len(), 2);
        assert_eq!(r[0].reaction, "+1");
        assert_eq!(r[0].count, 2);
        assert_eq!(r[0].accounts, vec!["alice", "bob"]);
        remove_reaction(&conn, "m1", "BOB", "+1").unwrap();
        assert_eq!(reactions(&conn, "m1").unwrap()[0].count, 1);
        remove_reaction(&conn, "m1", "bob", "").unwrap();
        assert_eq!(reactions(&conn, "m1").unwrap().len(), 1);
    }

    #[test]
    fn dm_listing_paging_and_privacy() {
        let (_d, conn) = db();
        let ab = Conv::dm("alice", "bob");
        let ac = Conv::dm("alice", "carol");
        put(&conn, "d1", &ab, "alice", None);
        put(&conn, "d2", &ab, "bob", None);
        put(&conn, "x1", &ac, "carol", None);
        put(&conn, "d3", &ab, "alice", Some("d1"));
        add_reaction(&conn, "d1", "bob", "+1").unwrap();

        let list = list_dms(&conn, "ALICE").unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].peer, "bob");
        assert_eq!(list[0].latest.msgid, "d3");
        assert_eq!(list[1].peer, "carol");
        let carol = list_dms(&conn, "carol").unwrap();
        assert_eq!(carol.len(), 1);
        assert_eq!(carol[0].peer, "alice");
        assert!(list_dms(&conn, "dave").unwrap().is_empty());

        let page = dm_page(&conn, "bob", "Alice", None, 2).unwrap().unwrap();
        let ids: Vec<_> = page.messages.iter().map(|m| m.msgid.as_str()).collect();
        assert_eq!(ids, ["d2", "d3"]);
        assert!(page.has_more);
        let older = dm_page(&conn, "bob", "alice", Some("d2"), 2)
            .unwrap()
            .unwrap();
        assert_eq!(older.messages.len(), 1);
        assert_eq!(older.messages[0].msgid, "d1");
        assert_eq!(older.messages[0].reply_count, 1);
        assert_eq!(older.messages[0].reactions[0].accounts, vec!["bob"]);
        assert!(!older.has_more);
        // A cursor from another conversation is not usable and leaks nothing.
        assert!(dm_page(&conn, "bob", "alice", Some("x1"), 2)
            .unwrap()
            .is_none());
        // carol asking for "bob" sees only her own (empty) conversation.
        let none = dm_page(&conn, "carol", "bob", None, 50).unwrap().unwrap();
        assert!(none.messages.is_empty());
    }

    #[test]
    fn peer_name_falls_back_to_conv_key() {
        let m = Message {
            seq: 1,
            conv: Conv::dm("alice", "bob").key(),
            msgid: "m".into(),
            ts: String::new(),
            command: "PRIVMSG".into(),
            prefix: String::new(),
            account: None,
            target: "bob".into(),
            target_account: None,
            text: String::new(),
            tags: Value::Null,
            reply_to: None,
            reply_count: 0,
            reactions: Vec::new(),
            edited: false,
            deleted: false,
            pinned: false,
            file: None,
            file_id: None,
            quote_msgid: None,
            quoted: None,
            broadcast: false,
            previews: Vec::new(),
        };
        assert_eq!(peer_name(&m, "alice"), "bob");
        assert_eq!(peer_name(&m, "bob"), "alice");
        let chan = Message {
            conv: "c:#x".into(),
            ..m.clone()
        };
        assert_eq!(peer_name(&chan, "alice"), "alice");
        let me = Message {
            account: Some("Alice".into()),
            target_account: Some("alice".into()),
            conv: Conv::dm("alice", "alice").key(),
            ..m
        };
        assert_eq!(peer_name(&me, "alice"), "alice");
    }

    #[test]
    fn channel_tags_and_threads() {
        let (_d, conn) = db();
        let lab = Conv::channel("#lab");
        let other = Conv::channel("#other");
        put(&conn, "c1", &lab, "alice", None);
        put(&conn, "c2", &lab, "bob", Some("c1"));
        put(&conn, "c3", &lab, "bob", Some("c1"));
        put(&conn, "o1", &other, "bob", None);
        add_reaction(&conn, "c1", "bob", "+1").unwrap();
        join(&conn, "#lab", "bob").unwrap();

        let ids: Vec<String> = ["c1", "c2", "o1", "nope"].map(String::from).to_vec();
        let tags = channel_tags(&conn, "#LAB", &ids, "bob").unwrap();
        assert_eq!(tags.len(), 2);
        assert_eq!(tags[0].msgid, "c1");
        assert_eq!(tags[0].reply_count, 2);
        assert_eq!(tags[0].reactions[0].reaction, "+1");
        assert_eq!(tags[1].reply_to.as_deref(), Some("c1"));

        let t = thread(&conn, "bob", "c1", 1).unwrap().unwrap();
        assert_eq!(t.parent.msgid, "c1");
        assert_eq!(t.replies.len(), 1);
        assert_eq!(t.replies[0].msgid, "c2");
        assert!(t.has_more);
        assert!(thread(&conn, "carol", "c1", 10).unwrap().is_none());
        assert!(thread(&conn, "bob", "missing", 10).unwrap().is_none());
        assert!(thread(&conn, "bob", "o1", 10).unwrap().is_none());

        let ab = Conv::dm("alice", "bob");
        put(&conn, "d1", &ab, "alice", None);
        assert!(thread(&conn, "Bob", "d1", 10).unwrap().is_some());
        assert!(thread(&conn, "carol", "d1", 10).unwrap().is_none());
        assert_eq!(get_message(&conn, "d1").unwrap().unwrap().text, "d1");
        assert!(get_message(&conn, "zz").unwrap().is_none());
        assert_eq!(message_conv(&conn, "d1").unwrap(), Some(ab.key()));
    }

    #[test]
    fn bad_tags_json_reads_as_empty_object() {
        let (_d, conn) = db();
        let c = Conv::channel("#lab");
        insert_message(
            &conn,
            &NewMessage {
                msgid: "m",
                conv: &c,
                command: "NOTICE",
                ts: "t",
                prefix: "p",
                account: None,
                target: "#lab",
                target_account: None,
                text: "hi",
                tags: "not json",
                reply_to: None,
                broadcast: false,
            },
        )
        .unwrap();
        let m = get_message(&conn, "m").unwrap().unwrap();
        assert_eq!(m.tags, serde_json::json!({}));
        assert!(m.account.is_none());
    }

    #[test]
    fn conv_parse_and_label() {
        assert_eq!(Conv::parse("#Lab", "alice"), Some(Conv::channel("#lab")));
        assert_eq!(Conv::parse("@Bob", "Alice"), Some(Conv::dm("alice", "bob")));
        for bad in [
            "", "#", "@", "lab", "@a b", "#a,b", "@bob@x", "@#x", "@a!b", "#a\u{7}",
        ] {
            assert_eq!(Conv::parse(bad, "alice"), None, "{bad:?}");
        }
        let long = format!("#{}", "a".repeat(MAX_CONV_LEN));
        assert_eq!(Conv::parse(&long, "alice"), None);
        let dm = Conv::dm("alice", "bob");
        assert_eq!(dm.label("ALICE"), "@bob");
        assert_eq!(dm.label("bob"), "@alice");
        assert_eq!(Conv::dm("alice", "alice").label("alice"), "@alice");
        assert_eq!(Conv::channel("#Lab").label("x"), "#lab");
    }

    #[test]
    fn migrations_are_guarded_and_run_once() {
        let (_d, conn) = db();
        assert!(has_column(&conn, "messages", "edited").unwrap());
        assert!(!has_column(&conn, "messages", "nope").unwrap());
        add_column(&conn, "messages", "edited", "INTEGER NOT NULL DEFAULT 0").unwrap();
        add_column(&conn, "members", "probe", "TEXT").unwrap();
        assert!(has_column(&conn, "members", "probe").unwrap());
        let mut runs = 0;
        assert!(once(&conn, "probe", |_| {
            runs += 1;
            Ok(())
        })
        .unwrap());
        assert!(!once(&conn, "probe", |_| {
            runs += 1;
            Ok(())
        })
        .unwrap());
        assert_eq!(runs, 1);
    }

    #[test]
    fn upgrade_from_slice_4_schema() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old.sqlite3");
        {
            let old = Connection::open(&path).unwrap();
            old.execute_batch(SCHEMA).unwrap();
            old.execute_batch(
                "INSERT INTO messages (msgid, conv, command, ts, prefix, account, target,
                                       text, tags, reply_to) VALUES
                   ('c1', 'c:#lab', 'PRIVMSG', '2026-12-28T00:00:00.000Z', 'p', 'alice',
                    '#lab', 'hello @bob', '{}', NULL),
                   ('c2', 'c:#lab', 'PRIVMSG', '2026-12-28T00:00:01.000Z', 'p', 'bob',
                    '#lab', 're', '{}', 'c1'),
                   ('c3', 'c:#lab', 'PRIVMSG', '2026-12-28T00:00:02.000Z', 'p', 'alice',
                    '#lab', 're re', '{}', 'c2');
                 INSERT INTO members VALUES ('#lab', 'alice'), ('#lab', 'bob');
                 INSERT INTO reactions (msgid, account_key, account, reaction)
                   VALUES ('c1', 'bob', 'bob', '+1');",
            )
            .unwrap();
        }
        for _ in 0..2 {
            let conn = open(&path).unwrap();
            let m = get_message(&conn, "c3").unwrap().unwrap();
            assert_eq!(m.reply_to.as_deref(), Some("c1"), "re-rooted");
            assert!(!m.edited && !m.deleted && !m.pinned && m.file.is_none());
            let q = crate::search::parse_query("hello").unwrap();
            let (hits, _) = crate::search::search(&conn, "alice", &q, None, 10, 0).unwrap();
            assert_eq!(hits.len(), 1, "search backfilled once");
            let lab = Conv::channel("#lab");
            assert_eq!(
                crate::unread::summary(&conn, "alice", &lab).unwrap().unread,
                0
            );
            let f = crate::activity::feed(&conn, "alice", None, 50).unwrap();
            assert_eq!(f.items.len(), 2, "reply and reaction");
            assert_eq!(f.unread, 0);
            let f = crate::activity::feed(&conn, "bob", None, 50).unwrap();
            assert_eq!(f.items.len(), 2, "mention and reply");
        }
    }

    #[test]
    fn helpers_for_features() {
        let (_d, conn) = db();
        let lab = Conv::channel("#lab");
        put(&conn, "c1", &lab, "alice", None);
        let dup = NewMessage {
            msgid: "c1",
            conv: &lab,
            command: "PRIVMSG",
            ts: "t",
            prefix: "p",
            account: None,
            target: "#lab",
            target_account: None,
            text: "x",
            tags: "{}",
            reply_to: None,
            broadcast: false,
        };
        assert_eq!(insert_message(&conn, &dup).unwrap(), None);
        add_reaction(&conn, "c1", "bob", "+1").unwrap();
        assert_eq!(reaction_values(&conn, "c1", "+1").unwrap(), (1, true));
        assert_eq!(reaction_values(&conn, "c1", "x").unwrap(), (1, false));
        assert_eq!(reaction_values(&conn, "zz", "x").unwrap(), (0, false));
        join(&conn, "#lab", "alice").unwrap();
        join(&conn, "#b", "Alice").unwrap();
        assert_eq!(channels_of(&conn, "ALICE").unwrap(), ["#b", "#lab"]);
        assert!(channels_of(&conn, "bob").unwrap().is_empty());
        let (conv, m) = visible_message(&conn, "alice", "c1").unwrap().unwrap();
        assert_eq!((conv, m.msgid.as_str()), (lab.clone(), "c1"));
        assert!(visible_message(&conn, "bob", "c1").unwrap().is_none());
        assert!(visible_message(&conn, "alice", "zz").unwrap().is_none());
        assert!(context(&conn, &lab.key(), "zz", 5, "alice")
            .unwrap()
            .is_none());
        let r = message_ref(&conn, "c1").unwrap().unwrap();
        assert_eq!(r.conv, lab.key());
        assert_eq!(r.account.as_deref(), Some("alice"));
        assert!(!r.deleted);
        assert!(message_ref(&conn, "zz").unwrap().is_none());
        assert_eq!(seq_in_conv(&conn, "c1", &lab.key()).unwrap(), Some(r.seq));
        assert_eq!(seq_in_conv(&conn, "c1", "c:#other").unwrap(), None);
        conn.execute("UPDATE messages SET conv = 'x:bad' WHERE msgid = 'c1'", [])
            .unwrap();
        assert!(visible_message(&conn, "alice", "c1").unwrap().is_none());
    }
}
