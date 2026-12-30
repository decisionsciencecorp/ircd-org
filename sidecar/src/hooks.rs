//! Incoming webhooks: an outside tool (CI, monitoring, a deploy script)
//! posts text that appears in a channel or DM as an ordinary bot account.
//!
//! `POST /v1/hooks/{name}` with `Authorization: Bearer <token>` and
//! `{"text": "...", "to": "#deploys", "reply_to": "<msgid>"}`. The route sits
//! outside bearer-session auth: a webhook token is not a session, and a
//! session token is not a webhook token. The sidecar keeps only the token's
//! SHA-256 (`token_sha256` in `[[integrations]]`) and compares hashes in
//! constant time. A missing or wrong token, an unknown name, and a disabled
//! integration all get the same `401`, and failures are rate limited per
//! name and overall like failed logins.
//!
//! Every check that needs no IRC connection runs before the answer: the
//! destination list, archive state, whether the bot was kicked or left, the
//! broadcast rule, text limits, the thread root, a duplicate of the previous
//! message, a token bucket, and a per-account queue cap. Then the delivery
//! is stored and the sender gets `202`. The worker posts it over IRC exactly
//! like scheduled send (`scheduled::deliver`): a two-minute session ticket
//! for the bot account, never its password.
//!
//! Rules that keep the bot an ordinary, removable member:
//!
//! - **One delivery at a time.** dsc-ircd keeps one connection per account,
//!   so the single worker task delivers queued rows one after another.
//! - **First join only.** A channel the bot never had a membership record
//!   for is joined by the first delivery. If its latest record there is a
//!   `KICK` or `PART` newer than the moment the sidecar first saw that
//!   destination in the config (`hook_destinations.listed_ms`), requests are
//!   refused (`409`) and nothing rejoins it. Taking the channel out of
//!   `destinations` and adding it back (two restarts) lists it anew.
//! - **Never resent.** A row is sent at most once; a failure is recorded
//!   and logged (integration, destination, reason; never the text). A row
//!   in flight when the sidecar stopped is marked failed at the next start.
//!   The text is cleared once a row is finished.
//!
//! dsc-ircd gets no new key, hook, or plugin API: the bot account is an
//! ordinary `[[accounts]]` entry, and its messages reach clients through
//! the event log like anyone else's.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as UrlPath, State};
use axum::http::header::RETRY_AFTER;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing;
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::json;
use tokio::sync::{oneshot, Notify};
use tokio::task::JoinHandle;

use crate::api::{bearer, check_msgid, with_db, ApiError, Shared};
use crate::auth::{
    ct_eq_bytes, token_hash, unix_now, Accounts, TicketKey, FAIL_WINDOW, MAX_FAILURES_GLOBAL,
    MAX_FAILURES_PER_NAME,
};
use crate::clock;
use crate::config::{Config, IntegrationConfig};
use crate::scheduled::{self, Delivery, Upstream};
use crate::store::{self, Conv, MAX_CONV_LEN};

/// Most `[[integrations]]` entries.
pub const MAX_INTEGRATIONS: usize = 50;
/// Most destinations per integration.
pub const MAX_DESTINATIONS: usize = 20;
/// Longest integration or account name (dsc-ircd's account-name rule).
pub const MAX_NAME_LEN: usize = 30;
/// Largest accepted request body, as for scheduled send.
pub const MAX_BODY_BYTES: usize = 36 * 1024;
/// Longest accepted text, in bytes (one multiline batch).
pub const MAX_TEXT_BYTES: usize = scheduled::MAX_TEXT_BYTES;
/// Most queued or in-flight deliveries per integration account.
pub const MAX_QUEUED: i64 = 100;
/// Token bucket: this many messages back to back ...
pub const BURST: i64 = 10;
/// ... then one per this many milliseconds.
pub const REFILL_MS: i64 = 1000;
/// The same text from the same integration within this window is refused.
pub const DUPLICATE_WINDOW_MS: i64 = 10_000;
/// Finished rows are deleted after 30 days.
pub const KEEP_DONE_MS: i64 = 30 * 24 * 3600 * 1000;
/// Rows delivered per worker pass before it looks again.
pub const BATCH: usize = 10;
/// How often the worker looks for queued rows when nothing wakes it.
pub const TICK: Duration = Duration::from_secs(1);
/// `Retry-After` when the queue is full.
const QUEUE_FULL_RETRY_SECS: u64 = 10;
/// Upper bound on per-name failure counters before pruning.
const MAX_FAILURE_KEYS: usize = 10_000;
/// Compared against when the name is unknown: not hex, so it never matches.
const NO_HASH: &str = "----------------------------------------------------------------";
/// The SHA-256 of an empty token, refused as a `token_sha256`.
const EMPTY_TOKEN_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// Reason given to rows that were being delivered when the sidecar stopped.
pub const INTERRUPTED: &str = "The sidecar stopped while delivering this message, so it may or \
                               may not have been posted.";
/// Reason given to queued rows when no integration is configured any more.
pub const ABANDONED: &str = "Integrations are no longer configured, so it was not sent.";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS hook_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    integration TEXT NOT NULL,
    account TEXT NOT NULL,
    destination TEXT NOT NULL,
    conv TEXT NOT NULL,
    reply_to TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'sending', 'sent', 'failed')),
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS hook_deliveries_queue ON hook_deliveries (status, id);
CREATE INDEX IF NOT EXISTS hook_deliveries_account ON hook_deliveries (account, status);
CREATE TABLE IF NOT EXISTS hook_destinations (
    integration TEXT NOT NULL,
    destination TEXT NOT NULL,
    listed_ms INTEGER NOT NULL,
    PRIMARY KEY (integration, destination)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS member_events (
    channel TEXT NOT NULL,
    account TEXT NOT NULL,
    command TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    PRIMARY KEY (channel, account)
) WITHOUT ROWID;
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

fn now_ms() -> i64 {
    scheduled::now_ms()
}

// ---------------------------------------------------------------- config

/// Letters, digits, `_`, and `-`, 1 to [`MAX_NAME_LEN`] bytes: dsc-ircd's
/// account-name rule, used for integration names too.
pub fn valid_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_NAME_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Where an integration may post. Names are lowercased.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Dest {
    Channel(String),
    Dm(String),
}

impl Dest {
    /// `#channel` or `@account`; `None` for anything else.
    pub fn parse(raw: &str) -> Option<Self> {
        if let Some(acct) = raw.strip_prefix('@') {
            return valid_name(acct).then(|| Dest::Dm(acct.to_ascii_lowercase()));
        }
        let ok = raw.starts_with('#')
            && raw.len() >= 2
            && raw.len() <= MAX_CONV_LEN
            && !raw
                .chars()
                .any(|c| c.is_control() || c.is_whitespace() || c == ',');
        ok.then(|| Dest::Channel(raw.to_ascii_lowercase()))
    }

    /// The stored and compared form: `#channel` or `@account`, lowercased.
    pub fn key(&self) -> String {
        match self {
            Dest::Channel(c) => c.clone(),
            Dest::Dm(a) => format!("@{a}"),
        }
    }
}

/// Config checks that need no file: run by `Config::validate`. Errors name
/// the integration and the key, never a token hash.
pub fn check_config(cfg: &Config) -> Result<()> {
    if cfg.integrations.is_empty() {
        return Ok(());
    }
    if cfg.session_secret_file.is_none() || cfg.irc_upstream.is_none() {
        bail!(
            "[[integrations]] needs session_secret_file and irc_upstream: webhook messages are \
             delivered with session tickets, like scheduled send"
        );
    }
    if cfg.integrations.len() > MAX_INTEGRATIONS {
        bail!("at most {MAX_INTEGRATIONS} [[integrations]] are allowed");
    }
    let mut names: Vec<String> = Vec::new();
    let mut accounts: Vec<String> = Vec::new();
    let mut hashes: Vec<String> = Vec::new();
    for (i, it) in cfg.integrations.iter().enumerate() {
        if !valid_name(&it.name) {
            bail!(
                "[[integrations]] entry {}: name must be 1-{MAX_NAME_LEN} letters, digits, _ or -",
                i + 1
            );
        }
        let at = format!("[[integrations]] {:?}", it.name);
        let name = it.name.to_ascii_lowercase();
        if names.contains(&name) {
            bail!("{at}: name is used by another integration");
        }
        names.push(name);
        if !valid_name(&it.account) {
            bail!("{at}: account must be an account name (letters, digits, _ or -)");
        }
        let account = it.account.to_ascii_lowercase();
        if accounts.contains(&account) {
            bail!("{at}: account is used by another integration; give each its own bot account");
        }
        accounts.push(account);
        if cfg
            .group_admins
            .iter()
            .any(|a| a.eq_ignore_ascii_case(&it.account))
        {
            bail!("{at}: account must not be in group_admins (it never signs in)");
        }
        let hash = it.token_sha256.to_ascii_lowercase();
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            bail!("{at}: token_sha256 must be 64 hex characters (the SHA-256 of the token)");
        }
        if hash == EMPTY_TOKEN_SHA256 {
            bail!("{at}: token_sha256 is the hash of an empty token; generate a random one");
        }
        if hashes.contains(&hash) {
            bail!("{at}: token_sha256 is the same as another integration's; use one token each");
        }
        hashes.push(hash);
        crate::profiles::check_display_name(&it.display_name).map_err(|e| anyhow!("{at}: {e}"))?;
        if it.destinations.is_empty() {
            bail!("{at}: destinations must list at least one #channel or @account");
        }
        if it.destinations.len() > MAX_DESTINATIONS {
            bail!("{at}: at most {MAX_DESTINATIONS} destinations are allowed");
        }
        let mut dests: Vec<Dest> = Vec::new();
        for raw in &it.destinations {
            let d = Dest::parse(raw)
                .ok_or_else(|| anyhow!("{at}: every destination must be #channel or @account"))?;
            if dests.contains(&d) {
                bail!("{at}: a destination is listed twice");
            }
            if d == Dest::Dm(it.account.to_ascii_lowercase()) {
                bail!("{at}: an integration cannot send DMs to its own account");
            }
            dests.push(d);
        }
        if let Some(raw) = &it.default_destination {
            let ok = Dest::parse(raw).is_some_and(|d| dests.contains(&d));
            if !ok {
                bail!("{at}: default_destination must be one of destinations");
            }
        }
    }
    Ok(())
}

