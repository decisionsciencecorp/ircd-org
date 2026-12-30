//! Change feed: `GET /v1/changes` (see `docs/API.md`, "Change feed").
//!
//! A long poll that tells a signed-in client *which* shared data changed, so
//! it can refetch just that through the normal, authorized routes. A change
//! is only a hint, `{topic, conv?}`: it never carries the data itself.
//!
//! - [`Hub`] keeps a bounded in-memory log of recent changes, numbered from
//!   1 in this process. A cursor is `<boot>-<seq>`; one from another boot,
//!   from the future, or older than the log answers `reset`.
//! - Every change has a [`Scope`]: everybody (profiles, emoji, ...), one
//!   account (its drafts, read markers, ...), or one conversation (pins,
//!   bookmarks, ...), delivered only to accounts that can see that
//!   conversation *when the hint is read* ([`Conv::visible_to`]).
//! - Writers do not call [`publish`] themselves: [`hook`] is a route layer
//!   that publishes after every successful mutating route listed in
//!   [`RULES`]; ingest publishes membership, operator, archive, and rename changes;
//!   the scheduled-send worker publishes delivery outcomes, and the reminder
//!   worker publishes firings, and the link preview worker publishes
//!   `previews` when a message's previews are ready. [`publish`] is the
//!   small API for anything else.
//! - Waiting never holds the database lock; a burst is coalesced into one
//!   answer; [`Hub::close`] ends every wait so shutdown is not held up.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{MatchedPath, Query, Request, State};
use axum::http::{HeaderMap, Method};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};

use crate::api::{caller, with_db, ApiError, ApiResult, Shared};
use crate::store::{self, Conv};

/// Longest accepted `wait`, in seconds (below common proxy timeouts).
pub const MAX_WAIT_SECS: u64 = 25;
/// Long polls one account may have waiting at once (tabs and devices).
pub const MAX_WAITERS_PER_ACCOUNT: usize = 6;
/// Changes kept in memory; an older cursor answers `reset`.
pub const LOG_CAPACITY: usize = 4096;
/// Most distinct hints in one answer; more answers `reset` instead.
pub const MAX_CHANGES: usize = 200;
/// After the first hint, wait this long for the rest of a burst.
pub const COALESCE: Duration = Duration::from_millis(200);
/// Request header naming the writing client (tab), so its own changes are
/// not echoed back to it. Matched by the `client` query of the long poll.
pub const CLIENT_HEADER: &str = "x-dsc-client";
/// Longest client id.
pub const MAX_CLIENT_LEN: usize = 64;
/// Largest response body the hook reads back to learn a conversation.
const RESPONSE_CAP: usize = 1 << 20;

/// Change topics. Everything a client may need to refetch.
pub mod topic {
    /// Profiles, custom status, and avatars (everybody).
    pub const PROFILES: &str = "profiles";
    /// Someone's do-not-disturb or quiet hours changed (`/v1/people` `paused`).
    pub const PRESENCE_DND: &str = "presence-dnd";
    /// Bookmarks of a conversation.
    pub const BOOKMARKS: &str = "bookmarks";
    /// Pins of a conversation.
    pub const PINS: &str = "pins";
    /// A channel's description, archive state, members, or operators.
    pub const CHANNEL_META: &str = "channel-meta";
    /// A channel was renamed (`conv` is its new name): refetch everything
    /// keyed by the channel.
    pub const CHANNEL_RENAME: &str = "channel-rename";
    /// A group DM's name or members.
    pub const GROUP_DMS: &str = "group-dms";
    /// User groups (everybody).
    pub const GROUPS: &str = "groups";
    /// Custom emoji (everybody).
    pub const EMOJI: &str = "emoji";
    /// The account's notification preferences.
    pub const PREFS: &str = "prefs";
    /// The account's mutes.
    pub const MUTES: &str = "mutes";
    /// The account's per-conversation notify levels.
    pub const NOTIFY_LEVELS: &str = "notify-levels";
    /// The account's followed threads.
    pub const FOLLOWS: &str = "follows";
    /// The account's drafts.
    pub const DRAFTS: &str = "drafts";
    /// The account's saved messages.
    pub const SAVES: &str = "saves";
    /// The account's sidebar sections.
    pub const SECTIONS: &str = "sections";
    /// The account's read markers (conversations, threads, Activity).
    pub const READ: &str = "read";
    /// The account's scheduled messages.
    pub const SCHEDULED: &str = "scheduled";
    /// The account's reminders (created, changed, or fired).
    pub const REMINDERS: &str = "reminders";
    /// Link previews of messages in a conversation (fetched or removed).
    pub const PREVIEWS: &str = "previews";
    /// Someone's published encryption keys changed (everybody: refetch the
    /// keys of open encrypted DMs).
    pub const E2EE_KEYS: &str = "e2ee-keys";
    /// The account's device link requests changed (asked or answered).
    pub const E2EE_LINKS: &str = "e2ee-links";
}

/// Every topic, in documentation order.
pub const TOPICS: &[&str] = &[
    topic::PROFILES,
    topic::PRESENCE_DND,
    topic::BOOKMARKS,
    topic::PINS,
    topic::CHANNEL_META,
    topic::CHANNEL_RENAME,
    topic::GROUP_DMS,
    topic::GROUPS,
    topic::EMOJI,
    topic::PREFS,
    topic::MUTES,
    topic::NOTIFY_LEVELS,
    topic::FOLLOWS,
    topic::DRAFTS,
    topic::SAVES,
    topic::SECTIONS,
    topic::READ,
    topic::SCHEDULED,
    topic::REMINDERS,
    topic::PREVIEWS,
    topic::E2EE_KEYS,
    topic::E2EE_LINKS,
];

/// Who may see a change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    /// Every signed-in account.
    All,
    /// One account (stored lowercase).
    Account(String),
    /// Accounts that can see this conversation when the hint is read.
    Conv(Conv),
}

impl Scope {
    pub fn account(name: &str) -> Self {
        Scope::Account(name.to_ascii_lowercase())
    }
}

#[derive(Debug, Clone)]
struct Entry {
    seq: u64,
    topic: &'static str,
    scope: Scope,
    /// The client id of the writer, if it sent one.
    origin: Option<String>,
}

