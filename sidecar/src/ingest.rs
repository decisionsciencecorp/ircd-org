//! Event log tailer (dsc-ircd `docs/EVENT-LOG.md` section 11).
//!
//! The log is opened read-only. The byte offset of the end of the last
//! complete line, and the file's inode, are saved in the same SQLite
//! transaction as the rows that line produced. A shorter file or a new inode
//! restarts at offset 0; `msgid` de-duplication makes the replay harmless.

use std::fs::File;
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use anyhow::Result;
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::activity::{self, Event};
use crate::edits::{self, DELETE_TAG, EDIT_TAG};
use crate::store::{self, Conv, NewMessage};
use crate::{changes, channel_meta, files, ops, push, quotes, renames, threads, unread};

/// Most bytes read from the log per poll. A record is far smaller.
pub const MAX_CHUNK: usize = 4 * 1024 * 1024;
/// Longest accepted reaction value, in bytes.
pub const MAX_REACTION_BYTES: usize = 32;
/// Most distinct reaction values on one message.
pub const MAX_DISTINCT_REACTIONS: i64 = 20;
/// Links a message to an upload (`files` module).
pub const FILE_TAG: &str = "+dsc/file";
/// A thread reply also sent to the conversation ("Also send to #channel").
/// Present (any value, usually empty) on the reply itself.
pub const BROADCAST_TAG: &str = "+dsc/broadcast";

const REPLY_TAGS: &[&str] = &["+draft/reply", "+reply"];
const REACT_TAGS: &[&str] = &["+draft/react", "+react"];
const UNREACT_TAGS: &[&str] = &["+draft/unreact", "+unreact"];
const TYPING_TAG: &str = "+typing";

/// One v1 event-log record. Unknown fields are ignored; a missing
/// `target_account` (older writers) reads as `null`.
#[derive(Debug, Deserialize)]
struct Record {
    #[serde(default)]
    msgid: String,
    #[serde(default)]
    ts: String,
    command: String,
    #[serde(default)]
    prefix: String,
    #[serde(default)]
    account: Option<String>,
    target: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    tags: Map<String, Value>,
    #[serde(default)]
    target_account: Option<String>,
}

/// What one log line did to the store.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Applied {
    Message,
    Reply,
    Reaction,
    Unreaction,
    /// `+dsc/edit` replaced a message's text.
    Edited,
    /// `+dsc/delete` deleted a message.
    Deleted,
    Joined,
    Left,
    /// `OP` / `DEOP` changed (or confirmed) a member's operator status.
    OpChanged,
    /// `ARCHIVE` / `UNARCHIVE` set or cleared a channel's archive state.
    Archived,
    /// `RENAME` moved a channel to its new name (`renames`).
    Renamed,
    Duplicate,
    /// Valid record the sidecar does not keep (typing, unauthenticated DM,
    /// orphan or cross-conversation reaction, reaction over the limits,
    /// edit or delete by someone other than the author, unknown command, ...).
    Dropped,
    /// Not a JSON object, or missing required fields.
    Malformed,
    UnknownVersion,
}

fn tag<'a>(tags: &'a Map<String, Value>, names: &[&str]) -> Option<&'a str> {
    names
        .iter()
        .find_map(|n| tags.get(*n).and_then(Value::as_str))
}

fn non_empty(s: Option<String>) -> Option<String> {
    s.filter(|v| !v.is_empty())
}

fn is_channel(target: &str) -> bool {
    target.starts_with('#')
}

/// Conversation a message or tag event belongs to. DMs need both accounts.
fn conversation(target: &str, account: Option<&str>, target_account: Option<&str>) -> Option<Conv> {
    if is_channel(target) {
        return Some(Conv::channel(target));
    }
    Some(Conv::dm(account?, target_account?))
}

/// Apply one log line (without its trailing newline) inside the caller's
/// transaction. Only database errors are returned as `Err`.
pub fn apply_line(conn: &Connection, line: &[u8]) -> Result<Applied> {
    let value: Value = match serde_json::from_slice(line) {
        Ok(v) => v,
        Err(_) => return Ok(Applied::Malformed),
    };
    let Some(obj) = value.as_object() else {
        return Ok(Applied::Malformed);
    };
    if obj.get("v").and_then(Value::as_u64) != Some(1) {
        return Ok(Applied::UnknownVersion);
    }
    let mut rec: Record = match serde_json::from_value(value) {
        Ok(r) => r,
        Err(_) => return Ok(Applied::Malformed),
    };
    let account = non_empty(rec.account.clone());
    let target_account = non_empty(rec.target_account.clone());
    let command = rec.command.to_ascii_uppercase();
    // An earlier name of a renamed channel means the channel (a message
    // accepted just before a rename can be logged after its RENAME record).
    if command != "RENAME" && is_channel(&rec.target) {
        if let Some(now) = renames::route_target(conn, &rec.target)? {
            rec.target = now;
        }
    }
    match command.as_str() {
        "JOIN" | "PART" | "KICK" => {
            let Some(account) = account else {
                return Ok(Applied::Dropped);
            };
            if !is_channel(&rec.target) {
                return Ok(Applied::Dropped);
            }
            if !rec.msgid.is_empty() && !store::mark_seen(conn, &rec.msgid)? {
                return Ok(Applied::Duplicate);
            }
            if command == "JOIN" {
                store::join(conn, &rec.target, &account)?;
                unread::on_join(conn, &rec.target, &account)?;
                // Org mode: the server-set `dsc/op` tag states the status.
                ops::on_join(conn, &rec.target, &account, &rec.tags)?;
                Ok(Applied::Joined)
            } else {
                store::leave(conn, &rec.target, &account)?;
                ops::on_leave(conn, &rec.target, &account)?;
                Ok(Applied::Left)
            }
        }
        // Org-mode operator records (section 4.3): not membership changes.
        "OP" | "DEOP" => {
            let Some(account) = account else {
                return Ok(Applied::Dropped);
            };
            if !is_channel(&rec.target) {
                return Ok(Applied::Dropped);
            }
            // Marked seen before the membership check, so a replay never
            // applies an `OP` that was ignored the first time.
            if !rec.msgid.is_empty() && !store::mark_seen(conn, &rec.msgid)? {
                return Ok(Applied::Duplicate);
            }
            if ops::on_mode(conn, &rec.target, &account, command == "OP")? {
                Ok(Applied::OpChanged)
            } else {
                Ok(Applied::Dropped)
            }
        }
        // Org-mode archive records (section 4.2): `account` is the operator
        // who acted. Not membership changes.
        "ARCHIVE" | "UNARCHIVE" => {
            if !is_channel(&rec.target) {
                return Ok(Applied::Dropped);
            }
            if !rec.msgid.is_empty() && !store::mark_seen(conn, &rec.msgid)? {
                return Ok(Applied::Duplicate);
            }
            if command == "ARCHIVE" {
                channel_meta::on_archive(conn, &rec.target, account.as_deref(), &rec.ts)?;
            } else {
                channel_meta::on_unarchive(conn, &rec.target)?;
            }
            Ok(Applied::Archived)
        }
        // Org-mode rename records (section 4.4): `target` is now called
        // `text`. Not a membership change; `account` is the operator.
        "RENAME" => {
            if !is_channel(&rec.target) || !is_channel(&rec.text) {
                return Ok(Applied::Dropped);
            }
            if !rec.msgid.is_empty() && !store::mark_seen(conn, &rec.msgid)? {
                return Ok(Applied::Duplicate);
            }
            if renames::on_rename(conn, &rec.target, &rec.text, account.as_deref(), &rec.ts)? {
                Ok(Applied::Renamed)
            } else {
                Ok(Applied::Dropped)
            }
        }
        "PRIVMSG" | "NOTICE" => apply_message(
            conn,
            &rec,
            &command,
            account.as_deref(),
            target_account.as_deref(),
        ),
        "TAGMSG" => apply_tagmsg(conn, &rec, account.as_deref(), target_account.as_deref()),
        _ => Ok(Applied::Dropped),
    }
}