/// One configured integration, checked.
#[derive(Clone)]
pub struct Integration {
    /// The URL segment, lowercased.
    pub name: String,
    /// The bot account as `accounts_file` spells it.
    pub account: String,
    /// Shown instead of the account name ("" when unset).
    pub display_name: String,
    /// Lowercase hex SHA-256 of the token. No `Debug` on this type.
    token_sha256: String,
    pub destinations: Vec<Dest>,
    pub default_destination: Option<Dest>,
    pub allow_broadcast: bool,
    pub enabled: bool,
}

impl Integration {
    fn from_config(it: &IntegrationConfig, accounts: &Accounts) -> Result<Self> {
        let at = format!("[[integrations]] {:?}", it.name);
        let account = accounts
            .spelling(&it.account)
            .ok_or_else(|| anyhow!("{at}: account is not in accounts_file"))?;
        let mut destinations = Vec::new();
        for raw in &it.destinations {
            let d = Dest::parse(raw).context("destination checked by Config")?;
            if let Dest::Dm(peer) = &d {
                if !accounts.contains(peer) {
                    bail!("{at}: DM destination @{peer} is not in accounts_file");
                }
            }
            destinations.push(d);
        }
        Ok(Self {
            name: it.name.to_ascii_lowercase(),
            account,
            display_name: crate::profiles::check_display_name(&it.display_name)
                .map_err(|e| anyhow!("{at}: {e}"))?,
            token_sha256: it.token_sha256.to_ascii_lowercase(),
            destinations,
            default_destination: it.default_destination.as_deref().and_then(Dest::parse),
            allow_broadcast: it.allow_broadcast,
            enabled: it.enabled,
        })
    }
}

// ---------------------------------------------------------------- limits

/// A fixed window counter, like failed logins in `auth`.
#[derive(Debug, Clone, Copy)]
struct Window {
    since_ms: i64,
    count: u32,
}

impl Window {
    fn new(now: i64) -> Self {
        Self {
            since_ms: now,
            count: 0,
        }
    }

    fn current(&mut self, now: i64) -> u32 {
        let window = FAIL_WINDOW.as_millis() as i64;
        if now < self.since_ms || now - self.since_ms >= window {
            self.since_ms = now;
            self.count = 0;
        }
        self.count
    }

    fn retry_secs(&self, now: i64) -> u64 {
        let left = (self.since_ms + FAIL_WINDOW.as_millis() as i64 - now).max(1000);
        (left as u64).div_ceil(1000)
    }
}

/// Token bucket in thousandths of a message.
#[derive(Debug, Clone, Copy)]
struct Bucket {
    credit: i64,
    at_ms: i64,
}

#[derive(Default)]
struct Limits {
    failures: HashMap<String, Window>,
    global: Option<Window>,
    buckets: HashMap<String, Bucket>,
    /// Per integration: SHA-256 of the last accepted text, and when.
    last: HashMap<String, (String, i64)>,
}

/// The configured integrations, their limiters, and the worker's wake-up.
#[derive(Default)]
pub struct Hooks {
    list: Vec<Integration>,
    limits: Mutex<Limits>,
    wake: Notify,
    failed: AtomicU64,
}

impl Hooks {
    /// No integrations: every hook name answers `401`.
    pub fn none() -> Self {
        Self::default()
    }

    /// From `[[integrations]]`, checked against `accounts` (the bot account
    /// and every DM destination must exist).
    pub fn from_config(cfg: &Config, accounts: &Accounts) -> Result<Self> {
        let list = cfg
            .integrations
            .iter()
            .map(|it| Integration::from_config(it, accounts))
            .collect::<Result<Vec<_>>>()?;
        Ok(Self {
            list,
            ..Self::default()
        })
    }

    /// Integrations from already-checked entries (tests).
    #[cfg(test)]
    pub(crate) fn from_list(list: Vec<Integration>) -> Self {
        Self {
            list,
            ..Self::default()
        }
    }

    pub fn is_empty(&self) -> bool {
        self.list.is_empty()
    }

    pub fn list(&self) -> &[Integration] {
        &self.list
    }

    /// Bot account names: they never sign in to the API.
    pub fn accounts(&self) -> Vec<String> {
        self.list.iter().map(|i| i.account.clone()).collect()
    }

    /// The integration posting as `account` (any case).
    pub fn for_account(&self, account: &str) -> Option<&Integration> {
        self.list
            .iter()
            .find(|i| i.account.eq_ignore_ascii_case(account))
    }

    /// The integration called `name` (any case).
    pub fn get(&self, name: &str) -> Option<&Integration> {
        self.list.iter().find(|i| i.name.eq_ignore_ascii_case(name))
    }

    /// Wake the delivery worker.
    pub fn wake(&self) {
        self.wake.notify_one();
    }

    /// Deliveries that failed at the IRC step since start.
    pub fn failed_count(&self) -> u64 {
        self.failed.load(Ordering::Relaxed)
    }