#[derive(Default)]
struct Log {
    /// Sequence number of the newest change (0: none yet).
    head: u64,
    /// The newest changes, oldest first, with consecutive sequence numbers.
    entries: VecDeque<Entry>,
}

/// What a cursor can read.
#[derive(Debug)]
enum Read {
    Reset,
    Batch { head: u64, entries: Vec<Entry> },
}

/// The in-memory change log and its waiters.
pub struct Hub {
    boot: String,
    log: Mutex<Log>,
    tx: watch::Sender<u64>,
    closed: AtomicBool,
    waiters: Mutex<HashMap<String, Vec<Waiter>>>,
    next_waiter: AtomicU64,
}

impl Default for Hub {
    fn default() -> Self {
        Self::new()
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A boot id: random, or (if the OS has no randomness) the start time.
fn boot_id() -> String {
    let mut b = [0u8; 8];
    if getrandom::fill(&mut b).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        b = nanos.to_le_bytes();
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

impl Hub {
    pub fn new() -> Self {
        let (tx, _rx) = watch::channel(0u64);
        Self {
            boot: boot_id(),
            log: Mutex::new(Log::default()),
            tx,
            closed: AtomicBool::new(false),
            waiters: Mutex::new(HashMap::new()),
            next_waiter: AtomicU64::new(0),
        }
    }

    /// The cursor for "now".
    pub fn cursor(&self) -> String {
        self.format_cursor(lock(&self.log).head)
    }

    fn format_cursor(&self, seq: u64) -> String {
        format!("{}-{seq}", self.boot)
    }

    /// The sequence number of a cursor from this boot.
    fn parse_cursor(&self, raw: &str) -> Option<u64> {
        let (boot, seq) = raw.rsplit_once('-')?;
        if boot != self.boot || seq.is_empty() || !seq.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        seq.parse().ok()
    }

    /// Record a change and wake the waiters. Cheap; never touches the database.
    pub fn publish(&self, topic: &'static str, scope: Scope) {
        self.publish_from(topic, scope, None);
    }

    /// Like [`Hub::publish`], remembering the writing client so its own
    /// long poll skips the hint.
    pub fn publish_from(&self, topic: &'static str, scope: Scope, origin: Option<&str>) {
        let head = {
            let mut log = lock(&self.log);
            log.head += 1;
            let seq = log.head;
            log.entries.push_back(Entry {
                seq,
                topic,
                scope,
                origin: origin.map(str::to_string),
            });
            while log.entries.len() > LOG_CAPACITY {
                log.entries.pop_front();
            }
            seq
        };
        self.tx.send_replace(head);
    }

    /// End every wait now and answer later ones at once (shutdown).
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.tx.send_modify(|_| {});
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn read_since(&self, since: u64) -> Read {
        let log = lock(&self.log);
        if since > log.head {
            return Read::Reset;
        }
        let first = log.entries.front().map_or(log.head + 1, |e| e.seq);
        if since + 1 < first {
            // Changes after `since` were already dropped.
            return Read::Reset;
        }
        let skip = (since + 1 - first) as usize;
        Read::Batch {
            head: log.head,
            entries: log.entries.iter().skip(skip).cloned().collect(),
        }
    }

    /// Take one of `account`'s waiting slots. A proxy may keep an abandoned
    /// poll open (a reloaded page, a tab hidden and shown again), so the
    /// newest poll always gets in: an earlier poll of the same client, or
    /// else the oldest one when all slots are in use, ends early.
    fn enter(&self, account: &str, client: Option<&str>) -> Slot<'_> {
        let key = account.to_ascii_lowercase();
        let mut w = lock(&self.waiters);
        let list = w.entry(key.clone()).or_default();
        if client.is_some() {
            list.retain(|x| x.client.as_deref() != client);
        }
        while list.len() >= MAX_WAITERS_PER_ACCOUNT {
            list.remove(0);
        }
        let id = self.next_waiter.fetch_add(1, Ordering::SeqCst);
        let (tx, evicted) = oneshot::channel();
        list.push(Waiter {
            id,
            client: client.map(str::to_string),
            _evict: tx,
        });
        Slot {
            hub: self,
            key,
            id,
            evicted,
        }
    }

    /// `(topic, scope)` of every change after `since` (tests).
    #[cfg(test)]
    pub(crate) fn topics_since(&self, since: u64) -> Vec<(&'static str, Scope)> {
        match self.read_since(since) {
            Read::Batch { entries, .. } => {
                entries.into_iter().map(|e| (e.topic, e.scope)).collect()
            }
            Read::Reset => Vec::new(),
        }
    }

    #[cfg(test)]
    fn waiting(&self, account: &str) -> usize {
        lock(&self.waiters)
            .get(&account.to_ascii_lowercase())
            .map_or(0, Vec::len)
    }
}

/// One waiting slot; dropping `_evict` ends that poll early.
struct Waiter {
    id: u64,
    client: Option<String>,
    _evict: oneshot::Sender<()>,
}

/// A waiting long poll; dropping it (answered or cancelled) frees the slot.
struct Slot<'a> {
    hub: &'a Hub,
    key: String,
    id: u64,
    evicted: oneshot::Receiver<()>,
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        let mut w = lock(&self.hub.waiters);
        if let Some(list) = w.get_mut(&self.key) {
            list.retain(|x| x.id != self.id);
            if list.is_empty() {
                w.remove(&self.key);
            }
        }
    }
}

/// Publish a change: the API for code outside the request hook (for
/// example reminders or link previews). Hints only; never put data here.
pub fn publish(hub: &Hub, topic: &'static str, scope: Scope) {
    hub.publish(topic, scope);
}

/// A client id: 1 to [`MAX_CLIENT_LEN`] of `A-Z a-z 0-9 _ -`.
pub fn valid_client_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_CLIENT_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn client_header(headers: &HeaderMap) -> Option<String> {
    let v = headers.get(CLIENT_HEADER)?.to_str().ok()?.trim();
    valid_client_id(v).then(|| v.to_string())
}

// ---------------------------------------------------------------- route

pub fn routes() -> Router<Shared> {
    Router::new().route("/v1/changes", get(changes_route))
}

#[derive(Deserialize)]
struct ChangesQuery {
    since: Option<String>,
    wait: Option<String>,
    client: Option<String>,
}