fn apply_message(
    conn: &Connection,
    rec: &Record,
    command: &str,
    account: Option<&str>,
    target_account: Option<&str>,
) -> Result<Applied> {
    if rec.msgid.is_empty() {
        return Ok(Applied::Malformed);
    }
    let Some(conv) = conversation(&rec.target, account, target_account) else {
        return Ok(Applied::Dropped);
    };
    let conv_key = conv.key();
    // End-to-end encrypted (`+dsc/e2e`): the text is an envelope nobody here
    // can read. Stored and served as is; kept out of search, mentions,
    // keyword alerts, link previews, push text, and quotes.
    let encrypted = crate::e2ee::is_encrypted(&rec.tags);
    if command == "PRIVMSG" {
        if let Some(target) = tag(&rec.tags, &[EDIT_TAG]).filter(|t| !t.is_empty()) {
            // An edit keeps the message's encryption state (never plain text
            // over an envelope, never an envelope over plain text).
            if !crate::e2ee::edit_allowed(conn, target, encrypted)? {
                return Ok(Applied::Dropped);
            }
            let applied =
                edits::apply_edit(conn, &rec.msgid, &conv_key, account, target, &rec.text)?;
            if applied == Applied::Edited && encrypted {
                if let Some(r) = store::message_ref(conn, target)? {
                    crate::search::unindex(conn, r.seq)?;
                }
            }
            return Ok(applied);
        }
    }
    if !store::mark_seen(conn, &rec.msgid)? {
        return Ok(Applied::Duplicate);
    }
    // Threads are one level deep: a reply to a reply joins the root's thread.
    let mut reply_to = None;
    if command == "PRIVMSG" {
        if let Some(parent) = tag(&rec.tags, REPLY_TAGS) {
            if let Some(p) = store::message_ref(conn, parent)? {
                if p.conv == conv_key {
                    reply_to = Some(p.reply_to.unwrap_or_else(|| parent.to_string()));
                }
            }
        }
    }
    let mut tags = rec.tags.clone();
    tags.remove(TYPING_TAG);
    // A forward keeps only a well-formed source msgid; anything else is dropped.
    let quote = if command == "PRIVMSG" {
        quotes::source_of(&rec.msgid, tag(&rec.tags, &[quotes::QUOTE_TAG]))
    } else {
        None
    };
    if quote.is_none() {
        tags.remove(quotes::QUOTE_TAG);
    }
    // Only a real thread reply can also go to the conversation.
    let broadcast = reply_to.is_some() && rec.tags.contains_key(BROADCAST_TAG);
    if !broadcast {
        tags.remove(BROADCAST_TAG);
    }
    let tags = Value::Object(tags).to_string();
    let seq = store::insert_message(
        conn,
        &NewMessage {
            msgid: &rec.msgid,
            conv: &conv,
            command,
            ts: &rec.ts,
            prefix: &rec.prefix,
            account,
            target: &rec.target,
            target_account: if is_channel(&rec.target) {
                None
            } else {
                target_account
            },
            text: &rec.text,
            tags: &tags,
            reply_to: reply_to.as_deref(),
            broadcast,
        },
    )?;
    if let (Some(seq), true) = (seq, encrypted) {
        crate::search::unindex(conn, seq)?;
    }
    if let (Some(seq), Some(source)) = (seq, quote) {
        quotes::attach(conn, seq, source)?;
    }
    if let (Some(seq), Some(sender)) = (seq, account) {
        if command == "PRIVMSG" {
            if let Some(file) = tag(&rec.tags, &[FILE_TAG]) {
                files::attach(conn, &rec.msgid, file, &conv_key, sender)?;
            }
        }
        unread::advance(conn, sender, &conv_key, seq)?;
        if command == "PRIVMSG" {
            if let Some(state) = tag(&rec.tags, &[crate::e2ee::STATE_TAG]) {
                crate::e2ee::record_dm_state(conn, &conv, sender, state, &rec.msgid, &rec.ts)?;
            }
        }
        // Nothing to parse in an envelope: no mentions, no keywords.
        let words: &str = if encrypted { "" } else { &rec.text };
        // Before Activity: the follow rule reads this message's mentions,
        // and a reply re-follows a thread its sender had unfollowed.
        threads::on_message(conn, &conv, &rec.msgid, sender, words, reply_to.as_deref())?;
        let event = Event {
            conv: &conv,
            msgid: &rec.msgid,
            actor: sender,
            ts: &rec.ts,
            read: false,
        };
        // Broadcast words (`@channel`, `@everyone`, `@here`) count in a
        // channel PRIVMSG only; a NOTICE never pages a whole channel.
        let broadcasts = command == "PRIVMSG";
        activity::on_message(conn, &event, words, reply_to.as_deref(), broadcasts)?;
        if command == "PRIVMSG" {
            push::on_message(
                conn,
                &conv,
                &rec.msgid,
                sender,
                &rec.ts,
                reply_to.as_deref(),
                broadcast,
            )?;
        }
    }
    Ok(if reply_to.is_some() {
        Applied::Reply
    } else {
        Applied::Message
    })
}