    /// Mark a profile as an integration's, with its configured name.
    pub fn overlay(&self, p: &mut crate::profiles::Profile) {
        if let Some(i) = self.for_account(&p.account) {
            p.integration = true;
            if !i.display_name.is_empty() {
                p.display_name = i.display_name.clone();
            }
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Limits> {
        self.limits.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The integration `name` when `token` is its token and it is enabled.
    /// The hash comparison runs whether or not the name exists.
    pub fn authenticate(&self, name: &str, token: Option<&str>) -> Option<&Integration> {
        let presented = token_hash(token.unwrap_or(""));
        let found = self.get(name);
        let expected = found.map_or(NO_HASH, |i| i.token_sha256.as_str());
        let same = ct_eq_bytes(presented.as_bytes(), expected.as_bytes());
        match found {
            Some(i) if same && token.is_some() && i.enabled => Some(i),
            _ => None,
        }
    }

    /// `Some(retry_secs)` while failures for `name` or overall are over the
    /// limit; then even a correct token is refused.
    pub fn over_failures(&self, name: &str, now: i64) -> Option<u64> {
        let mut l = self.lock();
        let global = l.global.get_or_insert_with(|| Window::new(now));
        if global.current(now) >= MAX_FAILURES_GLOBAL {
            return Some(global.retry_secs(now));
        }
        let w = l.failures.get_mut(&failure_key(name))?;
        (w.current(now) >= MAX_FAILURES_PER_NAME).then(|| w.retry_secs(now))
    }

    /// Count a refused request for `name` and overall.
    pub fn record_failure(&self, name: &str, now: i64) {
        let mut l = self.lock();
        let global = l.global.get_or_insert_with(|| Window::new(now));
        global.current(now);
        global.count += 1;
        let key = failure_key(name);
        if l.failures.len() >= MAX_FAILURE_KEYS {
            let window = FAIL_WINDOW.as_millis() as i64;
            l.failures.retain(|_, w| now - w.since_ms < window);
        }
        if l.failures.len() < MAX_FAILURE_KEYS || l.failures.contains_key(&key) {
            let w = l.failures.entry(key).or_insert_with(|| Window::new(now));
            w.current(now);
            w.count += 1;
        }
    }

    /// The duplicate rule and the token bucket for one accepted request.
    /// Records the text and takes a token only when both pass.
    fn admit(&self, name: &str, text: &str, now: i64) -> std::result::Result<(), Refusal> {
        let digest = token_hash(text);
        let mut l = self.lock();
        if let Some((last, at)) = l.last.get(name) {
            if *last == digest && now >= *at && now - *at < DUPLICATE_WINDOW_MS {
                return Err(Refusal::Duplicate);
            }
        }
        let cap = BURST * 1000;
        let b = l.buckets.entry(name.to_string()).or_insert(Bucket {
            credit: cap,
            at_ms: now,
        });
        let gained = (now - b.at_ms).max(0) * 1000 / REFILL_MS;
        b.credit = (b.credit + gained).min(cap);
        b.at_ms = now.max(b.at_ms);
        if b.credit < 1000 {
            let wait_ms = (1000 - b.credit) * REFILL_MS / 1000;
            return Err(Refusal::RateLimited((wait_ms.max(1) as u64).div_ceil(1000)));
        }
        b.credit -= 1000;
        l.last.insert(name.to_string(), (digest, now));
        Ok(())
    }
}

/// A bounded counter key for a name from the URL.
fn failure_key(name: &str) -> String {
    name.chars()
        .take(64)
        .collect::<String>()
        .to_ascii_lowercase()
}

// ---------------------------------------------------------------- membership

/// Ingest: remember `account`'s latest `JOIN`, `PART`, or `KICK` record in
/// `channel` and its time (the record's `ts`, else now).
pub fn on_membership(
    conn: &Connection,
    channel: &str,
    account: &str,
    command: &str,
    ts: &str,
) -> Result<()> {
    let at = scheduled::parse_send_at(ts).unwrap_or_else(now_ms);
    conn.execute(
        "INSERT INTO member_events (channel, account, command, at_ms) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (channel, account) DO UPDATE
             SET command = excluded.command, at_ms = excluded.at_ms",
        params![
            channel.to_ascii_lowercase(),
            account.to_ascii_lowercase(),
            command.to_ascii_uppercase(),
            at
        ],
    )?;
    Ok(())
}

/// At startup: record when each configured destination was first seen, and
/// forget destinations no longer listed (listing one again starts afresh).
pub fn sync_destinations(conn: &Connection, hooks: &Hooks, now: i64) -> Result<()> {
    let mut listed: Vec<(String, String)> = Vec::new();
    for i in hooks.list() {
        for d in &i.destinations {
            listed.push((i.name.clone(), d.key()));
        }
    }
    let mut stmt = conn.prepare("SELECT integration, destination FROM hook_destinations")?;
    let stored = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    for (i, d) in stored {
        if !listed.contains(&(i.clone(), d.clone())) {
            conn.execute(
                "DELETE FROM hook_destinations WHERE integration = ?1 AND destination = ?2",
                params![i, d],
            )?;
        }
    }
    for (i, d) in listed {
        conn.execute(
            "INSERT OR IGNORE INTO hook_destinations (integration, destination, listed_ms)
             VALUES (?1, ?2, ?3)",
            params![i, d, now],
        )?;
    }
    Ok(())
}

/// Whether the bot `account` was kicked from, or left, `channel` (its
/// current name) after integration `name` started listing `destination`.
/// Such a channel is never joined again by a delivery.
pub fn removed_from(
    conn: &Connection,
    name: &str,
    destination: &str,
    channel: &str,
    account: &str,
) -> Result<bool> {
    let last: Option<(String, i64)> = conn
        .query_row(
            "SELECT command, at_ms FROM member_events WHERE channel = ?1 AND account = ?2",
            params![channel.to_ascii_lowercase(), account.to_ascii_lowercase()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((command, at)) = last else {
        // Never a member: the first delivery joins.
        return Ok(false);
    };
    if command == "JOIN" {
        return Ok(false);
    }
    let listed: Option<i64> = conn
        .query_row(
            "SELECT listed_ms FROM hook_destinations WHERE integration = ?1 AND destination = ?2",
            params![name.to_ascii_lowercase(), destination],
            |r| r.get(0),
        )
        .optional()?;
    Ok(match listed {
        Some(l) => at > l,
        // Not listed (should not happen after startup): stay out.
        None => true,
    })
}

/// Whether `reply_to` (non-empty) is a message, not deleted, in `conv`.
fn root_ok(conn: &Connection, conv: &Conv, reply_to: &str) -> Result<bool> {
    if reply_to.is_empty() {
        return Ok(true);
    }
    Ok(store::message_ref(conn, reply_to)?.is_some_and(|m| m.conv == conv.key() && !m.deleted))
}

// ---------------------------------------------------------------- requests

/// Why a request was refused after a valid token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    BadBody,
    Empty,
    TooLong,
    NoDestination,
    NotAllowed,
    Broadcast,
    BadReply,
    UnknownRoot,
    Archived,
    /// The bot was kicked from (or left) this channel.
    Removed(String),
    Duplicate,
    /// Retry after this many seconds.
    RateLimited(u64),
    QueueFull,
}

fn refuse(status: StatusCode, message: &str, retry: Option<u64>) -> Response {
    let mut r = (status, Json(json!({ "error": message }))).into_response();
    if let Some(s) = retry {
        r.headers_mut().insert(RETRY_AFTER, HeaderValue::from(s));
    }
    r
}

impl Refusal {
    pub fn response(&self) -> Response {
        use StatusCode as S;
        match self {
            Refusal::BadBody => refuse(
                S::BAD_REQUEST,
                "expected {\"text\"} with optional \"to\" and \"reply_to\"",
                None,
            ),
            Refusal::Empty => refuse(S::BAD_REQUEST, "text is empty", None),
            Refusal::TooLong => refuse(S::PAYLOAD_TOO_LARGE, "text is too long", None),
            Refusal::NoDestination => refuse(
                S::BAD_REQUEST,
                "missing \"to\", and this integration has no default_destination",
                None,
            ),
            Refusal::NotAllowed => refuse(S::FORBIDDEN, "destination not allowed", None),
            Refusal::Broadcast => refuse(
                S::BAD_REQUEST,
                "@channel, @here, and @everyone are not allowed for this integration",
                None,
            ),
            Refusal::BadReply => refuse(S::BAD_REQUEST, "bad reply_to", None),
            Refusal::UnknownRoot => refuse(S::NOT_FOUND, "unknown thread root", None),
            Refusal::Archived => crate::channel_meta::ARCHIVED.into_response(),
            Refusal::Removed(chan) => refuse(
                S::CONFLICT,
                &format!("the integration was removed from {chan}"),
                None,
            ),
            Refusal::Duplicate => refuse(S::CONFLICT, "duplicate message", None),
            Refusal::RateLimited(s) => refuse(
                S::TOO_MANY_REQUESTS,
                "too many messages; slow down",
                Some(*s),
            ),
            Refusal::QueueFull => refuse(
                S::TOO_MANY_REQUESTS,
                "too many messages waiting to be delivered",
                Some(QUEUE_FULL_RETRY_SECS),
            ),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HookBody {
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    to: Option<String>,
    #[serde(default)]
    reply_to: Option<String>,
}

/// A request that passed every check that needs no database.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub dest: Dest,
    pub text: String,
    /// Thread root msgid, or empty.
    pub reply_to: String,
}

/// Parse and check a body for `integ`: text, destination, broadcast rule,
/// and the shape of `reply_to`.
pub fn check_request(integ: &Integration, body: &[u8]) -> std::result::Result<Request, Refusal> {
    let body: HookBody = crate::api::json_body(body).map_err(|_| Refusal::BadBody)?;
    let text = body.text.unwrap_or_default();
    if text.len() > MAX_TEXT_BYTES {
        return Err(Refusal::TooLong);
    }
    if text.trim().is_empty() {
        return Err(Refusal::Empty);
    }
    let dest = match body.to.as_deref().filter(|s| !s.is_empty()) {
        Some(raw) => Dest::parse(raw).ok_or(Refusal::NotAllowed)?,
        None => integ
            .default_destination
            .clone()
            .ok_or(Refusal::NoDestination)?,
    };
    if !integ.destinations.contains(&dest) {
        return Err(Refusal::NotAllowed);
    }
    if !integ.allow_broadcast
        && crate::activity::mentions(&text)
            .iter()
            .any(|m| crate::activity::is_broadcast_word(m))
    {
        return Err(Refusal::Broadcast);
    }
    let reply_to = match body.reply_to.as_deref().filter(|s| !s.is_empty()) {
        Some(id) => {
            check_msgid(id).map_err(|_| Refusal::BadReply)?;
            id.to_string()
        }
        None => String::new(),
    };
    Ok(Request {
        dest,
        text,
        reply_to,
    })
}

fn queued_count(conn: &Connection, account: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM hook_deliveries
          WHERE account = ?1 AND status IN ('queued', 'sending')",
        params![account.to_ascii_lowercase()],
        |r| r.get(0),
    )?)
}

/// The checks that read the database, then the duplicate rule and the
/// token bucket, then the insert. Runs under the API connection's lock, so
/// two requests never race between check and insert.
pub fn queue(
    conn: &Connection,
    hooks: &Hooks,
    integ: &Integration,
    req: &Request,
    now: i64,
) -> Result<std::result::Result<i64, Refusal>> {
    let conv = match &req.dest {
        // An earlier name of a renamed channel means the channel.
        Dest::Channel(c) => crate::renames::resolve(conn, Conv::channel(c))?,
        Dest::Dm(peer) => Conv::dm(&integ.account, peer),
    };
    if let Conv::Channel(chan) = &conv {
        if crate::channel_meta::is_archived(conn, chan)? {
            return Ok(Err(Refusal::Archived));
        }
        if removed_from(conn, &integ.name, &req.dest.key(), chan, &integ.account)? {
            let shown = crate::renames::spelling(conn, chan)?;
            return Ok(Err(Refusal::Removed(shown)));
        }
    }
    if !root_ok(conn, &conv, &req.reply_to)? {
        return Ok(Err(Refusal::UnknownRoot));
    }
    match scheduled::check_text(&integ.account, &conv, &req.text) {
        Ok(()) => {}
        Err(scheduled::Refused::Empty) => return Ok(Err(Refusal::Empty)),
        Err(_) => return Ok(Err(Refusal::TooLong)),
    }
    if queued_count(conn, &integ.account)? >= MAX_QUEUED {
        return Ok(Err(Refusal::QueueFull));
    }
    if let Err(r) = hooks.admit(&integ.name, &req.text, now) {
        return Ok(Err(r));
    }
    let ts = clock::format_ts(now);
    conn.execute(
        "INSERT INTO hook_deliveries
             (integration, account, destination, conv, reply_to, text, status,
              created_at, updated_at, updated_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'queued', ?7, ?7, ?8)",
        params![
            integ.name,
            integ.account.to_ascii_lowercase(),
            req.dest.key(),
            conv.key(),
            req.reply_to,
            req.text,
            ts,
            now
        ],
    )?;
    Ok(Ok(conn.last_insert_rowid()))
}

// ---------------------------------------------------------------- queue

/// A claimed row. No `Debug`: it holds the message text.
#[derive(Clone)]
pub struct Queued {
    pub id: i64,
    pub integration: String,
    pub account: String,
    pub destination: String,
    pub conv: String,
    pub reply_to: String,
    pub text: String,
}

/// Claim the oldest queued row (one at a time: deliveries for one account
/// are never concurrent).
pub fn claim_next(conn: &Connection) -> Result<Option<Queued>> {
    let row = conn
        .query_row(
            "SELECT id, integration, account, destination, conv, reply_to, text
               FROM hook_deliveries WHERE status = 'queued' ORDER BY id LIMIT 1",
            [],
            |r| {
                Ok(Queued {
                    id: r.get(0)?,
                    integration: r.get(1)?,
                    account: r.get(2)?,
                    destination: r.get(3)?,
                    conv: r.get(4)?,
                    reply_to: r.get(5)?,
                    text: r.get(6)?,
                })
            },
        )
        .optional()?;
    let Some(q) = row else {
        return Ok(None);
    };
    let n = conn.execute(
        "UPDATE hook_deliveries SET status = 'sending' WHERE id = ?1 AND status = 'queued'",
        params![q.id],
    )?;
    Ok((n == 1).then_some(q))
}

/// Record an outcome. The text is cleared either way: a row is never
/// resent, and nobody reads it back.
pub fn finish(
    conn: &Connection,
    id: i64,
    outcome: &std::result::Result<(), String>,
    now: i64,
) -> Result<()> {
    let ts = clock::format_ts(now);
    let (status, error) = match outcome {
        Ok(()) => ("sent", None),
        Err(reason) => ("failed", Some(reason.as_str())),
    };
    conn.execute(
        "UPDATE hook_deliveries
            SET status = ?1, error = ?2, text = '', updated_at = ?3, updated_ms = ?4
          WHERE id = ?5",
        params![status, error, ts, now, id],
    )?;
    Ok(())
}

/// At startup: rows a stopped worker left in flight are failed, never
/// resent. With `keep_queued` false (no integrations configured any more)
/// queued rows are failed too. Returns how many rows changed.
pub fn recover(conn: &Connection, keep_queued: bool, now: i64) -> Result<usize> {
    let ts = clock::format_ts(now);
    let mut n = conn.execute(
        "UPDATE hook_deliveries
            SET status = 'failed', error = ?1, text = '', updated_at = ?2, updated_ms = ?3
          WHERE status = 'sending'",
        params![INTERRUPTED, ts, now],
    )?;
    if !keep_queued {
        n += conn.execute(
            "UPDATE hook_deliveries
                SET status = 'failed', error = ?1, text = '', updated_at = ?2, updated_ms = ?3
              WHERE status = 'queued'",
            params![ABANDONED, ts, now],
        )?;
    }
    Ok(n)
}

/// Delete finished rows last changed more than [`KEEP_DONE_MS`] ago.
pub fn prune(conn: &Connection, now: i64) -> Result<usize> {
    Ok(conn.execute(
        "DELETE FROM hook_deliveries
          WHERE status IN ('sent', 'failed') AND updated_ms < ?1",
        params![now - KEEP_DONE_MS],
    )?)
}

/// Look the row up again just before sending: the integration must still
/// be on and list the destination; the channel must not be archived or
/// have removed the bot; the thread root must still be there.
pub fn prepare(
    conn: &Connection,
    hooks: &Hooks,
    q: &Queued,
) -> Result<std::result::Result<Delivery, String>> {
    let Some(integ) = hooks
        .get(&q.integration)
        .filter(|i| i.enabled && i.account.eq_ignore_ascii_case(&q.account))
    else {
        return Ok(Err(
            "The integration is turned off or no longer configured, so it was not sent.".into(),
        ));
    };
    if !integ.destinations.iter().any(|d| d.key() == q.destination) {
        return Ok(Err(format!(
            "{} is no longer one of the integration's destinations, so it was not sent.",
            q.destination
        )));
    }
    let Some(conv) = Conv::from_key(&q.conv) else {
        return Ok(Err("Unknown conversation.".into()));
    };
    let account = integ.account.to_ascii_lowercase();
    let (target, channel) = scheduled::irc_target(&conv, &account);
    let target = if channel {
        if crate::channel_meta::is_archived(conn, &target)? {
            return Ok(Err(format!("{target} is archived, so it was not sent.")));
        }
        if removed_from(conn, &integ.name, &q.destination, &target, &account)? {
            return Ok(Err(format!(
                "The integration was removed from {target}, so it was not sent."
            )));
        }
        // IRC channel names are case-exact: join the latest rename's spelling.
        crate::renames::spelling(conn, &target)?
    } else {
        target
    };
    if !root_ok(conn, &conv, &q.reply_to)? {
        return Ok(Err(
            "The thread this replied to is no longer available, so it was not sent.".into(),
        ));
    }
    let lines = scheduled::outgoing_lines(&q.text, scheduled::max_message_bytes(&account, &target));
    if lines.is_empty() {
        return Ok(Err("There was nothing to send.".into()));
    }
    Ok(Ok(Delivery {
        id: q.id,
        account,
        target,
        channel,
        reply_to: (!q.reply_to.is_empty()).then(|| q.reply_to.clone()),
        broadcast: false,
        lines,
        text: scheduled::multiline_text(&q.text),
    }))
}

// ---------------------------------------------------------------- worker

/// What the worker needs: its own connection, the upstream, the ticket
/// key, and the integrations. No account passwords.
pub struct Ctx {
    conn: Arc<Mutex<Connection>>,
    upstream: Arc<Upstream>,
    key: TicketKey,
    ticket_ttl_secs: u64,
    hooks: Arc<Hooks>,
}

impl Ctx {
    pub fn new(
        conn: Connection,
        upstream: Upstream,
        key: TicketKey,
        ticket_ttl_secs: u64,
        hooks: Arc<Hooks>,
    ) -> Self {
        Self {
            conn: Arc::new(Mutex::new(conn)),
            upstream: Arc::new(upstream),
            key,
            ticket_ttl_secs,
            hooks,
        }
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

async fn deliver_one(ctx: &Ctx, q: Queued) -> std::result::Result<(), String> {
    let hooks = Arc::clone(&ctx.hooks);
    let d = on_db(&ctx.conn, move |c| prepare(c, &hooks, &q))
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "webhook delivery: prepare failed");
            "The sidecar could not read this delivery, so it was not sent.".to_string()
        })??;
    let exp = unix_now() + ctx.ticket_ttl_secs.clamp(1, scheduled::WORKER_TICKET_TTL);
    let ticket = ctx
        .key
        .mint(&d.account, exp)
        .ok_or_else(|| "This account name cannot use session tickets.".to_string())?;
    scheduled::deliver(&ctx.upstream, &d, &ticket).await
}

/// One pass: prune old rows, then deliver queued rows one at a time (at
/// most [`BATCH`]). Returns how many rows were claimed.
pub async fn run_once(ctx: &Ctx, now: i64) -> Result<usize> {
    on_db(&ctx.conn, move |c| prune(c, now).map(|_| ())).await?;
    let mut n = 0;
    while n < BATCH {
        let Some(q) = on_db(&ctx.conn, claim_next).await? else {
            break;
        };
        n += 1;
        let (id, integration, destination) = (q.id, q.integration.clone(), q.destination.clone());
        let outcome = deliver_one(ctx, q).await;
        match &outcome {
            Ok(()) => tracing::info!(id, %integration, %destination, "webhook message posted"),
            // The reason names the step and the server's answer; never the text.
            Err(reason) => {
                let failed_total = ctx.hooks.failed.fetch_add(1, Ordering::Relaxed) + 1;
                tracing::warn!(id, %integration, %destination, %reason, failed_total,
                    "webhook message failed");
            }
        }
        on_db(&ctx.conn, move |c| finish(c, id, &outcome, now_ms())).await?;
    }
    Ok(n)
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

/// Deliver queued rows now, then whenever woken or every [`TICK`].
pub fn spawn_worker(ctx: Ctx) -> Worker {
    let (tx, mut rx) = oneshot::channel::<()>();
    let hooks = Arc::clone(&ctx.hooks);
    let task = tokio::spawn(async move {
        loop {
            loop {
                match run_once(&ctx, now_ms()).await {
                    Ok(n) if n == BATCH => continue,
                    Ok(_) => break,
                    Err(e) => {
                        tracing::warn!(error = %e, "webhook delivery pass failed");
                        break;
                    }
                }
            }
            tokio::select! {
                _ = &mut rx => break,
                () = hooks.wake.notified() => {}
                () = tokio::time::sleep(TICK) => {}
            }
        }
    });
    Worker { stop: tx, task }
}

// ---------------------------------------------------------------- route

pub fn routes() -> Router<Shared> {
    Router::new().route(
        "/v1/hooks/{name}",
        routing::post(post_hook).layer(DefaultBodyLimit::max(MAX_BODY_BYTES)),
    )
}

/// The same answer for a missing or wrong token, an unknown name, and a
/// disabled integration.
fn unauthorized() -> Response {
    ApiError::new(StatusCode::UNAUTHORIZED, "invalid webhook token").into_response()
}

async fn post_hook(
    State(st): State<Shared>,
    UrlPath(name): UrlPath<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let now = now_ms();
    let hooks = Arc::clone(&st.hooks);
    if let Some(retry) = hooks.over_failures(&name, now) {
        return refuse(
            StatusCode::TOO_MANY_REQUESTS,
            "too many failed webhook requests; try later",
            Some(retry),
        );
    }
    let Some(integ) = hooks.authenticate(&name, bearer(&headers)).cloned() else {
        hooks.record_failure(&name, now);
        // Never the token, and the name only when it is a configured one.
        let known = hooks.get(&name).map(|i| i.name.clone());
        tracing::warn!(integration = ?known, "webhook request refused");
        return unauthorized();
    };
    let req = match check_request(&integ, &body) {
        Ok(r) => r,
        Err(r) => return r.response(),
    };
    let dest = req.dest.key();
    let name = integ.name.clone();
    let out = with_db(&st, {
        let hooks = Arc::clone(&hooks);
        move |c| queue(c, &hooks, &integ, &req, now)
    })
    .await;
    match out {
        Ok(Ok(id)) => {
            hooks.wake();
            tracing::info!(id, integration = %name, destination = %dest, "webhook message queued");
            (
                StatusCode::ACCEPTED,
                Json(json!({ "id": id, "status": "queued" })),
            )
                .into_response()
        }
        Ok(Err(r)) => r.response(),
        Err(e) => e.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduled::tests::{fake_irc, Script, TEST_SECRET};
    use crate::testutil::{rec, Fx};
    use axum::body::Body;
    use axum::http::Request as HttpRequest;
    use serde_json::Value;

    /// Fixture token for tests only; never a real credential.
    const TOKEN: &str = "test-only-webhook-token-0123456789abcdef0123456789abcdef";
    const OTHER_TOKEN: &str = "test-only-other-webhook-token-0123456789abcdef";
    const ACCOUNTS: &str = "[[accounts]]\nname = \"alice\"\npassword = \"alice-pw\"\n\
                            [[accounts]]\nname = \"bob\"\npassword = \"bob-pw\"\n\
                            [[accounts]]\nname = \"carol\"\npassword = \"carol-pw\"\n\
                            [[accounts]]\nname = \"Deploy-Bot\"\npassword = \"Deploy-Bot-pw\"\n\
                            [[accounts]]\nname = \"ci-bot\"\npassword = \"ci-bot-pw\"\n";
    const T: i64 = 1_800_000_000_000;

    fn integration(name: &str, account: &str, token: &str, dests: &[&str]) -> Integration {
        Integration {
            name: name.into(),
            account: account.into(),
            display_name: String::new(),
            token_sha256: token_hash(token),
            destinations: dests.iter().map(|d| Dest::parse(d).unwrap()).collect(),
            default_destination: dests.first().and_then(|d| Dest::parse(d)),
            allow_broadcast: false,
            enabled: true,
        }
    }

    /// deploys -> Deploy-Bot (#deploys, #ops, @alice); ci (disabled) -> ci-bot.
    fn hooks() -> Hooks {
        let mut deploys = integration(
            "deploys",
            "Deploy-Bot",
            TOKEN,
            &["#deploys", "#ops", "@alice"],
        );
        deploys.display_name = "Deploys".into();
        let mut ci = integration("ci", "ci-bot", OTHER_TOKEN, &["#ops"]);
        ci.enabled = false;
        Hooks::from_list(vec![deploys, ci])
    }

    fn fx() -> Fx {
        let fx = Fx::with_hooks(ACCOUNTS, hooks());
        {
            let conn = fx.state.db.lock().unwrap();
            sync_destinations(&conn, &fx.state.hooks, T).unwrap();
        }
        // alice and bob talk in #deploys and #ops; the bot is in neither yet.
        fx.feed(rec("j1", "JOIN", "alice", "#deploys", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#deploys", "", json!({})));
        fx.feed(rec("j3", "JOIN", "alice", "#ops", "", json!({})));
        fx.feed(rec(
            "m1",
            "PRIVMSG",
            "alice",
            "#deploys",
            "shipping today",
            json!({}),
        ));
        fx.feed(rec(
            "m2",
            "PRIVMSG",
            "alice",
            "#ops",
            "ops chatter",
            json!({}),
        ));
        fx
    }

    async fn hook(
        fx: &Fx,
        name: &str,
        token: Option<&str>,
        body: Value,
    ) -> (StatusCode, HeaderMap, Value) {
        let mut b = HttpRequest::builder()
            .method("POST")
            .uri(format!("/v1/hooks/{name}"))
            .header("content-type", "application/json");
        if let Some(t) = token {
            b = b.header("authorization", format!("Bearer {t}"));
        }
        let (s, h, bytes) = fx.raw(b.body(Body::from(body.to_string())).unwrap()).await;
        let v = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (s, h, v)
    }

    fn status_of(fx: &Fx, id: i64) -> (String, Option<String>, String) {
        let conn = fx.state.db.lock().unwrap();
        conn.query_row(
            "SELECT status, error, text FROM hook_deliveries WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
    }

    fn worker_ctx(fx: &Fx, url: scheduled::UpstreamUrl) -> Ctx {
        Ctx::new(
            store::open(&fx.db_path()).unwrap(),
            Upstream::plain(url),
            TicketKey::new(TEST_SECRET, None).unwrap(),
            300,
            Arc::clone(&fx.state.hooks),
        )
    }

    // ------------------------------------------------------------ config

    const MIN: &str = "event_log = \"e\"\ndb = \"d\"\naccounts_file = \"a\"\n\
                       session_secret_file = \"/etc/dsc-ircd/session.key\"\n\
                       irc_upstream = \"wss://127.0.0.1:7668/\"\n";

    fn entry(extra: &str) -> String {
        format!(
            "[[integrations]]\nname = \"deploys\"\naccount = \"deploy-bot\"\n\
             token_sha256 = \"{}\"\ndestinations = [\"#deploys\", \"@alice\"]\n{extra}",
            token_hash(TOKEN)
        )
    }

    #[test]
    fn config_accepts_a_full_entry() {
        let cfg = Config::from_toml(&format!(
            "{MIN}{}",
            entry("display_name = \"Deploys\"\ndefault_destination = \"#deploys\"\nallow_broadcast = true\nenabled = false\n")
        ))
        .unwrap();
        let it = &cfg.integrations[0];
        assert_eq!(
            (it.name.as_str(), it.account.as_str()),
            ("deploys", "deploy-bot")
        );
        assert_eq!(it.destinations, ["#deploys", "@alice"]);
        assert!(it.allow_broadcast && !it.enabled);
        // Defaults.
        let cfg = Config::from_toml(&format!("{MIN}{}", entry(""))).unwrap();
        assert!(cfg.integrations[0].enabled && !cfg.integrations[0].allow_broadcast);
        // Debug output never holds the hash.
        assert!(!format!("{:?}", cfg.integrations[0]).contains(&token_hash(TOKEN)));
    }

    #[test]
    fn config_startup_checks() {
        let h = token_hash(TOKEN);
        let other = token_hash(OTHER_TOKEN);
        let second = |name: &str, account: &str, hash: &str| {
            format!(
                "[[integrations]]\nname = \"{name}\"\naccount = \"{account}\"\n\
                 token_sha256 = \"{hash}\"\ndestinations = [\"#ops\"]\n"
            )
        };
        let without_ticket = format!(
            "event_log = \"e\"\ndb = \"d\"\naccounts_file = \"a\"\n{}",
            entry("")
        );
        assert!(
            Config::from_toml(&without_ticket).is_err(),
            "needs tickets and irc_upstream"
        );
        let many = (0..=MAX_INTEGRATIONS)
            .map(|i| {
                second(
                    &format!("h{i}"),
                    &format!("bot{i}"),
                    &token_hash(&format!("t{i}")),
                )
            })
            .collect::<String>();
        let dests = (0..=MAX_DESTINATIONS)
            .map(|i| format!("\"#c{i}\""))
            .collect::<Vec<_>>()
            .join(", ");
        for (bad, why) in [
            (
                entry("").replace("name = \"deploys\"", "name = \"de.ploys\""),
                "name alphabet",
            ),
            (
                entry("").replace(
                    "name = \"deploys\"",
                    &format!("name = \"{}\"", "n".repeat(31)),
                ),
                "name length",
            ),
            (
                entry("").replace("deploy-bot", "deploy.bot"),
                "ticket-capable account",
            ),
            (entry("").replace(&h, &h[..63]), "64 hex"),
            (entry("").replace(&h, &"z".repeat(64)), "hex only"),
            (entry("").replace(&h, EMPTY_TOKEN_SHA256), "empty token"),
            (
                entry("").replace("[\"#deploys\", \"@alice\"]", "[]"),
                "no destinations",
            ),
            (
                entry("").replace("\"@alice\"", "\"alice\""),
                "bad destination",
            ),
            (
                entry("").replace("\"@alice\"", "\"#Deploys\""),
                "duplicate destination",
            ),
            (
                entry("").replace("\"@alice\"", "\"@deploy-bot\""),
                "DM to itself",
            ),
            (
                entry("").replace("[\"#deploys\", \"@alice\"]", &format!("[{dests}]")),
                "too many destinations",
            ),
            (
                entry("default_destination = \"#ops\"\n"),
                "default not listed",
            ),
            (
                entry(&format!("display_name = \"{}\"\n", "x".repeat(65))),
                "display name",
            ),
            (entry("token = \"x\"\n"), "unknown key"),
            (
                format!("{}{}", entry(""), second("DEPLOYS", "other-bot", &other)),
                "duplicate name",
            ),
            (
                format!("{}{}", entry(""), second("other", "Deploy-Bot", &other)),
                "duplicate account",
            ),
            (
                format!(
                    "{}{}",
                    entry(""),
                    second("other", "other-bot", &h.to_uppercase())
                ),
                "duplicate token",
            ),
            (many, "too many integrations"),
            (
                format!("group_admins = [\"deploy-bot\"]\n{}", entry("")),
                "bot as group admin",
            ),
        ] {
            let err = Config::from_toml(&format!("{MIN}{bad}")).expect_err(why);
            let text = format!("{err:#}");
            assert!(
                !text.contains(&h) && !text.contains(&other),
                "{why}: error shows a hash"
            );
        }
    }

    #[test]
    fn startup_checks_against_the_accounts_file() {
        let accounts = Accounts::from_toml(ACCOUNTS).unwrap();
        let cfg = Config::from_toml(&format!("{MIN}{}", entry(""))).unwrap();
        let hooks = Hooks::from_config(&cfg, &accounts).unwrap();
        assert_eq!(
            hooks.accounts(),
            ["Deploy-Bot"],
            "spelled as in accounts_file"
        );
        assert_eq!(
            hooks.list()[0].destinations,
            [Dest::Channel("#deploys".into()), Dest::Dm("alice".into())]
        );
        for (bad, why) in [
            (
                entry("").replace("deploy-bot", "ghost-bot"),
                "unknown account",
            ),
            (
                entry("").replace("@alice", "@ghost"),
                "unknown DM destination",
            ),
        ] {
            let cfg = Config::from_toml(&format!("{MIN}{bad}")).unwrap();
            assert!(Hooks::from_config(&cfg, &accounts).is_err(), "{why}");
        }
    }

    // ------------------------------------------------------------ auth

    #[tokio::test]
    async fn every_bad_credential_gets_the_same_401() {
        let fx = fx();
        let body = json!({"text": "hello"});
        let wrong = "test-only-wrong-token";
        let mut answers = Vec::new();
        for (name, token) in [
            ("deploys", None),         // missing token
            ("deploys", Some(wrong)),  // wrong token
            ("nope", Some(TOKEN)),     // unknown name
            ("ci", Some(OTHER_TOKEN)), // disabled integration, right token
            ("ci", Some(TOKEN)),       // another integration's token
        ] {
            let (s, h, b) = hook(&fx, name, token, body.clone()).await;
            assert_eq!(s, StatusCode::UNAUTHORIZED, "{name}");
            assert_eq!(h.get("www-authenticate").unwrap(), "Bearer");
            answers.push(b);
        }
        assert!(answers.windows(2).all(|w| w[0] == w[1]), "{answers:?}");
        // A person's session token is not a webhook token.
        let alice = fx.login("alice").await;
        assert_eq!(
            hook(&fx, "deploys", Some(&alice), body.clone()).await.0,
            StatusCode::UNAUTHORIZED
        );
        // And a webhook token is not a session.
        assert_eq!(
            fx.get("/v1/channels", Some(TOKEN)).await.0,
            StatusCode::UNAUTHORIZED
        );
        let (s, _, b) = hook(&fx, "Deploys", Some(TOKEN), body).await;
        assert_eq!(
            s,
            StatusCode::ACCEPTED,
            "names compare case-insensitively: {b}"
        );
    }

    #[test]
    fn failures_are_limited_per_name_and_overall() {
        let h = hooks();
        for _ in 0..MAX_FAILURES_PER_NAME {
            assert_eq!(h.over_failures("deploys", T), None);
            h.record_failure("deploys", T);
        }
        let retry = h.over_failures("DEPLOYS", T + 1000).expect("limited");
        assert!((1..=60).contains(&retry), "{retry}");
        assert_eq!(
            h.over_failures("other", T),
            None,
            "other names are not limited yet"
        );
        // The window passes.
        assert_eq!(h.over_failures("deploys", T + 60_000), None);
        // Overall: many names, one limit.
        let h = hooks();
        for i in 0..MAX_FAILURES_GLOBAL {
            h.record_failure(&format!("guess{i}"), T);
        }
        assert!(
            h.over_failures("deploys", T).is_some(),
            "global limit covers every name"
        );
        assert_eq!(h.over_failures("deploys", T + 60_000), None);
    }

    #[tokio::test]
    async fn over_the_failure_limit_even_a_right_token_gets_429() {
        let fx = fx();
        for _ in 0..MAX_FAILURES_PER_NAME {
            let (s, ..) = hook(
                &fx,
                "deploys",
                Some("test-only-wrong"),
                json!({"text": "x"}),
            )
            .await;
            assert_eq!(s, StatusCode::UNAUTHORIZED);
        }
        let (s, h, b) = hook(&fx, "deploys", Some(TOKEN), json!({"text": "x"})).await;
        assert_eq!(s, StatusCode::TOO_MANY_REQUESTS, "{b}");
        assert!(h.get("retry-after").is_some());
    }

    // ------------------------------------------------------------ request checks

    #[tokio::test]
    async fn request_checks() {
        let fx = fx();
        fx.feed(rec(
            "d1",
            "PRIVMSG",
            "alice",
            "bob",
            "a private dm",
            json!({}),
        ));
        let long = "x".repeat(MAX_TEXT_BYTES + 1);
        let many_lines = "line\n".repeat(scheduled::MULTILINE_MAX_LINES + 1);
        for (body, want, error) in [
            (
                json!({"text": "hi", "to": "#general"}),
                StatusCode::FORBIDDEN,
                "destination not allowed",
            ),
            (
                json!({"text": "hi", "to": "@bob"}),
                StatusCode::FORBIDDEN,
                "destination not allowed",
            ),
            (
                json!({"text": "hi", "to": "general"}),
                StatusCode::FORBIDDEN,
                "destination not allowed",
            ),
            (
                json!({"text": "  \n "}),
                StatusCode::BAD_REQUEST,
                "text is empty",
            ),
            (json!({}), StatusCode::BAD_REQUEST, "text is empty"),
            (
                json!({"text": long}),
                StatusCode::PAYLOAD_TOO_LARGE,
                "text is too long",
            ),
            (
                json!({"text": many_lines}),
                StatusCode::PAYLOAD_TOO_LARGE,
                "text is too long",
            ),
            (
                json!({"text": "deploy done @here"}),
                StatusCode::BAD_REQUEST,
                "@channel, @here, and @everyone are not allowed for this integration",
            ),
            (
                json!({"text": "@Channel heads up"}),
                StatusCode::BAD_REQUEST,
                "@channel, @here, and @everyone are not allowed for this integration",
            ),
            (
                json!({"text": "hi", "reply_to": "nope"}),
                StatusCode::NOT_FOUND,
                "unknown thread root",
            ),
            (
                json!({"text": "hi", "reply_to": "m2"}),
                StatusCode::NOT_FOUND,
                "unknown thread root",
            ),
            (
                json!({"text": "hi", "reply_to": "d1", "to": "@alice"}),
                StatusCode::NOT_FOUND,
                "unknown thread root",
            ),
            (
                json!({"text": "hi", "reply_to": "a\u{1}b"}),
                StatusCode::BAD_REQUEST,
                "bad reply_to",
            ),
            (
                json!({"text": "hi", "username": "Alice"}),
                StatusCode::BAD_REQUEST,
                "expected {\"text\"} with optional \"to\" and \"reply_to\"",
            ),
        ] {
            let (s, _, b) = hook(&fx, "deploys", Some(TOKEN), body.clone()).await;
            assert_eq!((s, b["error"].as_str()), (want, Some(error)), "{body}");
        }
        // Not JSON.
        let req = HttpRequest::builder()
            .method("POST")
            .uri("/v1/hooks/deploys")
            .header("authorization", format!("Bearer {TOKEN}"))
            .body(Body::from("text=hi"))
            .unwrap();
        assert_eq!(fx.raw(req).await.0, StatusCode::BAD_REQUEST);
        // A body over the limit.
        let big = json!({"text": "y".repeat(MAX_BODY_BYTES)});
        assert_eq!(
            hook(&fx, "deploys", Some(TOKEN), big).await.0,
            StatusCode::PAYLOAD_TOO_LARGE
        );
        // An email address is not a mention; allowed.
        let (s, _, b) = hook(
            &fx,
            "deploys",
            Some(TOKEN),
            json!({"text": "mail ops@here.example"}),
        )
        .await;
        assert_eq!(s, StatusCode::ACCEPTED, "{b}");
        // Nothing refused was queued.
        let n: i64 = fx
            .state
            .db
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM hook_deliveries", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
    }

    #[tokio::test]
    async fn broadcast_allowed_when_configured() {
        let mut it = integration("loud", "ci-bot", TOKEN, &["#ops"]);
        it.allow_broadcast = true;
        let fx = Fx::with_hooks(ACCOUNTS, Hooks::from_list(vec![it]));
        let (s, _, b) = hook(&fx, "loud", Some(TOKEN), json!({"text": "@channel outage"})).await;
        assert_eq!(s, StatusCode::ACCEPTED, "{b}");
        // Without a default destination, `to` is needed.
        let mut it = integration("quiet", "ci-bot", TOKEN, &["#ops"]);
        it.default_destination = None;
        let fx = Fx::with_hooks(ACCOUNTS, Hooks::from_list(vec![it]));
        let (s, _, b) = hook(&fx, "quiet", Some(TOKEN), json!({"text": "hi"})).await;
        assert_eq!(
            (s, b["error"].as_str()),
            (
                StatusCode::BAD_REQUEST,
                Some("missing \"to\", and this integration has no default_destination")
            )
        );
        assert_eq!(
            hook(
                &fx,
                "quiet",
                Some(TOKEN),
                json!({"text": "hi", "to": "#OPS"})
            )
            .await
            .0,
            StatusCode::ACCEPTED
        );
    }

    #[tokio::test]
    async fn archived_channel_is_refused() {
        let fx = fx();
        fx.feed(rec("a1", "ARCHIVE", "alice", "#ops", "", json!({})));
        let (s, _, b) = hook(
            &fx,
            "deploys",
            Some(TOKEN),
            json!({"text": "hi", "to": "#ops"}),
        )
        .await;
        assert_eq!(
            (s, b["error"].as_str()),
            (StatusCode::FORBIDDEN, Some("channel is archived"))
        );
        assert_eq!(
            hook(&fx, "deploys", Some(TOKEN), json!({"text": "hi"}))
                .await
                .0,
            StatusCode::ACCEPTED
        );
    }

    #[tokio::test]
    async fn duplicate_text_within_ten_seconds_is_refused() {
        let h = hooks();
        assert_eq!(h.admit("deploys", "build passed", T), Ok(()));
        assert_eq!(
            h.admit("deploys", "build passed", T + 9_999),
            Err(Refusal::Duplicate)
        );
        assert_eq!(
            h.admit("ci", "build passed", T + 1),
            Ok(()),
            "per integration"
        );
        assert_eq!(h.admit("deploys", "build failed", T + 2_000), Ok(()));
        assert_eq!(
            h.admit("deploys", "build passed", T + 4_000),
            Ok(()),
            "only the previous message counts"
        );
        assert_eq!(
            h.admit("deploys", "build passed", T + 14_001),
            Ok(()),
            "after the window"
        );

        let fx = fx();
        let (s, ..) = hook(&fx, "deploys", Some(TOKEN), json!({"text": "same"})).await;
        assert_eq!(s, StatusCode::ACCEPTED);
        let (s, _, b) = hook(&fx, "deploys", Some(TOKEN), json!({"text": "same"})).await;
        assert_eq!(
            (s, b["error"].as_str()),
            (StatusCode::CONFLICT, Some("duplicate message"))
        );
    }

    #[test]
    fn token_bucket_allows_bursts_then_one_per_second() {
        let h = hooks();
        for i in 0..BURST {
            assert_eq!(h.admit("deploys", &format!("m{i}"), T), Ok(()), "burst {i}");
        }
        assert_eq!(h.admit("deploys", "over", T), Err(Refusal::RateLimited(1)));
        assert_eq!(
            h.admit("deploys", "over", T + 500),
            Err(Refusal::RateLimited(1))
        );
        assert_eq!(h.admit("deploys", "over", T + 1000), Ok(()), "refilled one");
        assert_eq!(
            h.admit("deploys", "again", T + 1000),
            Err(Refusal::RateLimited(1))
        );
        assert_eq!(h.admit("ci", "own bucket", T + 1000), Ok(()));
        // A refusal for a duplicate takes no token.
        assert_eq!(h.admit("deploys", "after", T + 60_000), Ok(()));
        assert_eq!(
            h.admit("deploys", "after", T + 60_001),
            Err(Refusal::Duplicate)
        );
    }

    #[tokio::test]
    async fn rate_limit_over_http_has_retry_after() {
        let fx = fx();
        for i in 0..BURST {
            let (s, _, b) = hook(
                &fx,
                "deploys",
                Some(TOKEN),
                json!({"text": format!("n{i}")}),
            )
            .await;
            assert_eq!(s, StatusCode::ACCEPTED, "{b}");
            assert_eq!(b["status"], "queued");
            assert!(b["id"].as_i64().unwrap() > 0);
        }
        let (s, h, b) = hook(&fx, "deploys", Some(TOKEN), json!({"text": "one too many"})).await;
        assert_eq!(
            (s, b["error"].as_str()),
            (
                StatusCode::TOO_MANY_REQUESTS,
                Some("too many messages; slow down")
            )
        );
        assert_eq!(h.get("retry-after").unwrap(), "1");
    }

    #[test]
    fn queue_cap_per_account() {
        let fx = fx();
        let conn = fx.state.db.lock().unwrap();
        let h = &fx.state.hooks;
        let integ = h.get("deploys").unwrap().clone();
        for i in 0..MAX_QUEUED {
            let req = Request {
                dest: Dest::Channel("#deploys".into()),
                text: format!("q{i}"),
                reply_to: String::new(),
            };
            // Spread out in time so the bucket never interferes.
            assert!(queue(&conn, h, &integ, &req, T + i * 2_000)
                .unwrap()
                .is_ok());
        }
        let req = Request {
            dest: Dest::Channel("#deploys".into()),
            text: "full".into(),
            reply_to: String::new(),
        };
        let later = T + MAX_QUEUED * 2_000;
        assert_eq!(
            queue(&conn, h, &integ, &req, later).unwrap(),
            Err(Refusal::QueueFull)
        );
        // Finishing one frees a slot.
        let q = claim_next(&conn).unwrap().unwrap();
        finish(&conn, q.id, &Ok(()), later).unwrap();
        assert!(queue(&conn, h, &integ, &req, later).unwrap().is_ok());
        assert_eq!(
            Refusal::QueueFull
                .response()
                .headers()
                .get("retry-after")
                .unwrap(),
            "10"
        );
    }

    // ------------------------------------------------------------ membership

    #[tokio::test]
    async fn kicked_bot_is_not_rejoined() {
        let fx = fx();
        // The bot posted before, then a channel operator kicked it.
        fx.feed(rec("bj", "JOIN", "Deploy-Bot", "#ops", "", json!({})));
        let mut kick = rec("bk", "KICK", "Deploy-Bot", "#ops", "", json!({}));
        kick["ts"] = json!(clock::format_ts(T + 60_000));
        fx.feed(kick);
        let (s, _, b) = hook(
            &fx,
            "deploys",
            Some(TOKEN),
            json!({"text": "hi", "to": "#ops"}),
        )
        .await;
        assert_eq!(
            (s, b["error"].as_str()),
            (
                StatusCode::CONFLICT,
                Some("the integration was removed from #ops")
            )
        );
        // Other destinations keep working.
        assert_eq!(
            hook(&fx, "deploys", Some(TOKEN), json!({"text": "hi"}))
                .await
                .0,
            StatusCode::ACCEPTED
        );

        // A row queued before the kick is ingested is refused at delivery,
        // and the IRC server is never contacted.
        let queued = self::fx();
        let (s, _, b) = hook(
            &queued,
            "deploys",
            Some(TOKEN),
            json!({"text": "queued first", "to": "#ops"}),
        )
        .await;
        assert_eq!(s, StatusCode::ACCEPTED);
        let id = b["id"].as_i64().unwrap();
        queued.feed(rec("bj", "JOIN", "Deploy-Bot", "#ops", "", json!({})));
        let mut part = rec("bp", "PART", "Deploy-Bot", "#ops", "", json!({}));
        part["ts"] = json!(clock::format_ts(T + 60_000));
        queued.feed(part);
        let peer = fake_irc(Script::default(), false).await;
        assert_eq!(
            run_once(&worker_ctx(&queued, peer.url.clone()), now_ms())
                .await
                .unwrap(),
            1
        );
        let (status, error, text) = status_of(&queued, id);
        assert_eq!(status, "failed");
        assert_eq!(
            error.as_deref(),
            Some("The integration was removed from #ops, so it was not sent.")
        );
        assert_eq!(text, "", "text is cleared");
        assert_eq!(peer.conns(), 0);
    }

    #[test]
    fn listing_a_destination_again_lets_the_bot_back_in() {
        let fx = fx();
        let conn = fx.state.db.lock().unwrap();
        on_membership(
            &conn,
            "#ops",
            "deploy-bot",
            "JOIN",
            &clock::format_ts(T + 1),
        )
        .unwrap();
        on_membership(
            &conn,
            "#ops",
            "deploy-bot",
            "KICK",
            &clock::format_ts(T + 2),
        )
        .unwrap();
        assert!(removed_from(&conn, "deploys", "#ops", "#ops", "Deploy-Bot").unwrap());
        // A kick from before the destination was listed does not count.
        assert!(!removed_from(&conn, "deploys", "#deploys", "#nowhere", "deploy-bot").unwrap());
        on_membership(
            &conn,
            "#deploys",
            "deploy-bot",
            "KICK",
            &clock::format_ts(T - 1),
        )
        .unwrap();
        assert!(!removed_from(&conn, "deploys", "#deploys", "#deploys", "deploy-bot").unwrap());
        // The operator takes #ops out (restart), then lists it again (restart).
        let without = Hooks::from_list(vec![integration(
            "deploys",
            "Deploy-Bot",
            TOKEN,
            &["#deploys"],
        )]);
        sync_destinations(&conn, &without, T + 10).unwrap();
        assert!(
            removed_from(&conn, "deploys", "#ops", "#ops", "deploy-bot").unwrap(),
            "unlisted: stays out"
        );
        sync_destinations(&conn, &fx.state.hooks, T + 20).unwrap();
        assert!(
            !removed_from(&conn, "deploys", "#ops", "#ops", "deploy-bot").unwrap(),
            "listed anew"
        );
        // A sync with nothing changed keeps the first listing time.
        sync_destinations(&conn, &fx.state.hooks, T + 30).unwrap();
        on_membership(
            &conn,
            "#ops",
            "deploy-bot",
            "PART",
            &clock::format_ts(T + 25),
        )
        .unwrap();
        assert!(removed_from(&conn, "deploys", "#ops", "#ops", "deploy-bot").unwrap());
        // Rejoining (by hand, or an invite) clears it.
        on_membership(
            &conn,
            "#ops",
            "deploy-bot",
            "JOIN",
            &clock::format_ts(T + 40),
        )
        .unwrap();
        assert!(!removed_from(&conn, "deploys", "#ops", "#ops", "deploy-bot").unwrap());
    }

    // ------------------------------------------------------------ worker

    #[tokio::test]
    async fn never_joined_channel_is_joined_by_the_first_delivery() {
        let fx = fx();
        let (s, _, b) = hook(
            &fx,
            "deploys",
            Some(TOKEN),
            json!({"text": "api 4.2.1 is live"}),
        )
        .await;
        assert_eq!(s, StatusCode::ACCEPTED, "{b}");
        let id = b["id"].as_i64().unwrap();
        assert_eq!(status_of(&fx, id).0, "queued");
        let peer = fake_irc(Script::default(), false).await;
        let ctx = worker_ctx(&fx, peer.url.clone());
        assert_eq!(run_once(&ctx, now_ms()).await.unwrap(), 1);
        let (status, error, text) = status_of(&fx, id);
        assert_eq!((status.as_str(), error), ("sent", None));
        assert_eq!(text, "", "text is cleared once sent");
        let lines = peer.lines();
        assert_eq!(
            lines[1], "NICK deploy-bot",
            "the bot account, never a person"
        );
        let payload = lines
            .iter()
            .find_map(|l| l.strip_prefix("AUTHENTICATE ").filter(|p| *p != "PLAIN"))
            .unwrap();
        let plain = String::from_utf8(crate::scheduled::tests::b64_decode(payload)).unwrap();
        assert!(
            plain.starts_with("\0deploy-bot\0dsc-t1.deploy-bot."),
            "a ticket, not a password"
        );
        assert!(!plain.contains("Deploy-Bot-pw"));
        let join = lines
            .iter()
            .position(|l| l == "JOIN #deploys")
            .expect("joins the channel");
        let send = lines
            .iter()
            .position(|l| l == "PRIVMSG #deploys :api 4.2.1 is live")
            .unwrap();
        assert!(join < send);
        // Sent rows are never sent again.
        assert_eq!(run_once(&ctx, now_ms()).await.unwrap(), 0);
        assert_eq!(peer.conns(), 1);
    }

    #[tokio::test]
    async fn dm_to_an_offline_account_and_a_thread_reply() {
        let fx = fx();
        // Alice is not connected; a DM still goes to her account, no JOIN.
        let (s, _, b) = hook(
            &fx,
            "deploys",
            Some(TOKEN),
            json!({"text": "your build failed", "to": "@Alice"}),
        )
        .await;
        assert_eq!(s, StatusCode::ACCEPTED, "{b}");
        let dm = b["id"].as_i64().unwrap();
        // A thread reply in #deploys, rooted at alice's message.
        let (s, _, b) = hook(
            &fx,
            "deploys",
            Some(TOKEN),
            json!({"text": "build finished", "reply_to": "m1"}),
        )
        .await;
        assert_eq!(s, StatusCode::ACCEPTED, "{b}");
        let reply = b["id"].as_i64().unwrap();
        let peer = fake_irc(Script::default(), false).await;
        assert_eq!(
            run_once(&worker_ctx(&fx, peer.url.clone()), now_ms())
                .await
                .unwrap(),
            2
        );
        assert_eq!(status_of(&fx, dm).0, "sent");
        assert_eq!(status_of(&fx, reply).0, "sent");
        let lines = peer.lines();
        assert!(
            lines.contains(&"PRIVMSG alice :your build failed".to_string()),
            "{lines:?}"
        );
        assert!(
            lines.contains(&"@+draft/reply=m1 PRIVMSG #deploys :build finished".to_string()),
            "{lines:?}"
        );
        assert_eq!(
            lines.iter().filter(|l| l.starts_with("JOIN")).count(),
            1,
            "only the channel delivery joins"
        );
        assert_eq!(
            peer.conns(),
            2,
            "one connection per delivery, one after the other"
        );
    }

    #[tokio::test]
    async fn rename_is_followed() {
        let fx = fx();
        fx.feed(rec(
            "r1",
            "RENAME",
            "alice",
            "#deploys",
            "#Releases",
            json!({}),
        ));
        // The configured name still works, and goes to the new name.
        let (s, _, b) = hook(&fx, "deploys", Some(TOKEN), json!({"text": "after rename"})).await;
        assert_eq!(s, StatusCode::ACCEPTED, "{b}");
        let id = b["id"].as_i64().unwrap();
        // Queued under the old name, renamed before delivery.
        let (_, _, b) = hook(
            &fx,
            "deploys",
            Some(TOKEN),
            json!({"text": "before rename", "to": "#ops"}),
        )
        .await;
        let ops = b["id"].as_i64().unwrap();
        fx.feed(rec("r2", "RENAME", "alice", "#ops", "#Ops2", json!({})));
        let peer = fake_irc(Script::default(), false).await;
        run_once(&worker_ctx(&fx, peer.url.clone()), now_ms())
            .await
            .unwrap();
        assert_eq!(status_of(&fx, id).0, "sent");
        assert_eq!(status_of(&fx, ops).0, "sent");
        let lines = peer.lines();
        assert!(
            lines.contains(&"PRIVMSG #Releases :after rename".to_string()),
            "{lines:?}"
        );
        assert!(
            lines.contains(&"PRIVMSG #Ops2 :before rename".to_string()),
            "{lines:?}"
        );
        // A kick under the new name still keeps the bot out.
        fx.feed(rec("bj", "JOIN", "deploy-bot", "#Releases", "", json!({})));
        let mut kick = rec("bk", "KICK", "deploy-bot", "#Releases", "", json!({}));
        kick["ts"] = json!(clock::format_ts(T + 60_000));
        fx.feed(kick);
        let (s, _, b) = hook(&fx, "deploys", Some(TOKEN), json!({"text": "still there?"})).await;
        assert_eq!(
            (s, b["error"].as_str()),
            (
                StatusCode::CONFLICT,
                Some("the integration was removed from #Releases")
            )
        );
    }

    #[tokio::test]
    async fn irc_failures_are_recorded_and_never_retried() {
        let fx = fx();
        let (_, _, b) = hook(
            &fx,
            "deploys",
            Some(TOKEN),
            json!({"text": "secret-ish build log line"}),
        )
        .await;
        let id = b["id"].as_i64().unwrap();
        let peer = fake_irc(
            Script {
                privmsg_error: true,
                ..Script::default()
            },
            false,
        )
        .await;
        let ctx = worker_ctx(&fx, peer.url.clone());
        run_once(&ctx, now_ms()).await.unwrap();
        let (status, error, text) = status_of(&fx, id);
        assert_eq!(status, "failed");
        let error = error.unwrap();
        assert_eq!(
            error,
            "The IRC server refused the message: Cannot send to channel"
        );
        assert!(
            !error.contains("build log"),
            "the reason never holds the text"
        );
        assert_eq!(text, "");
        assert_eq!(ctx.hooks.failed_count(), 1, "counted");
        assert_eq!(run_once(&ctx, now_ms()).await.unwrap(), 0, "not retried");
        assert_eq!(peer.conns(), 1);
    }

    #[test]
    fn interrupted_and_abandoned_rows_fail_at_startup() {
        let fx = fx();
        let conn = fx.state.db.lock().unwrap();
        let h = &fx.state.hooks;
        let integ = h.get("deploys").unwrap().clone();
        let mk = |text: &str, at: i64| {
            let req = Request {
                dest: Dest::Channel("#deploys".into()),
                text: text.into(),
                reply_to: String::new(),
            };
            queue(&conn, h, &integ, &req, at).unwrap().unwrap()
        };
        let a = mk("a", T);
        let b = mk("b", T + 2000);
        assert_eq!(claim_next(&conn).unwrap().unwrap().id, a, "oldest first");
        assert_eq!(recover(&conn, true, T + 5000).unwrap(), 1);
        let st = |id: i64| -> (String, Option<String>) {
            conn.query_row(
                "SELECT status, error FROM hook_deliveries WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap()
        };
        assert_eq!(st(a), ("failed".into(), Some(INTERRUPTED.into())));
        assert_eq!(st(b).0, "queued");
        assert_eq!(recover(&conn, false, T + 6000).unwrap(), 1);
        assert_eq!(st(b), ("failed".into(), Some(ABANDONED.into())));
        // Finished rows are pruned after 30 days.
        assert_eq!(prune(&conn, T + 5000 + KEEP_DONE_MS).unwrap(), 0);
        assert_eq!(prune(&conn, T + 6000 + KEEP_DONE_MS + 1).unwrap(), 2);
        migrate(&conn).unwrap();
    }

    #[tokio::test]
    async fn disabled_or_unlisted_at_delivery_is_not_sent() {
        let fx = fx();
        let (_, _, b) = hook(
            &fx,
            "deploys",
            Some(TOKEN),
            json!({"text": "x", "to": "#ops"}),
        )
        .await;
        let id = b["id"].as_i64().unwrap();
        // The worker runs with a config where #ops was taken out.
        let peer = fake_irc(Script::default(), false).await;
        let mut ctx = worker_ctx(&fx, peer.url.clone());
        ctx.hooks = Arc::new(Hooks::from_list(vec![integration(
            "deploys",
            "Deploy-Bot",
            TOKEN,
            &["#deploys"],
        )]));
        run_once(&ctx, now_ms()).await.unwrap();
        let (status, error, _) = status_of(&fx, id);
        assert_eq!(status, "failed");
        assert!(error.unwrap().starts_with("#ops is no longer one of"));
        assert_eq!(peer.conns(), 0);
    }

    // ------------------------------------------------------------ accounts

    #[tokio::test]
    async fn integration_accounts_cannot_sign_in_and_are_flagged() {
        let fx = fx();
        // Same answer as a wrong password.
        let (s, b) = fx
            .send(
                "POST",
                "/v1/session",
                None,
                Some(json!({"account": "deploy-bot", "password": "Deploy-Bot-pw"})),
            )
            .await;
        assert_eq!(
            (s, b["error"].as_str()),
            (StatusCode::UNAUTHORIZED, Some("invalid credentials"))
        );
        let (s, wrong) = fx
            .send(
                "POST",
                "/v1/session",
                None,
                Some(json!({"account": "bob", "password": "nope"})),
            )
            .await;
        assert_eq!((s, wrong), (StatusCode::UNAUTHORIZED, b));

        let alice = fx.login("alice").await;
        let (s, people) = fx.get("/v1/people", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert!(
            people["people"]
                .as_array()
                .unwrap()
                .contains(&json!("Deploy-Bot")),
            "an ordinary account"
        );
        assert_eq!(
            people["integrations"],
            json!([
                {"account": "Deploy-Bot", "display_name": "Deploys"},
                {"account": "ci-bot", "display_name": ""}
            ])
        );
        let (_, profiles) = fx.get("/v1/profiles", Some(&alice)).await;
        let find = |name: &str| {
            profiles["profiles"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["account"] == name)
                .unwrap()
                .clone()
        };
        let bot = find("Deploy-Bot");
        assert_eq!(
            (bot["integration"].clone(), bot["display_name"].clone()),
            (json!(true), json!("Deploys"))
        );
        assert_eq!(find("ci-bot")["integration"], true);
        assert!(
            find("alice").get("integration").is_none(),
            "people have no flag at all"
        );
    }

    #[tokio::test]
    async fn no_integrations_means_no_extra_fields() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let (_, people) = fx.get("/v1/people", Some(&alice)).await;
        assert!(people.get("integrations").is_none());
        let (s, _, _) = hook(&fx, "anything", Some(TOKEN), json!({"text": "x"})).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
    }
}