fn parse_wait(raw: Option<&str>) -> ApiResult<u64> {
    let Some(raw) = raw.filter(|s| !s.is_empty()) else {
        return Ok(0);
    };
    let n: u64 = raw
        .parse()
        .map_err(|_| ApiError::bad_request("wait must be a whole number of seconds"))?;
    Ok(n.min(MAX_WAIT_SECS))
}

fn reset_body(hub: &Hub) -> Json<Value> {
    Json(json!({ "cursor": hub.cursor(), "reset": true }))
}

/// Whether `who` can see `conv` now. A group DM nobody has joined yet is
/// visible to its creator ([`crate::group_dms::get_visible`]).
fn sees(c: &rusqlite::Connection, conv: &Conv, who: &str) -> anyhow::Result<bool> {
    if conv.visible_to(c, who)? {
        return Ok(true);
    }
    match conv {
        Conv::Channel(name) if crate::group_dms::is_group_dm_name(name) => {
            Ok(crate::group_dms::get_visible(c, name, who)?.is_some())
        }
        _ => Ok(false),
    }
}

/// The hints in `entries` that `me` may see, deduplicated, oldest first:
/// `[{topic}, {topic, conv}]` with `conv` labelled for `me`.
async fn visible_hints(
    st: &Shared,
    me: &str,
    client: Option<&str>,
    entries: Vec<Entry>,
) -> ApiResult<Vec<Value>> {
    let me_key = me.to_ascii_lowercase();
    let mut picked: Vec<(&'static str, Option<Conv>)> = Vec::new();
    let mut convs: Vec<Conv> = Vec::new();
    for e in entries {
        if client.is_some() && e.origin.as_deref() == client {
            continue;
        }
        match e.scope {
            Scope::All => picked.push((e.topic, None)),
            Scope::Account(a) if a == me_key => picked.push((e.topic, None)),
            Scope::Account(_) => {}
            Scope::Conv(c) => {
                if !convs.contains(&c) {
                    convs.push(c.clone());
                }
                picked.push((e.topic, Some(c)));
            }
        }
    }
    let visible: HashSet<String> = if convs.is_empty() {
        HashSet::new()
    } else {
        let who = me.to_string();
        with_db(st, move |c| {
            let mut ok = HashSet::new();
            for conv in &convs {
                if sees(c, conv, &who)? {
                    ok.insert(conv.key());
                }
            }
            Ok(ok)
        })
        .await?
    };
    let mut seen: HashSet<(&'static str, String)> = HashSet::new();
    let mut out = Vec::new();
    for (topic, conv) in picked {
        let label = match &conv {
            Some(c) if !visible.contains(&c.key()) => continue,
            Some(c) => c.label(me),
            None => String::new(),
        };
        if !seen.insert((topic, label.clone())) {
            continue;
        }
        out.push(if conv.is_some() {
            json!({ "topic": topic, "conv": label })
        } else {
            json!({ "topic": topic })
        });
    }
    Ok(out)
}

/// `GET /v1/changes?since=<cursor>&wait=<secs>&client=<id>`.
async fn changes_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<ChangesQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let wait = parse_wait(q.wait.as_deref())?;
    let client = match q.client.filter(|s| !s.is_empty()) {
        Some(c) if valid_client_id(&c) => Some(c),
        Some(_) => return Err(ApiError::bad_request("bad client id")),
        None => None,
    };
    let hub = &st.changes;
    let Some(raw) = q.since.filter(|s| !s.is_empty()) else {
        // No cursor yet: where "now" is, without waiting.
        return Ok(Json(json!({ "cursor": hub.cursor(), "changes": [] })));
    };
    let Some(mut since) = hub.parse_cursor(&raw) else {
        return Ok(reset_body(hub));
    };
    let mut slot = (wait > 0).then(|| hub.enter(&me, client.as_deref()));
    // Subscribed before reading, so a change published in between still wakes us.
    let mut rx = hub.tx.subscribe();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(wait);
    let mut coalesced = false;
    loop {
        let (head, entries) = match hub.read_since(since) {
            Read::Reset => return Ok(reset_body(hub)),
            Read::Batch { head, entries } => (head, entries),
        };
        let hints = visible_hints(&st, &me, client.as_deref(), entries).await?;
        if !hints.is_empty() {
            if !coalesced && wait > 0 && !hub.is_closed() {
                // Let the rest of a burst arrive, then answer with all of it.
                coalesced = true;
                tokio::time::sleep(COALESCE).await;
                continue;
            }
            if hints.len() > MAX_CHANGES {
                return Ok(Json(
                    json!({ "cursor": hub.format_cursor(head), "reset": true }),
                ));
            }
            return Ok(Json(
                json!({ "cursor": hub.format_cursor(head), "changes": hints }),
            ));
        }
        since = head;
        let Some(slot) = slot.as_mut().filter(|_| !hub.is_closed()) else {
            break;
        };
        tokio::select! {
            got = tokio::time::timeout_at(deadline, rx.changed()) => {
                // Timed out, or the hub is gone.
                if !matches!(got, Ok(Ok(()))) {
                    break;
                }
            }
            // Replaced by a newer poll of this account.
            _ = &mut slot.evicted => break,
        }
    }
    Ok(Json(
        json!({ "cursor": hub.format_cursor(since), "changes": [] }),
    ))
}

// ---------------------------------------------------------------- hook

/// Where a route's change scope comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// Everybody.
    All,
    /// The caller only.
    Account,
    /// A `#channel` / `@peer` / `#gdm-...` path parameter.
    PathConv(&'static str),
    /// The conversation of the message named by the `msgid` path parameter.
    MsgidConv,
    /// The conversation of the bookmark named by the `id` path parameter,
    /// read before the handler deletes it.
    BookmarkConv,
    /// The `conv` field of the JSON response.
    ResponseConv,
}

/// One mutating route and the change it makes.
#[derive(Debug, Clone, Copy)]
pub struct Rule {
    pub methods: &'static [&'static str],
    /// The route pattern exactly as registered (`MatchedPath`).
    pub path: &'static str,
    pub topic: &'static str,
    pub from: Source,
}