fn apply_tagmsg(
    conn: &Connection,
    rec: &Record,
    account: Option<&str>,
    target_account: Option<&str>,
) -> Result<Applied> {
    if let Some(target) = tag(&rec.tags, &[DELETE_TAG]).filter(|t| !t.is_empty()) {
        if rec.msgid.is_empty() {
            return Ok(Applied::Malformed);
        }
        let Some(conv) = conversation(&rec.target, account, target_account) else {
            return Ok(Applied::Dropped);
        };
        return edits::apply_delete(conn, &rec.msgid, &conv.key(), account, target);
    }
    let react = tag(&rec.tags, REACT_TAGS).filter(|r| !r.is_empty());
    let unreact = tag(&rec.tags, UNREACT_TAGS);
    if react.is_none() && unreact.is_none() {
        // Typing and every other tag-only event stay ephemeral.
        return Ok(Applied::Dropped);
    }
    if rec.msgid.is_empty() {
        return Ok(Applied::Malformed);
    }
    let (Some(parent), Some(sender)) = (tag(&rec.tags, REPLY_TAGS), account) else {
        return Ok(Applied::Dropped);
    };
    let Some(conv) = conversation(&rec.target, account, target_account) else {
        return Ok(Applied::Dropped);
    };
    match store::message_ref(conn, parent)? {
        Some(p) if p.conv == conv.key() && !p.deleted => {}
        _ => return Ok(Applied::Dropped),
    }
    if let Some(r) = react {
        if r.len() > MAX_REACTION_BYTES {
            return Ok(Applied::Dropped);
        }
        let (distinct, present) = store::reaction_values(conn, parent, r)?;
        if !present && distinct >= MAX_DISTINCT_REACTIONS {
            return Ok(Applied::Dropped);
        }
    }
    if !store::mark_seen(conn, &rec.msgid)? {
        return Ok(Applied::Duplicate);
    }
    let mut applied = Applied::Unreaction;
    if let Some(r) = unreact {
        store::remove_reaction(conn, parent, sender, r)?;
        activity::on_unreaction(conn, parent, sender, r)?;
    }
    if let Some(r) = react {
        store::add_reaction(conn, parent, sender, r)?;
        let event = Event {
            conv: &conv,
            msgid: parent,
            actor: sender,
            ts: &rec.ts,
            read: false,
        };
        activity::on_reaction(conn, &event, r)?;
        applied = Applied::Reaction;
    }
    Ok(applied)
}

/// Result of one poll.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Poll {
    /// Complete lines consumed.
    pub lines: usize,
    /// More data was already available; poll again without sleeping.
    pub more: bool,
}

/// The channel of a record (for change hints), and a rename's new name.
#[derive(Deserialize)]
struct TargetOnly {
    target: String,
    #[serde(default)]
    text: String,
}

/// The change hint a record that `applied` makes, if any: membership,
/// operator, and archive changes are `channel-meta` (and, for a group DM,
/// `group-dms`) for that channel; a rename is `channel-rename` and
/// `channel-meta` for the new name (its members, once committed).
pub fn change_hints(applied: Applied, line: &[u8]) -> Vec<(&'static str, Conv)> {
    if applied == Applied::Renamed {
        return match serde_json::from_slice::<TargetOnly>(line) {
            Ok(rec) if is_channel(&rec.text) => {
                let conv = Conv::channel(&rec.text);
                vec![
                    (changes::topic::CHANNEL_RENAME, conv.clone()),
                    (changes::topic::CHANNEL_META, conv),
                ]
            }
            _ => Vec::new(),
        };
    }
    if !matches!(
        applied,
        Applied::Joined | Applied::Left | Applied::OpChanged | Applied::Archived
    ) {
        return Vec::new();
    }
    let Ok(rec) = serde_json::from_slice::<TargetOnly>(line) else {
        return Vec::new();
    };
    if !is_channel(&rec.target) {
        return Vec::new();
    }
    let conv = Conv::channel(&rec.target);
    let mut out = vec![(changes::topic::CHANNEL_META, conv.clone())];
    if crate::group_dms::is_group_dm_name(&rec.target) {
        out.push((changes::topic::GROUP_DMS, conv));
    }
    out
}

/// Reads new complete lines from the event log into the store.
pub struct Tailer {
    path: PathBuf,
    conn: Connection,
    max_chunk: usize,
    changes: Option<Arc<changes::Hub>>,
    /// Link previews are on: queue jobs and wake the worker.
    previews: Option<Arc<tokio::sync::Notify>>,
}

impl Tailer {
    pub fn new(path: PathBuf, conn: Connection) -> Self {
        Self {
            path,
            conn,
            max_chunk: MAX_CHUNK,
            changes: None,
            previews: None,
        }
    }

    /// Queue link preview jobs for fresh messages with links (in the same
    /// transaction) and wake the worker after each commit.
    pub fn with_previews(mut self, wake: Option<Arc<tokio::sync::Notify>>) -> Self {
        self.previews = wake;
        self
    }

    /// Publish change hints for what each poll applied, after it commits.
    pub fn with_changes(mut self, hub: Option<Arc<changes::Hub>>) -> Self {
        self.changes = hub;
        self
    }

    /// Override the per-poll read size (tests).
    pub fn with_max_chunk(mut self, max_chunk: usize) -> Self {
        self.max_chunk = max_chunk.max(1);
        self
    }

    /// Read and apply whatever complete lines are available now.
    /// A missing log file is not an error: there is just nothing to read yet.
    pub fn poll_once(&mut self) -> Result<Poll> {
        let mut file = match File::open(&self.path) {
            Ok(f) => f,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Poll::default()),
            Err(e) => return Err(e.into()),
        };
        let meta = file.metadata()?;
        let inode = meta.ino();
        let len = meta.len();
        let saved = store::load_state(&self.conn)?;
        let mut offset = match saved {
            Some((off, ino)) if ino == inode && off <= len => off,
            Some(_) => {
                tracing::info!(
                    path = %self.path.display(),
                    "event log replaced or truncated; reading from the start"
                );
                0
            }
            None => 0,
        };
        if offset == len {
            if saved != Some((offset, inode)) {
                store::save_state(&self.conn, offset, inode)?;
            }
            return Ok(Poll::default());
        }
        file.seek(SeekFrom::Start(offset))?;
        let want = (len - offset).min(self.max_chunk as u64);
        let mut buf = Vec::with_capacity(want as usize);
        (&mut file).take(want).read_to_end(&mut buf)?;
        let more = offset + (buf.len() as u64) < len;

        let consumed = match buf.iter().rposition(|&b| b == b'\n') {
            Some(i) => i + 1,
            None if buf.len() >= self.max_chunk => {
                // One line longer than a whole chunk cannot be a real record.
                // Step over it; the rest of it parses as malformed and is skipped.
                tracing::warn!(offset, "skipping oversized event log line");
                buf.len()
            }
            None => {
                // Partial last line: wait for the writer to finish it.
                if saved != Some((offset, inode)) {
                    store::save_state(&self.conn, offset, inode)?;
                }
                return Ok(Poll::default());
            }
        };

        let tx = self.conn.transaction()?;
        let now = crate::push::now_ms();
        let mut queued = false;
        let mut lines = 0;
        let mut hints: Vec<(&'static str, Conv)> = Vec::new();
        let mut line_start = offset;
        for line in buf[..consumed].split(|&b| b == b'\n') {
            let line_offset = line_start;
            line_start += line.len() as u64 + 1;
            if line.is_empty() {
                continue;
            }
            lines += 1;
            let applied = apply_line(&tx, line)?;
            if self.previews.is_some() {
                // Only a queue row: ingest never waits on a fetch.
                if let Some(msgid) = crate::previews::job_for(applied, line, now) {
                    queued |= crate::previews::enqueue(&tx, &msgid, now)?;
                }
            }
            if self.changes.is_some() {
                for h in change_hints(applied, line) {
                    if !hints.contains(&h) {
                        hints.push(h);
                    }
                }
            }
            match applied {
                Applied::Malformed => {
                    tracing::debug!(offset = line_offset, "skipping malformed event log line")
                }
                Applied::UnknownVersion => tracing::warn!(
                    offset = line_offset,
                    "skipping event log record with unknown version"
                ),
                _ => {}
            }
        }
        offset += consumed as u64;
        store::save_state(&tx, offset, inode)?;
        tx.commit()?;
        // Hints only after the commit, so a refetch sees the new state.
        if let Some(hub) = &self.changes {
            for (topic, conv) in hints {
                hub.publish(topic, changes::Scope::Conv(conv));
            }
        }
        if let (true, Some(wake)) = (queued, &self.previews) {
            wake.notify_one();
        }
        Ok(Poll { lines, more })
    }
}

/// Background ingest thread. Stop it with [`IngestHandle::stop`].
pub struct IngestHandle {
    stop: Arc<AtomicBool>,
    thread: JoinHandle<()>,
}

impl IngestHandle {
    /// Signal the thread and wait for it to finish its current poll.
    pub fn stop(self) {
        self.stop.store(true, Ordering::SeqCst);
        self.thread.thread().unpark();
        let _ = self.thread.join();
    }
}

/// Start tailing `path` on a dedicated thread, polling every `poll`.
pub fn spawn(path: PathBuf, conn: Connection, poll: Duration) -> Result<IngestHandle> {
    spawn_with_changes(path, conn, poll, None)
}

/// Like [`spawn`], publishing change hints to `changes`.
pub fn spawn_with_changes(
    path: PathBuf,
    conn: Connection,
    poll: Duration,
    changes: Option<Arc<changes::Hub>>,
) -> Result<IngestHandle> {
    spawn_with(path, conn, poll, changes, None)
}