const fn rule(
    methods: &'static [&'static str],
    path: &'static str,
    topic: &'static str,
    from: Source,
) -> Rule {
    Rule {
        methods,
        path,
        topic,
        from,
    }
}

const PUT_DELETE: &[&str] = &["PUT", "DELETE"];

/// Every mutating route that changes shared or per-account data.
pub const RULES: &[Rule] = &[
    rule(&["PUT"], "/v1/profile", topic::PROFILES, Source::All),
    rule(
        PUT_DELETE,
        "/v1/profile/status",
        topic::PROFILES,
        Source::All,
    ),
    rule(
        PUT_DELETE,
        "/v1/profile/avatar",
        topic::PROFILES,
        Source::All,
    ),
    // Also `presence-dnd` (everybody) when DND or quiet hours changed.
    rule(
        &["PUT"],
        "/v1/preferences/notifications",
        topic::PREFS,
        Source::Account,
    ),
    rule(
        &["PUT"],
        "/v1/preferences/link-previews",
        topic::PREFS,
        Source::Account,
    ),
    rule(
        PUT_DELETE,
        "/v1/mutes/{conv}",
        topic::MUTES,
        Source::Account,
    ),
    rule(
        PUT_DELETE,
        "/v1/notify-levels/{conv}",
        topic::NOTIFY_LEVELS,
        Source::Account,
    ),
    rule(
        PUT_DELETE,
        "/v1/threads/{msgid}/follow",
        topic::FOLLOWS,
        Source::Account,
    ),
    rule(
        &["POST"],
        "/v1/threads/{msgid}/read",
        topic::READ,
        Source::Account,
    ),
    rule(PUT_DELETE, "/v1/drafts", topic::DRAFTS, Source::Account),
    rule(
        PUT_DELETE,
        "/v1/saves/{msgid}",
        topic::SAVES,
        Source::Account,
    ),
    rule(
        &["PUT"],
        "/v1/sidebar/sections",
        topic::SECTIONS,
        Source::Account,
    ),
    rule(&["POST"], "/v1/read", topic::READ, Source::Account),
    rule(&["POST"], "/v1/unread", topic::READ, Source::Account),
    rule(&["POST"], "/v1/read/all", topic::READ, Source::Account),
    rule(&["POST"], "/v1/activity/read", topic::READ, Source::Account),
    rule(
        &["POST"],
        "/v1/scheduled",
        topic::SCHEDULED,
        Source::Account,
    ),
    rule(
        &["PATCH", "DELETE"],
        "/v1/scheduled/{id}",
        topic::SCHEDULED,
        Source::Account,
    ),
    rule(
        &["POST"],
        "/v1/reminders",
        topic::REMINDERS,
        Source::Account,
    ),
    rule(
        &["PATCH", "DELETE"],
        "/v1/reminders/{id}",
        topic::REMINDERS,
        Source::Account,
    ),
    rule(
        PUT_DELETE,
        "/v1/pins/{msgid}",
        topic::PINS,
        Source::MsgidConv,
    ),
    rule(
        &["DELETE"],
        "/v1/messages/{msgid}/previews",
        topic::PREVIEWS,
        Source::MsgidConv,
    ),
    rule(
        &["POST"],
        "/v1/bookmarks",
        topic::BOOKMARKS,
        Source::ResponseConv,
    ),
    rule(
        &["DELETE"],
        "/v1/bookmarks/{id}",
        topic::BOOKMARKS,
        Source::BookmarkConv,
    ),
    rule(
        &["PUT"],
        "/v1/channels/{channel}/meta",
        topic::CHANNEL_META,
        Source::PathConv("channel"),
    ),
    rule(
        &["POST"],
        "/v1/group-dms",
        topic::GROUP_DMS,
        Source::ResponseConv,
    ),
    rule(
        &["PATCH"],
        "/v1/group-dms/{conv}",
        topic::GROUP_DMS,
        Source::PathConv("conv"),
    ),
    rule(
        PUT_DELETE,
        "/v1/groups/{handle}",
        topic::GROUPS,
        Source::All,
    ),
    rule(&["POST"], "/v1/emoji", topic::EMOJI, Source::All),
    rule(&["DELETE"], "/v1/emoji/{name}", topic::EMOJI, Source::All),
    rule(&["PUT"], "/v1/e2ee/identity", topic::E2EE_KEYS, Source::All),
    rule(&["POST"], "/v1/e2ee/devices", topic::E2EE_KEYS, Source::All),
    rule(
        &["POST"],
        "/v1/e2ee/devices/{id}/revoke",
        topic::E2EE_KEYS,
        Source::All,
    ),
    rule(
        &["POST"],
        "/v1/e2ee/links",
        topic::E2EE_LINKS,
        Source::Account,
    ),
    rule(
        &["POST"],
        "/v1/e2ee/links/{id}/approve",
        topic::E2EE_LINKS,
        Source::Account,
    ),
];

/// Mutating routes that publish nothing: sessions, files (they reach
/// clients as messages), and push subscriptions (one device's own).
pub const UNTRACKED: &[(&str, &str)] = &[
    ("POST", "/v1/session"),
    ("DELETE", "/v1/session"),
    ("POST", "/v1/session/irc-ticket"),
    ("POST", "/v1/files"),
    ("DELETE", "/v1/files/{id}"),
    ("POST", "/v1/push/subscribe"),
    ("DELETE", "/v1/push/subscribe/{id}"),
];

/// The rule for a matched route, if it publishes.
pub fn rule_for(method: &str, path: &str) -> Option<&'static Rule> {
    RULES
        .iter()
        .find(|r| r.path == path && r.methods.contains(&method))
}

/// Decode `%XX` escapes; `None` for a bad escape or invalid UTF-8.
fn pct_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The value of path parameter `name` of `pattern` in `path`, decoded.
fn path_param(pattern: &str, path: &str, name: &str) -> Option<String> {
    let pat: Vec<&str> = pattern.split('/').collect();
    let got: Vec<&str> = path.split('/').collect();
    if pat.len() != got.len() {
        return None;
    }
    pat.iter()
        .zip(got)
        .find(|(p, _)| p.strip_prefix('{').and_then(|x| x.strip_suffix('}')) == Some(name))
        .and_then(|(_, v)| pct_decode(v))
}