/// Like [`spawn_with_changes`], also queueing link preview jobs and waking
/// `previews` (the preview worker) when link previews are on.
pub fn spawn_with(
    path: PathBuf,
    conn: Connection,
    poll: Duration,
    changes: Option<Arc<changes::Hub>>,
    previews: Option<Arc<tokio::sync::Notify>>,
) -> Result<IngestHandle> {
    let stop = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&stop);
    let thread = std::thread::Builder::new()
        .name("toight-sidecar-ingest".into())
        .spawn(move || {
            let mut tailer = Tailer::new(path, conn)
                .with_changes(changes)
                .with_previews(previews);
            while !flag.load(Ordering::SeqCst) {
                match tailer.poll_once() {
                    Ok(p) if p.more => continue,
                    Ok(_) => {}
                    Err(e) => tracing::warn!(error = %e, "event log ingest failed; retrying"),
                }
                std::thread::park_timeout(poll);
            }
        })?;
    Ok(IngestHandle { stop, thread })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    fn db(dir: &std::path::Path) -> Connection {
        store::open(&dir.join("db").join("h.sqlite3")).unwrap()
    }

    fn rec(msgid: &str, command: &str, account: Option<&str>, target: &str) -> Value {
        json!({
            "v": 1,
            "ts": "2026-12-28T15:04:05.123Z",
            "msgid": msgid,
            "command": command,
            "prefix": "n!u@h",
            "account": account,
            "target": target,
            "text": "",
            "tags": {},
        })
    }

    fn dm(msgid: &str, from: &str, to: &str, text: &str) -> Value {
        let mut v = rec(msgid, "PRIVMSG", Some(from), to);
        v["target_account"] = Value::from(to);
        v["text"] = Value::from(text);
        v
    }

    fn with_tags(mut v: Value, tags: Value) -> Value {
        v["tags"] = tags;
        v
    }

    fn apply(conn: &Connection, v: &Value) -> Applied {
        apply_line(conn, v.to_string().as_bytes()).unwrap()
    }

    #[test]
    fn rejects_garbage_and_unknown_versions() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db(dir.path());
        assert_eq!(apply_line(&conn, b"{not json").unwrap(), Applied::Malformed);
        assert_eq!(apply_line(&conn, b"[1,2]").unwrap(), Applied::Malformed);
        assert_eq!(
            apply_line(&conn, br#"{"v":1,"command":"PRIVMSG"}"#).unwrap(),
            Applied::Malformed
        );
        assert_eq!(
            apply_line(&conn, br##"{"v":2,"command":"PRIVMSG","target":"#a"}"##).unwrap(),
            Applied::UnknownVersion
        );
        assert_eq!(
            apply_line(&conn, br##"{"command":"PRIVMSG","target":"#a"}"##).unwrap(),
            Applied::UnknownVersion
        );
        let mut no_id = rec("", "PRIVMSG", Some("a"), "#lab");
        assert_eq!(apply(&conn, &no_id), Applied::Malformed);
        no_id["command"] = Value::from("MODE");
        assert_eq!(apply(&conn, &no_id), Applied::Dropped);
    }

    #[test]
    fn channel_messages_notices_and_dedup() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db(dir.path());
        let mut m = rec("dsc1", "PRIVMSG", None, "#Lab");
        m["text"] = Value::from("hello");
        m["extra_future_field"] = Value::from(true);
        assert_eq!(apply(&conn, &m), Applied::Message);
        assert_eq!(apply(&conn, &m), Applied::Duplicate);
        let n = rec("dse-1-1", "notice", Some("alice"), "#lab");
        assert_eq!(apply(&conn, &n), Applied::Message);
        let got = store::get_message(&conn, "dse-1-1").unwrap().unwrap();
        assert_eq!(got.command, "NOTICE");
        assert_eq!(got.conv, "c:#lab");
        assert!(got.target_account.is_none());
        let got = store::get_message(&conn, "dsc1").unwrap().unwrap();
        assert_eq!(got.text, "hello");
        assert!(got.account.is_none());
    }

    #[test]
    fn multiline_records_keep_their_line_breaks() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db(dir.path());
        // EVENT-LOG.md section 13: one record whose text is the combined
        // value, LFs included (JSON-escaped on the wire).
        let line = br##"{"v":1,"ts":"2026-12-29T10:00:00.000Z","msgid":"dsc4190","command":"PRIVMSG","prefix":"alice!alice@dsc.local","account":"alice","target_account":null,"target":"#lab","text":"  hello  \n\nhow is everyone?","tags":{"+note":"x"}}"##;
        assert_eq!(apply_line(&conn, line).unwrap(), Applied::Message);
        let got = store::get_message(&conn, "dsc4190").unwrap().unwrap();
        assert_eq!(got.text, "  hello  \n\nhow is everyone?");
        let hits = |word: &str| -> i64 {
            conn.query_row(
                "SELECT count(*) FROM messages_fts WHERE messages_fts MATCH ?1",
                [word],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(hits("everyone"), 1, "search sees words after a line break");
        assert_eq!(hits("hello"), 1);

        // A multiline edit replaces the whole text.
        let mut edit = with_tags(
            rec("dse-2", "PRIVMSG", Some("alice"), "#lab"),
            json!({"+dsc/edit": "dsc4190"}),
        );
        edit["text"] = Value::from("new\n\nparagraphs");
        assert_eq!(apply(&conn, &edit), Applied::Edited);
        let got = store::get_message(&conn, "dsc4190").unwrap().unwrap();
        assert_eq!(got.text, "new\n\nparagraphs");
        assert_eq!(hits("paragraphs"), 1);
        assert_eq!(hits("everyone"), 0);
    }

    #[test]
    fn dms_need_both_accounts() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db(dir.path());
        // Missing target_account (older writer) reads as null.
        let legacy = rec("d0", "PRIVMSG", Some("alice"), "bob");
        assert_eq!(apply(&conn, &legacy), Applied::Dropped);
        let anon = {
            let mut v = dm("d1", "alice", "bob", "x");
            v["account"] = Value::Null;
            v
        };
        assert_eq!(apply(&conn, &anon), Applied::Dropped);
        let empty = {
            let mut v = dm("d2", "alice", "bob", "x");
            v["target_account"] = Value::from("");
            v
        };
        assert_eq!(apply(&conn, &empty), Applied::Dropped);
        assert_eq!(
            apply(&conn, &dm("d3", "Alice", "BOB", "hi")),
            Applied::Message
        );
        let got = store::get_message(&conn, "d3").unwrap().unwrap();
        assert_eq!(got.conv, Conv::dm("alice", "bob").key());
        assert_eq!(got.target_account.as_deref(), Some("BOB"));
        // Dropped records are not marked seen, so nothing blocks a later fix-up.
        assert!(store::mark_seen(&conn, "d0").unwrap());
    }

    #[test]
    fn replies_only_within_the_same_conversation() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db(dir.path());
        apply(&conn, &rec("c1", "PRIVMSG", Some("alice"), "#lab"));
        apply(&conn, &dm("d1", "alice", "bob", "dm"));
        let r1 = with_tags(
            rec("c2", "PRIVMSG", Some("bob"), "#LAB"),
            json!({"+draft/reply": "c1", "+typing": "active"}),
        );
        assert_eq!(apply(&conn, &r1), Applied::Reply);
        let stored = store::get_message(&conn, "c2").unwrap().unwrap();
        assert_eq!(stored.reply_to.as_deref(), Some("c1"));
        assert!(stored.tags.get("+typing").is_none(), "typing never stored");
        assert_eq!(stored.tags["+draft/reply"], "c1");
        let r2 = with_tags(dm("d2", "bob", "alice", "re"), json!({"+reply": "d1"}));
        assert_eq!(apply(&conn, &r2), Applied::Reply);
        // Cross-conversation: stored as a plain message, reference ignored.
        let cross = with_tags(
            rec("c3", "PRIVMSG", Some("bob"), "#lab"),
            json!({"+draft/reply": "d1"}),
        );
        assert_eq!(apply(&conn, &cross), Applied::Message);
        assert!(store::get_message(&conn, "c3")
            .unwrap()
            .unwrap()
            .reply_to
            .is_none());
        // NOTICE replies are not threads.
        let notice = with_tags(
            rec("c4", "NOTICE", Some("bob"), "#lab"),
            json!({"+draft/reply": "c1"}),
        );
        assert_eq!(apply(&conn, &notice), Applied::Message);
        assert_eq!(store::reply_count(&conn, "c1").unwrap(), 1);
    }

    #[test]
    fn broadcast_replies_also_reach_the_conversation() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db(dir.path());
        apply(&conn, &rec("c1", "PRIVMSG", Some("alice"), "#lab"));
        let b = with_tags(
            rec("c2", "PRIVMSG", Some("bob"), "#lab"),
            json!({"+draft/reply": "c1", "+dsc/broadcast": ""}),
        );
        assert_eq!(apply(&conn, &b), Applied::Reply);
        apply(
            &conn,
            &with_tags(
                rec("c3", "PRIVMSG", Some("bob"), "#lab"),
                json!({"+draft/reply": "c1"}),
            ),
        );
        // On a top-level message the tag means nothing and is not kept.
        let top = with_tags(
            rec("c4", "PRIVMSG", Some("bob"), "#lab"),
            json!({"+dsc/broadcast": ""}),
        );
        assert_eq!(apply(&conn, &top), Applied::Message);
        let got = store::get_message(&conn, "c2").unwrap().unwrap();
        assert!(got.broadcast);
        assert_eq!(got.reply_to.as_deref(), Some("c1"));
        assert_eq!(got.tags["+dsc/broadcast"], "");
        let plain = store::get_message(&conn, "c4").unwrap().unwrap();
        assert!(!plain.broadcast);
        assert!(plain.tags.get("+dsc/broadcast").is_none());
        assert!(!store::get_message(&conn, "c3").unwrap().unwrap().broadcast);

        // The main timeline (top-level page) shows the broadcast reply only.
        let page = store::conv_page(&conn, &Conv::channel("#lab"), "alice", None, 50, true)
            .unwrap()
            .unwrap();
        let ids: Vec<&str> = page.messages.iter().map(|m| m.msgid.as_str()).collect();
        assert_eq!(ids, ["c1", "c2", "c4"]);
        let tags =
            store::channel_tags(&conn, "#lab", &["c2".into(), "c3".into()], "alice").unwrap();
        assert!(tags[0].broadcast);
        assert!(!tags[1].broadcast);

        // An edit (which carries no broadcast tag) keeps the flag.
        let mut edit = with_tags(
            rec("dse-9", "PRIVMSG", Some("bob"), "#lab"),
            json!({"+dsc/edit": "c2"}),
        );
        edit["text"] = Value::from("fixed");
        assert_eq!(apply(&conn, &edit), Applied::Edited);
        let got = store::get_message(&conn, "c2").unwrap().unwrap();
        assert_eq!(
            (got.text.as_str(), got.edited, got.broadcast),
            ("fixed", true, true)
        );
    }

    #[test]
    fn reactions_add_remove_and_validate_parent() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db(dir.path());
        apply(&conn, &rec("c1", "PRIVMSG", Some("alice"), "#lab"));
        apply(&conn, &dm("d1", "alice", "bob", "dm"));
        let react = |id: &str, who: &str, target: &str, tags: Value| {
            let mut v = with_tags(rec(id, "TAGMSG", Some(who), target), tags);
            if !target.starts_with('#') {
                v["target_account"] = Value::from(target);
            }
            v
        };
        let r = react(
            "t1",
            "bob",
            "#lab",
            json!({"+draft/react": "👍", "+draft/reply": "c1"}),
        );
        assert_eq!(apply(&conn, &r), Applied::Reaction);
        assert_eq!(apply(&conn, &r), Applied::Duplicate);
        let r = react(
            "t2",
            "bob",
            "alice",
            json!({"+react": "🎉", "+reply": "d1"}),
        );
        assert_eq!(apply(&conn, &r), Applied::Reaction);
        // Parent in another conversation.
        let r = react(
            "t3",
            "bob",
            "#lab",
            json!({"+draft/react": "x", "+draft/reply": "d1"}),
        );
        assert_eq!(apply(&conn, &r), Applied::Dropped);
        // Unknown parent, no parent, anonymous sender, empty reaction.
        let r = react(
            "t4",
            "bob",
            "#lab",
            json!({"+draft/react": "x", "+draft/reply": "zz"}),
        );
        assert_eq!(apply(&conn, &r), Applied::Dropped);
        let r = react("t5", "bob", "#lab", json!({"+draft/react": "x"}));
        assert_eq!(apply(&conn, &r), Applied::Dropped);
        let mut r = react(
            "t6",
            "bob",
            "#lab",
            json!({"+draft/react": "x", "+draft/reply": "c1"}),
        );
        r["account"] = Value::Null;
        assert_eq!(apply(&conn, &r), Applied::Dropped);
        let r = react(
            "t7",
            "bob",
            "#lab",
            json!({"+draft/react": "", "+draft/reply": "c1"}),
        );
        assert_eq!(apply(&conn, &r), Applied::Dropped);
        let mut r = react(
            "",
            "bob",
            "#lab",
            json!({"+draft/react": "x", "+draft/reply": "c1"}),
        );
        r["msgid"] = Value::from("");
        assert_eq!(apply(&conn, &r), Applied::Malformed);
        // DM reaction from someone who is not a party lands in a different
        // conversation, so it is ignored.
        let r = react(
            "t8",
            "carol",
            "bob",
            json!({"+draft/react": "x", "+draft/reply": "d1"}),
        );
        assert_eq!(apply(&conn, &r), Applied::Dropped);

        assert_eq!(store::reactions(&conn, "c1").unwrap()[0].reaction, "👍");
        assert_eq!(
            store::reactions(&conn, "d1").unwrap()[0].accounts,
            vec!["bob"]
        );

        let un = react(
            "t9",
            "BOB",
            "#lab",
            json!({"+draft/unreact": "👍", "+draft/reply": "c1"}),
        );
        assert_eq!(apply(&conn, &un), Applied::Unreaction);
        assert!(store::reactions(&conn, "c1").unwrap().is_empty());
        let un = react(
            "t10",
            "bob",
            "alice",
            json!({"+unreact": "", "+reply": "d1"}),
        );
        assert_eq!(apply(&conn, &un), Applied::Unreaction);
        assert!(store::reactions(&conn, "d1").unwrap().is_empty());
    }

    #[test]
    fn typing_and_unknown_tagmsgs_are_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db(dir.path());
        apply(&conn, &rec("c1", "PRIVMSG", Some("alice"), "#lab"));
        for tags in [
            json!({"+typing": "active"}),
            json!({"+draft/reply": "c1"}),
            json!({}),
        ] {
            let v = with_tags(rec("t", "TAGMSG", Some("bob"), "#lab"), tags);
            assert_eq!(apply(&conn, &v), Applied::Dropped);
        }
        assert!(store::mark_seen(&conn, "t").unwrap(), "dropped is not seen");
    }

    #[test]
    fn membership_events() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db(dir.path());
        assert_eq!(
            apply(&conn, &rec("j1", "JOIN", Some("Bob"), "#Lab")),
            Applied::Joined
        );
        assert_eq!(
            apply(&conn, &rec("j1", "JOIN", Some("Bob"), "#Lab")),
            Applied::Duplicate
        );
        assert!(store::is_member(&conn, "#lab", "bob").unwrap());
        assert_eq!(
            apply(&conn, &rec("p1", "PART", Some("bob"), "#lab")),
            Applied::Left
        );
        assert!(!store::is_member(&conn, "#lab", "bob").unwrap());
        assert_eq!(
            apply(&conn, &rec("", "JOIN", Some("bob"), "#lab")),
            Applied::Joined
        );
        assert_eq!(
            apply(&conn, &rec("k1", "KICK", Some("bob"), "#lab")),
            Applied::Left
        );
        assert!(!store::is_member(&conn, "#lab", "bob").unwrap());
        assert_eq!(
            apply(&conn, &rec("j2", "JOIN", None, "#lab")),
            Applied::Dropped
        );
        assert_eq!(
            apply(&conn, &rec("j3", "JOIN", Some("bob"), "nick")),
            Applied::Dropped
        );
    }

    #[test]
    fn replies_to_replies_join_the_root_thread() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db(dir.path());
        apply(&conn, &rec("c1", "PRIVMSG", Some("alice"), "#lab"));
        let r1 = with_tags(
            rec("c2", "PRIVMSG", Some("bob"), "#lab"),
            json!({"+draft/reply": "c1"}),
        );
        assert_eq!(apply(&conn, &r1), Applied::Reply);
        let r2 = with_tags(
            rec("c3", "PRIVMSG", Some("alice"), "#lab"),
            json!({"+draft/reply": "c2"}),
        );
        assert_eq!(apply(&conn, &r2), Applied::Reply);
        let got = store::get_message(&conn, "c3").unwrap().unwrap();
        assert_eq!(got.reply_to.as_deref(), Some("c1"));
        assert_eq!(store::reply_count(&conn, "c1").unwrap(), 2);
        assert_eq!(store::reply_count(&conn, "c2").unwrap(), 0);
    }

    #[test]
    fn reaction_limits() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db(dir.path());
        apply(&conn, &rec("c1", "PRIVMSG", Some("alice"), "#lab"));
        let react = |id: &str, who: &str, value: &str| {
            with_tags(
                rec(id, "TAGMSG", Some(who), "#lab"),
                json!({"+draft/react": value, "+draft/reply": "c1"}),
            )
        };
        let long = "x".repeat(MAX_REACTION_BYTES + 1);
        assert_eq!(apply(&conn, &react("t0", "bob", &long)), Applied::Dropped);
        let exact = "x".repeat(MAX_REACTION_BYTES);
        assert_eq!(apply(&conn, &react("t1", "bob", &exact)), Applied::Reaction);
        for i in 1..MAX_DISTINCT_REACTIONS {
            let r = apply(&conn, &react(&format!("u{i}"), "bob", &format!("r{i}")));
            assert_eq!(r, Applied::Reaction);
        }
        assert_eq!(
            apply(&conn, &react("t2", "carol", "one-too-many")),
            Applied::Dropped
        );
        // Adding someone to an existing value is still fine.
        assert_eq!(apply(&conn, &react("t3", "carol", "r1")), Applied::Reaction);
        assert_eq!(
            store::reactions(&conn, "c1").unwrap().len() as i64,
            MAX_DISTINCT_REACTIONS
        );
        // Reactions on deleted messages are dropped.
        conn.execute("UPDATE messages SET deleted = 1", []).unwrap();
        assert_eq!(apply(&conn, &react("t4", "carol", "r2")), Applied::Dropped);
    }

    #[test]
    fn own_messages_advance_the_read_marker() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db(dir.path());
        apply(&conn, &rec("c1", "PRIVMSG", Some("bob"), "#lab"));
        assert_eq!(
            apply(&conn, &rec("j1", "JOIN", Some("Alice"), "#lab")),
            Applied::Joined
        );
        let lab = Conv::channel("#lab").key();
        assert_eq!(unread::marker(&conn, "alice", &lab).unwrap(), 1);
        apply(&conn, &rec("c2", "PRIVMSG", Some("bob"), "#lab"));
        apply(&conn, &rec("c3", "PRIVMSG", Some("ALICE"), "#lab"));
        assert_eq!(unread::marker(&conn, "alice", &lab).unwrap(), 3);
        // Anonymous senders move nobody's marker.
        apply(&conn, &rec("c4", "PRIVMSG", None, "#lab"));
        assert_eq!(unread::marker(&conn, "alice", &lab).unwrap(), 3);
    }

    fn append(path: &std::path::Path, bytes: &[u8]) {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        f.write_all(bytes).unwrap();
    }

    fn line(v: &Value) -> Vec<u8> {
        let mut s = v.to_string().into_bytes();
        s.push(b'\n');
        s
    }

    #[test]
    fn tailer_queues_link_previews_for_fresh_messages_only() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("events.ndjson");
        let dbp = dir.path().join("db").join("h.sqlite3");
        let wake = Arc::new(tokio::sync::Notify::new());
        let mut t = Tailer::new(log.clone(), store::open(&dbp).unwrap())
            .with_previews(Some(Arc::clone(&wake)));
        let fresh = crate::clock::format_ts(crate::push::now_ms());
        let mut link = rec("m1", "PRIVMSG", Some("alice"), "#lab");
        link["text"] = Value::from("see https://example.com/");
        link["ts"] = Value::from(fresh.clone());
        let mut old = rec("m2", "PRIVMSG", Some("alice"), "#lab");
        old["text"] = Value::from("replayed https://example.com/old");
        let mut plain = rec("m3", "PRIVMSG", Some("alice"), "#lab");
        plain["ts"] = Value::from(fresh);
        let mut bytes = Vec::new();
        for v in [&link, &old, &plain, &link] {
            bytes.extend(line(v));
        }
        append(&log, &bytes);
        assert_eq!(t.poll_once().unwrap().lines, 4);
        let jobs: Vec<String> = t
            .conn
            .prepare("SELECT msgid FROM preview_jobs")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(jobs, ["m1"], "fresh, with a link, once");
        // The worker was woken (a stored permit).
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        rt.block_on(async {
            tokio::time::timeout(Duration::from_secs(1), wake.notified())
                .await
                .unwrap();
        });
    }

    #[test]
    fn tailer_publishes_change_hints_after_commit() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("events.ndjson");
        let dbp = dir.path().join("db").join("h.sqlite3");
        let hub = Arc::new(changes::Hub::new());
        let mut t = Tailer::new(log.clone(), store::open(&dbp).unwrap())
            .with_changes(Some(Arc::clone(&hub)));
        let mut bytes = Vec::new();
        for v in [
            rec("j1", "JOIN", Some("alice"), "#Lab"),
            rec("j2", "JOIN", Some("bob"), "#lab"),
            rec("m1", "PRIVMSG", Some("alice"), "#lab"),
            rec("g1", "JOIN", Some("alice"), "#gdm-abc"),
            rec("a1", "ARCHIVE", Some("alice"), "#old"),
            rec("j1", "JOIN", Some("alice"), "#other"),
        ] {
            bytes.extend(line(&v));
        }
        append(&log, &bytes);
        assert_eq!(t.poll_once().unwrap().lines, 6);
        let lab = changes::Scope::Conv(Conv::channel("#lab"));
        let gdm = changes::Scope::Conv(Conv::channel("#gdm-abc"));
        assert_eq!(
            hub.topics_since(0),
            vec![
                ("channel-meta", lab),
                ("channel-meta", gdm.clone()),
                ("group-dms", gdm),
                ("channel-meta", changes::Scope::Conv(Conv::channel("#old"))),
            ],
            "one per channel and topic; nothing for messages or duplicates"
        );
        assert!(change_hints(Applied::Duplicate, br##"{"target":"#a"}"##).is_empty());
        assert!(change_hints(Applied::Joined, b"not json").is_empty());
        assert!(change_hints(Applied::Joined, br#"{"target":"bob"}"#).is_empty());
        // Without a hub nothing is collected.
        let mut quiet = Tailer::new(
            log.clone(),
            store::open(&dir.path().join("q").join("h.sqlite3")).unwrap(),
        );
        assert_eq!(quiet.poll_once().unwrap().lines, 6);
    }

    #[test]
    fn tailer_handles_missing_partial_restart_and_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("events.ndjson");
        let dbp = dir.path().join("db").join("h.sqlite3");
        let mut t = Tailer::new(log.clone(), store::open(&dbp).unwrap());
        // Missing file at startup is fine.
        assert_eq!(t.poll_once().unwrap(), Poll::default());

        let first = line(&rec("c1", "PRIVMSG", Some("a"), "#lab"));
        append(&log, &first);
        append(&log, b"garbage line\n");
        // Partial last line: wait.
        let second = line(&rec("c2", "PRIVMSG", Some("a"), "#lab"));
        append(&log, &second[..10]);
        let p = t.poll_once().unwrap();
        assert_eq!(p.lines, 2);
        assert!(!p.more);
        let (off, _) = store::load_state(&t.conn).unwrap().unwrap();
        assert_eq!(off as usize, first.len() + b"garbage line\n".len());
        assert_eq!(t.poll_once().unwrap().lines, 0, "still partial");
        append(&log, &second[10..]);
        assert_eq!(t.poll_once().unwrap().lines, 1);
        assert_eq!(t.poll_once().unwrap(), Poll::default(), "at end");

        // Restart from the saved offset: nothing is re-read.
        drop(t);
        let mut t = Tailer::new(log.clone(), store::open(&dbp).unwrap());
        assert_eq!(t.poll_once().unwrap().lines, 0);

        // Truncate (same inode, shorter file): restart at 0, dedup on msgid.
        std::fs::write(&log, &first).unwrap();
        assert_eq!(t.poll_once().unwrap().lines, 1);
        let n: i64 = t
            .conn
            .query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 2, "no duplicates after replay");

        // Replace (new inode): restart at 0.
        let fresh = dir.path().join("fresh.ndjson");
        let third = line(&rec("c3", "PRIVMSG", Some("a"), "#lab"));
        std::fs::write(&fresh, [first.clone(), third].concat()).unwrap();
        std::fs::rename(&fresh, &log).unwrap();
        assert_eq!(t.poll_once().unwrap().lines, 2);
        assert!(store::get_message(&t.conn, "c3").unwrap().is_some());

        // Replaced by an empty file: offset reset is saved.
        let empty = dir.path().join("empty.ndjson");
        std::fs::write(&empty, b"").unwrap();
        std::fs::rename(&empty, &log).unwrap();
        assert_eq!(t.poll_once().unwrap(), Poll::default());
        assert_eq!(store::load_state(&t.conn).unwrap().unwrap().0, 0);

        // Replaced by a file holding only a partial line: reset is saved too.
        let part = dir.path().join("part.ndjson");
        std::fs::write(&part, b"{\"v\":1").unwrap();
        std::fs::rename(&part, &log).unwrap();
        assert_eq!(t.poll_once().unwrap(), Poll::default());
        let ino = std::fs::metadata(&log).unwrap().ino();
        assert_eq!(store::load_state(&t.conn).unwrap(), Some((0, ino)));
    }

    #[test]
    fn tailer_reads_in_chunks_and_skips_oversized_lines() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("events.ndjson");
        let dbp = dir.path().join("db").join("h.sqlite3");
        let a = line(&rec("c1", "PRIVMSG", Some("a"), "#lab"));
        let b = line(&rec("c2", "PRIVMSG", Some("a"), "#lab"));
        append(&log, &a);
        append(&log, &b);
        let chunk = a.len().max(b.len()) + 1;
        let mut t = Tailer::new(log.clone(), store::open(&dbp).unwrap()).with_max_chunk(chunk);
        let p = t.poll_once().unwrap();
        assert_eq!(p.lines, 1);
        assert!(p.more);
        let p = t.poll_once().unwrap();
        assert_eq!(p.lines, 1);
        assert!(!p.more);

        // A line longer than a whole chunk is stepped over, not stuck on.
        append(&log, &vec![b'x'; chunk * 2]);
        append(&log, b"\n");
        append(&log, &line(&rec("c3", "PRIVMSG", Some("a"), "#lab")));
        for _ in 0..10 {
            t.poll_once().unwrap();
        }
        assert!(store::get_message(&t.conn, "c3").unwrap().is_some());
    }

    #[test]
    fn tailer_reports_unreadable_log() {
        let dir = tempfile::tempdir().unwrap();
        let dbp = dir.path().join("db").join("h.sqlite3");
        // A directory opens but cannot be read as a file.
        let mut t = Tailer::new(dir.path().to_path_buf(), store::open(&dbp).unwrap());
        assert!(t.poll_once().is_err());
    }

    #[test]
    fn background_thread_ingests_and_stops() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("events.ndjson");
        let dbp = dir.path().join("db").join("h.sqlite3");
        let h = spawn(
            log.clone(),
            store::open(&dbp).unwrap(),
            Duration::from_millis(10),
        )
        .unwrap();
        append(&log, &line(&rec("c1", "PRIVMSG", Some("a"), "#lab")));
        let reader = store::open(&dbp).unwrap();
        let mut found = false;
        for _ in 0..300 {
            if store::get_message(&reader, "c1").unwrap().is_some() {
                found = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(found);
        h.stop();
    }

    #[test]
    fn background_thread_survives_errors() {
        let dir = tempfile::tempdir().unwrap();
        let dbp = dir.path().join("db").join("h.sqlite3");
        let h = spawn(
            dir.path().to_path_buf(),
            store::open(&dbp).unwrap(),
            Duration::from_millis(5),
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(30));
        h.stop();
    }
}