/// Do-not-disturb and quiet-hour settings, to see whether a PUT changed them.
type DndSig = (
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

async fn dnd_sig(st: &Shared, me: &str) -> Option<DndSig> {
    let me = me.to_string();
    with_db(st, move |c| {
        let p = crate::prefs::get_prefs(c, &me)?;
        Ok((p.dnd_until, p.quiet_start, p.quiet_end, p.quiet_tz))
    })
    .await
    .ok()
}

async fn bookmark_conv(st: &Shared, id: Option<String>) -> Option<Conv> {
    let id = id?.parse::<i64>().ok().filter(|n| *n > 0)?;
    let key = with_db(st, move |c| {
        Ok(c.query_row(
            "SELECT conv FROM bookmarks WHERE id = ?1",
            params![id],
            |r| r.get::<_, String>(0),
        )
        .optional()?)
    })
    .await
    .ok()??;
    Conv::from_key(&key)
}

async fn msgid_conv(st: &Shared, msgid: Option<String>) -> Option<Conv> {
    let msgid = msgid?;
    let key = with_db(st, move |c| store::message_conv(c, &msgid))
        .await
        .ok()??;
    Conv::from_key(&key)
}

/// Route layer: after a successful mutating route listed in [`RULES`],
/// publish its change. The response is never altered.
pub async fn hook(State(st): State<Shared>, req: Request, next: Next) -> Response {
    let m = req.method();
    if m == Method::GET || m == Method::HEAD || m == Method::OPTIONS {
        return next.run(req).await;
    }
    let Some(pattern) = req
        .extensions()
        .get::<MatchedPath>()
        .map(|m| m.as_str().to_string())
    else {
        return next.run(req).await;
    };
    let Some(rule) = rule_for(req.method().as_str(), &pattern) else {
        return next.run(req).await;
    };
    // Unauthenticated: the handler answers 401 and nothing changed.
    let Ok(me) = caller(&st, req.headers()) else {
        return next.run(req).await;
    };
    let origin = client_header(req.headers());
    let path = req.uri().path().to_string();
    let param = |name: &str| path_param(&pattern, &path, name);
    let before_conv = match rule.from {
        Source::BookmarkConv => bookmark_conv(&st, param("id")).await,
        _ => None,
    };
    let dnd_before = if rule.topic == topic::PREFS {
        dnd_sig(&st, &me).await
    } else {
        None
    };

    let resp = next.run(req).await;
    if !resp.status().is_success() {
        return resp;
    }

    let (resp, scope) = match rule.from {
        Source::All => (resp, Some(Scope::All)),
        Source::Account => (resp, Some(Scope::account(&me))),
        Source::PathConv(name) => (
            resp,
            param(name)
                .and_then(|v| Conv::parse(&v, &me))
                .map(Scope::Conv),
        ),
        Source::MsgidConv => (resp, msgid_conv(&st, param("msgid")).await.map(Scope::Conv)),
        Source::BookmarkConv => (resp, before_conv.map(Scope::Conv)),
        Source::ResponseConv => {
            let (parts, body) = resp.into_parts();
            let Ok(bytes) = axum::body::to_bytes(body, RESPONSE_CAP).await else {
                return ApiError::internal().into_response();
            };
            let conv = serde_json::from_slice::<Value>(&bytes)
                .ok()
                .and_then(|v| v.get("conv").and_then(Value::as_str).map(str::to_string))
                .and_then(|label| Conv::parse(&label, &me));
            (
                Response::from_parts(parts, Body::from(bytes)),
                conv.map(Scope::Conv),
            )
        }
    };
    let hub = &st.changes;
    match scope {
        Some(scope) => hub.publish_from(rule.topic, scope, origin.as_deref()),
        None => tracing::debug!(route = %pattern, "change without a conversation; not published"),
    }
    if rule.topic == topic::PREFS {
        let after = dnd_sig(&st, &me).await;
        if after.is_some() && after != dnd_before {
            hub.publish_from(topic::PRESENCE_DND, Scope::All, origin.as_deref());
        }
    }
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};
    use axum::http::header::AUTHORIZATION;
    use axum::http::StatusCode;

    fn hints(v: &Value) -> Vec<Value> {
        v["changes"].as_array().cloned().unwrap_or_default()
    }

    fn has(v: &Value, topic: &str, conv: Option<&str>) -> bool {
        hints(v).iter().any(|h| {
            h["topic"] == topic
                && match conv {
                    Some(c) => h["conv"] == c,
                    None => h.get("conv").is_none(),
                }
        })
    }

    async fn cursor(fx: &Fx, token: &str) -> String {
        let (s, b) = fx.get("/v1/changes", Some(token)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["changes"], json!([]));
        b["cursor"].as_str().unwrap().to_string()
    }

    async fn poll(fx: &Fx, token: &str, since: &str) -> Value {
        let (s, b) = fx
            .get(&format!("/v1/changes?since={since}&wait=0"), Some(token))
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        b
    }

    /// alice (operator) and bob in #lab with message m1, a DM d1 from alice
    /// to bob; carol is not a member.
    fn lab(fx: &Fx) {
        fx.feed(rec(
            "j1",
            "JOIN",
            "alice",
            "#lab",
            "",
            json!({"dsc/op": "1"}),
        ));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec("m1", "PRIVMSG", "alice", "#lab", "hello", json!({})));
        fx.feed(rec("d1", "PRIVMSG", "alice", "bob", "psst", json!({})));
    }

    #[test]
    fn cursors_and_the_log() {
        let hub = Hub::new();
        assert_eq!(hub.boot.len(), 16);
        let c0 = hub.cursor();
        assert_eq!(hub.parse_cursor(&c0), Some(0));
        let late = format!("{}-", hub.boot);
        let plus = format!("{}-+1", hub.boot);
        for bad in ["", "x", "-1", "abc-1", late.as_str(), plus.as_str()] {
            assert_eq!(hub.parse_cursor(bad), None, "{bad}");
        }
        assert!(
            matches!(hub.read_since(0), Read::Batch { head: 0, ref entries } if entries.is_empty())
        );
        assert!(matches!(hub.read_since(1), Read::Reset), "from the future");
        hub.publish(topic::EMOJI, Scope::All);
        publish(&hub, topic::DRAFTS, Scope::account("Alice"));
        match hub.read_since(1) {
            Read::Batch { head, entries } => {
                assert_eq!(head, 2);
                assert_eq!(entries.len(), 1);
                assert_eq!(entries[0].topic, topic::DRAFTS);
                assert_eq!(entries[0].scope, Scope::Account("alice".into()));
            }
            Read::Reset => panic!("no reset"),
        }
        for _ in 0..LOG_CAPACITY {
            hub.publish(topic::EMOJI, Scope::All);
        }
        assert!(
            matches!(hub.read_since(0), Read::Reset),
            "dropped from the log"
        );
        assert!(
            matches!(hub.read_since(2), Read::Batch { .. }),
            "oldest kept is 3"
        );
        let head = (LOG_CAPACITY + 2) as u64;
        match hub.read_since(head) {
            Read::Batch { head: h, entries } => {
                assert_eq!(h, head);
                assert!(entries.is_empty());
            }
            Read::Reset => panic!("current cursor"),
        }
        assert_ne!(Hub::default().boot, hub.boot, "each boot differs");
    }

    #[test]
    fn waiter_slots() {
        let hub = Hub::new();
        let mut slots: Vec<_> = (0..MAX_WAITERS_PER_ACCOUNT)
            .map(|_| hub.enter("Bob", None))
            .collect();
        assert!(
            hub.enter("alice", None).evicted.try_recv().is_err(),
            "per account"
        );
        assert_eq!(hub.waiting("bob"), MAX_WAITERS_PER_ACCOUNT);
        // Full: the newest gets in and the oldest ends.
        let newest = hub.enter("bob", Some("tab-a"));
        assert_eq!(hub.waiting("bob"), MAX_WAITERS_PER_ACCOUNT);
        assert_eq!(
            slots[0].evicted.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        );
        assert_eq!(
            slots[1].evicted.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        );
        // The same client replaces only its own earlier poll.
        let mut newest = newest;
        let again = hub.enter("bob", Some("tab-a"));
        assert_eq!(
            newest.evicted.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        );
        assert_eq!(
            slots[1].evicted.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        );
        drop(newest);
        assert_eq!(hub.waiting("bob"), MAX_WAITERS_PER_ACCOUNT);
        drop(slots);
        drop(again);
        assert_eq!(hub.waiting("bob"), 0);
        assert!(lock(&hub.waiters).is_empty());
    }

    #[test]
    fn helpers() {
        assert_eq!(pct_decode("%23lab").as_deref(), Some("#lab"));
        assert_eq!(pct_decode("a%40b%2Fc").as_deref(), Some("a@b/c"));
        assert_eq!(pct_decode("%2"), None);
        assert_eq!(pct_decode("%zz"), None);
        assert_eq!(pct_decode("%ff"), None, "not UTF-8");
        assert_eq!(
            path_param(
                "/v1/channels/{channel}/meta",
                "/v1/channels/%23Lab/meta",
                "channel"
            )
            .as_deref(),
            Some("#Lab")
        );
        assert_eq!(
            path_param("/v1/pins/{msgid}", "/v1/pins/a/b", "msgid"),
            None
        );
        assert_eq!(path_param("/v1/pins/{msgid}", "/v1/pins/m1", "id"), None);
        assert!(valid_client_id("tab-1_A"));
        let long = "x".repeat(MAX_CLIENT_LEN + 1);
        for bad in ["", "a b", "a.b", long.as_str()] {
            assert!(!valid_client_id(bad), "{bad}");
        }
        let mut h = HeaderMap::new();
        assert_eq!(client_header(&h), None);
        h.insert(CLIENT_HEADER, " tab1 ".parse().unwrap());
        assert_eq!(client_header(&h).as_deref(), Some("tab1"));
        h.insert(CLIENT_HEADER, "bad id".parse().unwrap());
        assert_eq!(client_header(&h), None);
        assert_eq!(parse_wait(None).unwrap(), 0);
        assert_eq!(parse_wait(Some("")).unwrap(), 0);
        assert_eq!(parse_wait(Some("9")).unwrap(), 9);
        assert_eq!(parse_wait(Some("600")).unwrap(), MAX_WAIT_SECS);
        assert!(parse_wait(Some("-1")).is_err());
        assert_eq!(
            rule_for("PUT", "/v1/pins/{msgid}").unwrap().topic,
            topic::PINS
        );
        assert!(rule_for("GET", "/v1/pins/{msgid}").is_none());
        assert_eq!(TOPICS.len(), 22);
    }

    /// Every mutating route in docs/API.md publishes or is listed as untracked.
    #[test]
    fn every_documented_write_is_covered() {
        fn norm(p: &str) -> String {
            let p = p.split('?').next().unwrap();
            p.split('/')
                .map(|s| if s.starts_with('{') { "{}" } else { s })
                .collect::<Vec<_>>()
                .join("/")
        }
        let doc = include_str!("../docs/API.md");
        let mut covered: HashSet<(String, String)> = HashSet::new();
        for r in RULES {
            for m in r.methods {
                assert!(
                    covered.insert((m.to_string(), norm(r.path))),
                    "duplicate rule {m} {}",
                    r.path
                );
            }
        }
        for (m, p) in UNTRACKED {
            assert!(
                rule_for(m, p).is_none(),
                "{m} {p} both tracked and untracked"
            );
            covered.insert((m.to_string(), norm(p)));
        }
        let mut documented = HashSet::new();
        for line in doc.lines() {
            let Some(rest) = line.strip_prefix("### `") else {
                continue;
            };
            let Some((method, path)) = rest.trim_end_matches('`').split_once(' ') else {
                continue;
            };
            if !["POST", "PUT", "PATCH", "DELETE"].contains(&method) {
                continue;
            }
            let key = (method.to_string(), norm(path));
            assert!(covered.contains(&key), "{method} {path} has no change rule");
            documented.insert(key);
        }
        for key in &covered {
            assert!(documented.contains(key), "{key:?} is not documented");
        }
        for t in TOPICS {
            assert!(
                doc.contains(&format!("`{t}`")),
                "topic {t} is not documented"
            );
        }
    }

    #[tokio::test]
    async fn needs_a_token_and_checks_input() {
        let fx = Fx::new();
        let (s, _) = fx.get("/v1/changes", None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
        let alice = fx.login("alice").await;
        let c = cursor(&fx, &alice).await;
        let (s, _) = fx
            .get(&format!("/v1/changes?since={c}&wait=x"), Some(&alice))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let (s, _) = fx
            .get(&format!("/v1/changes?since={c}&client=a.b"), Some(&alice))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let b = poll(&fx, &alice, &c).await;
        assert_eq!(b["changes"], json!([]));
        assert_eq!(b["cursor"], c.as_str());
        let future = format!("{}-99", fx.state.changes.boot);
        for bad in ["nope", "0000000000000000-0", future.as_str()] {
            let b = poll(&fx, &alice, bad).await;
            assert_eq!(b["reset"], true, "{bad}");
            assert_eq!(b["cursor"], c.as_str());
            assert!(b.get("changes").is_none());
        }
    }

    #[tokio::test]
    async fn shared_and_per_account_topics() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let c = cursor(&fx, &bob).await;

        let (s, _) = fx
            .send(
                "PUT",
                "/v1/profile",
                Some(&alice),
                Some(json!({"display_name": "Al"})),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/drafts",
                Some(&alice),
                Some(json!({"conv": "@bob", "text": "hi"})),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/drafts",
                Some(&alice),
                Some(json!({"conv": "@bob", "text": "hi again"})),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        // A refused write publishes nothing.
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/profile",
                Some(&alice),
                Some(json!({"display_name": "\u{0007}"})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);

        let b = poll(&fx, &bob, &c).await;
        assert_eq!(hints(&b), vec![json!({"topic": "profiles"})], "{b}");
        let a = poll(&fx, &alice, &c).await;
        assert_eq!(
            hints(&a),
            vec![json!({"topic": "profiles"}), json!({"topic": "drafts"})],
            "deduplicated, oldest first: {a}"
        );
        // Bob's new cursor is past everything so far.
        let b2 = poll(&fx, &bob, b["cursor"].as_str().unwrap()).await;
        assert_eq!(b2["changes"], json!([]));
    }

    #[tokio::test]
    async fn conversation_topics_reach_only_those_who_can_see_it() {
        let fx = Fx::new();
        lab(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;
        let c = cursor(&fx, &carol).await;

        let (s, _) = fx.send("PUT", "/v1/pins/m1", Some(&alice), None).await;
        assert_eq!(s, StatusCode::OK);
        let (s, _) = fx.send("PUT", "/v1/pins/d1", Some(&alice), None).await;
        assert_eq!(s, StatusCode::OK);
        let (s, created) = fx
            .send(
                "POST",
                "/v1/bookmarks",
                Some(&bob),
                Some(json!({"conv": "#lab", "title": "Docs", "url": "https://example.com/"})),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED, "{created}");
        assert_eq!(
            created["conv"], "#lab",
            "the response body is passed through"
        );
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/channels/%23lab/meta",
                Some(&alice),
                Some(json!({"description": "Lab"})),
            )
            .await;
        assert!(s.is_success(), "{s}");

        let b = poll(&fx, &bob, &c).await;
        assert!(has(&b, "pins", Some("#lab")), "{b}");
        assert!(
            has(&b, "pins", Some("@alice")),
            "DMs are labelled for the viewer: {b}"
        );
        assert!(has(&b, "bookmarks", Some("#lab")), "{b}");
        assert!(has(&b, "channel-meta", Some("#lab")), "{b}");
        let a = poll(&fx, &alice, &c).await;
        assert!(has(&a, "pins", Some("@bob")), "{a}");
        let k = poll(&fx, &carol, &c).await;
        assert_eq!(k["changes"], json!([]), "carol sees none of it: {k}");
        assert_eq!(k["cursor"], b["cursor"]);

        // Deleting a bookmark: its conversation is read before it is gone.
        let c2 = b["cursor"].as_str().unwrap().to_string();
        let id = created["id"].as_i64().unwrap();
        let (s, _) = fx
            .send("DELETE", &format!("/v1/bookmarks/{id}"), Some(&bob), None)
            .await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        let a = poll(&fx, &alice, &c2).await;
        assert_eq!(
            hints(&a),
            vec![json!({"topic": "bookmarks", "conv": "#lab"})]
        );

        // Visibility is checked when the hint is read: bob left #lab.
        let c3 = a["cursor"].as_str().unwrap().to_string();
        let (s, _) = fx.send("DELETE", "/v1/pins/m1", Some(&alice), None).await;
        assert!(s.is_success(), "{s}");
        fx.feed(rec("p2", "PART", "bob", "#lab", "", json!({})));
        let b = poll(&fx, &bob, &c3).await;
        assert_eq!(b["changes"], json!([]), "{b}");
        let a = poll(&fx, &alice, &c3).await;
        assert!(has(&a, "pins", Some("#lab")), "{a}");
    }

    #[tokio::test]
    async fn group_dms_and_untracked_routes() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let c = cursor(&fx, &alice).await;
        let (s, g) = fx
            .send(
                "POST",
                "/v1/group-dms",
                Some(&alice),
                Some(json!({"members": ["bob", "carol"]})),
            )
            .await;
        assert!(s.is_success(), "{g}");
        let conv = g["conv"].as_str().unwrap().to_string();
        // Nobody joined yet: only its creator can see it.
        let a = poll(&fx, &alice, &c).await;
        assert!(has(&a, "group-dms", Some(&conv)), "{a}");
        let b = poll(&fx, &bob, &c).await;
        assert_eq!(b["changes"], json!([]), "{b}");
        fx.feed(rec("gj", "JOIN", "alice", &conv, "", json!({})));
        fx.feed(rec("gk", "JOIN", "bob", &conv, "", json!({})));
        let c = a["cursor"].as_str().unwrap().to_string();
        let (s, _) = fx
            .send(
                "PATCH",
                &format!("/v1/group-dms/{}", conv.replace('#', "%23")),
                Some(&alice),
                Some(json!({"display_name": "Crew"})),
            )
            .await;
        assert!(s.is_success());
        let b = poll(&fx, &bob, &c).await;
        assert_eq!(
            hints(&b),
            vec![json!({"topic": "group-dms", "conv": conv.clone()})],
            "{b}"
        );
        let a = poll(&fx, &alice, &c).await;

        // Push subscriptions and sessions publish nothing.
        let c2 = a["cursor"].as_str().unwrap().to_string();
        let (s, _) = fx
            .send("DELETE", "/v1/push/subscribe/00", Some(&alice), None)
            .await;
        assert!(!s.is_server_error());
        let a = poll(&fx, &alice, &c2).await;
        assert_eq!(a["changes"], json!([]));
        assert_eq!(a["cursor"], c2.as_str());
    }

    #[tokio::test]
    async fn presence_dnd_only_when_dnd_or_quiet_hours_change() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let c = cursor(&fx, &bob).await;
        let put = |body: Value| {
            fx.send(
                "PUT",
                "/v1/preferences/notifications",
                Some(&alice),
                Some(body),
            )
        };
        assert_eq!(put(json!({"desktop_mode": "none"})).await.0, StatusCode::OK);
        let b = poll(&fx, &bob, &c).await;
        assert_eq!(b["changes"], json!([]), "{b}");
        let a = poll(&fx, &alice, &c).await;
        assert_eq!(hints(&a), vec![json!({"topic": "prefs"})]);

        let c = b["cursor"].as_str().unwrap().to_string();
        assert_eq!(
            put(json!({"quiet_start": "22:00", "quiet_end": "07:00"}))
                .await
                .0,
            StatusCode::OK
        );
        let b = poll(&fx, &bob, &c).await;
        assert_eq!(hints(&b), vec![json!({"topic": "presence-dnd"})], "{b}");
        // Same values again: no presence change.
        let c = b["cursor"].as_str().unwrap().to_string();
        assert_eq!(
            put(json!({"quiet_start": "22:00", "quiet_end": "07:00"}))
                .await
                .0,
            StatusCode::OK
        );
        assert_eq!(poll(&fx, &bob, &c).await["changes"], json!([]));
    }

    #[tokio::test]
    async fn the_writing_client_is_not_echoed() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let c = cursor(&fx, &alice).await;
        let req = axum::http::Request::builder()
            .method("PUT")
            .uri("/v1/drafts")
            .header(AUTHORIZATION, format!("Bearer {alice}"))
            .header(CLIENT_HEADER, "tab-a")
            .body(Body::from(json!({"conv": "@bob", "text": "x"}).to_string()))
            .unwrap();
        assert_eq!(fx.raw(req).await.0, StatusCode::OK);
        let (_, own) = fx
            .get(&format!("/v1/changes?since={c}&client=tab-a"), Some(&alice))
            .await;
        assert_eq!(own["changes"], json!([]), "{own}");
        assert_ne!(own["cursor"], c.as_str(), "but the cursor moves on");
        let (_, other) = fx
            .get(&format!("/v1/changes?since={c}&client=tab-b"), Some(&alice))
            .await;
        assert_eq!(hints(&other), vec![json!({"topic": "drafts"})]);
    }

    #[tokio::test]
    async fn a_waiting_poll_wakes_on_a_change_and_on_close() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let c = cursor(&fx, &bob).await;
        let uri = format!("/v1/changes?since={c}&wait=20");
        let started = std::time::Instant::now();
        let (got, _) = tokio::join!(fx.get(&uri, Some(&bob)), async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            // Bob's own per-account change does not wake him for alice's.
            fx.send(
                "PUT",
                "/v1/drafts",
                Some(&alice),
                Some(json!({"conv": "@bob", "text": "x"})),
            )
            .await;
            tokio::time::sleep(Duration::from_millis(100)).await;
            fx.send(
                "PUT",
                "/v1/profile/status",
                Some(&alice),
                Some(json!({"emoji": "🌴", "text": "away"})),
            )
            .await
        });
        assert_eq!(got.0, StatusCode::OK);
        assert_eq!(
            hints(&got.1),
            vec![json!({"topic": "profiles"})],
            "{}",
            got.1
        );
        assert!(started.elapsed() < Duration::from_secs(10));
        assert_eq!(fx.state.changes.waiting("bob"), 0, "slot released");

        let c = got.1["cursor"].as_str().unwrap().to_string();
        let uri = format!("/v1/changes?since={c}&wait=20");
        let started = std::time::Instant::now();
        let (got, _) = tokio::join!(fx.get(&uri, Some(&bob)), async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            fx.state.changes.close();
        });
        assert_eq!(got.0, StatusCode::OK);
        assert_eq!(got.1["changes"], json!([]));
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "shutdown is not held up"
        );
        // Closed: later polls answer at once.
        let (s, b) = fx.get(&uri, Some(&bob)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["changes"], json!([]));
    }

    #[tokio::test]
    async fn a_newer_poll_ends_an_abandoned_one() {
        let fx = Fx::new();
        let bob = fx.login("bob").await;
        let c = cursor(&fx, &bob).await;
        let uri = format!("/v1/changes?since={c}&wait=20&client=tab-a");
        let started = std::time::Instant::now();
        let (got, _) = tokio::join!(fx.get(&uri, Some(&bob)), async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            // A poll that does not wait takes no slot.
            let now = format!("/v1/changes?since={c}&wait=0&client=tab-a");
            assert_eq!(fx.get(&now, Some(&bob)).await.0, StatusCode::OK);
            assert_eq!(fx.state.changes.waiting("bob"), 1);
            fx.state.changes.enter("bob", Some("tab-a")).id
        });
        assert_eq!(got.0, StatusCode::OK, "{}", got.1);
        assert_eq!(got.1["changes"], json!([]));
        assert_eq!(got.1["cursor"], c.as_str());
        assert!(started.elapsed() < Duration::from_secs(10));
        assert_eq!(fx.state.changes.waiting("bob"), 0);
    }

    #[tokio::test]
    async fn too_many_hints_answer_reset() {
        let fx = Fx::new();
        let bob = fx.login("bob").await;
        let c = cursor(&fx, &bob).await;
        // Distinct conversations, all visible to bob (his DMs).
        for i in 0..=MAX_CHANGES {
            fx.state
                .changes
                .publish(topic::PINS, Scope::Conv(Conv::dm("bob", &format!("p{i}"))));
        }
        let b = poll(&fx, &bob, &c).await;
        assert_eq!(b["reset"], true);
        assert_eq!(b["cursor"], fx.state.changes.cursor().as_str());
    }
}
