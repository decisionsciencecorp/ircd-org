//! Calls, slice 1: 1:1 audio calls in DMs (see `docs/dev/calls.md` and the
//! design note `docs/dev/calls-design.md`).
//!
//! The media goes browser to browser over WebRTC, relayed by the operator's
//! TURN server (coturn) when the two cannot connect directly. No Toight
//! process touches audio. The sidecar owns everything else:
//!
//! - **State.** A call belongs to one DM and moves `ringing` → `active` →
//!   `ended` (with a reason). Live calls are in memory ([`Calls`]); every
//!   state change is also written to the `calls` table so the DM line can
//!   show the outcome later. At startup, rows the last run left open are
//!   ended with reason `restart` ([`recover`]).
//! - **Who.** Only the two accounts of the DM. Identity is the bearer
//!   session's account, never a request field. Anyone else gets 404.
//! - **Legs.** The caller's leg is bound to the session that started the
//!   call, the callee's to the session that answered. Only that session may
//!   send or receive signaling for its account; other sessions of the same
//!   account see the call and may hang up, nothing else.
//! - **Limits.** One live call per DM (starting another returns it, so two
//!   people pressing Call at once end up in one call) and one per account
//!   (`peer is on another call`). Signals: at most [`MAX_SIGNAL_BYTES`]
//!   each, [`MAX_PENDING_SIGNALS`] waiting per leg, [`MAX_SIGNALS_PER_WINDOW`]
//!   per [`SIGNAL_WINDOW_MS`] per leg.
//! - **Timeouts.** A sweeper ([`spawn_sweeper`]) ends a call that rang
//!   `ring_secs` unanswered (`missed`), and a call whose leg has not polled
//!   for [`LEG_GRACE_MS`] (`lost`).
//! - **Signaling** (offers, answers, ICE candidates) passes between the two
//!   legs through `POST` / `GET /v1/calls/{id}/signal`, in memory only. It
//!   is never parsed beyond its size, never stored, never logged, and never
//!   sent over IRC: it carries people's network addresses, and dsc-ircd's
//!   event log keeps everything forever.
//! - **Ringing.** A `calls` change hint to both accounts on every change,
//!   and (with `[push]`) a `call` push to the callee, held back by
//!   do-not-disturb and quiet hours like other pushes.
//! - **TURN.** Time-limited "TURN REST" credentials (`<expiry>:<account>`,
//!   HMAC-SHA1 of it with the secret shared with coturn), minted only for
//!   the session that started or answered the call, sent only in that JSON
//!   response, never logged.
//! - **The DM line.** The caller's own client sends one ordinary DM
//!   `PRIVMSG` tagged [`CALL_TAG`]; ingest links it to the call ([`attach`])
//!   and does not push it as a DM. A call that ends `missed` gives the callee
//!   a `missed_call` Activity item on that line.

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as UrlPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;

use crate::api::{self, caller, json_body, with_db, ApiError, ApiResult, Shared};
use crate::changes::{topic, Scope};
use crate::clock;
use crate::config::CallsConfig;
use crate::push::now_ms;
use crate::store::Conv;

/// Client tag on the caller's DM line; its value is the call id.
pub const CALL_TAG: &str = "+dsc/call";
/// Activity kind for the callee when a call rang unanswered.
pub const MISSED_CALL: &str = "missed_call";

/// Largest signal request body (one offer, answer, or candidate).
pub const MAX_SIGNAL_BYTES: usize = 16 * 1024;
/// Signals waiting for one leg before the sender gets 429.
pub const MAX_PENDING_SIGNALS: usize = 64;
/// Rate-limit window for signals, per leg.
pub const SIGNAL_WINDOW_MS: i64 = 10_000;
/// Signals one leg may send per window.
pub const MAX_SIGNALS_PER_WINDOW: u32 = 100;
/// A leg that has not polled (or signaled) for this long is gone.
pub const LEG_GRACE_MS: i64 = 40_000;
/// Longest accepted signal long poll, in seconds.
pub const MAX_WAIT_SECS: u64 = 25;
/// How long an ended call stays in memory to answer its legs' polls.
pub const ENDED_KEEP_MS: i64 = 60_000;
/// Most calls held in memory, live or recently ended.
pub const MAX_CALLS: usize = 1000;
/// Longest signal `type`.
pub const MAX_TYPE_LEN: usize = 32;
/// How often the sweeper looks for timeouts.
pub const SWEEP_EVERY: Duration = Duration::from_secs(1);

/// End reasons.
pub mod reason {
    /// Answered, then one side hung up.
    pub const COMPLETED: &str = "completed";
    /// Rang `ring_secs` without an answer.
    pub const MISSED: &str = "missed";
    /// The callee declined.
    pub const DECLINED: &str = "declined";
    /// The caller hung up before an answer.
    pub const CANCELLED: &str = "cancelled";
    /// A leg stopped polling (network drop, closed tab).
    pub const LOST: &str = "lost";
    /// A client reported that the media connection could not be made.
    pub const FAILED: &str = "failed";
    /// The sidecar restarted while the call was open.
    pub const RESTART: &str = "restart";
}

// ---------------------------------------------------------------- TURN

/// TURN REST credentials for coturn's `use-auth-secret`. No `Debug`: holds
/// the secret.
pub struct Turn {
    urls: Vec<String>,
    key: ring::hmac::Key,
    ttl_secs: u64,
}

impl Turn {
    /// A key from the secret's bytes (at least
    /// [`crate::auth::MIN_SECRET_LEN`]).
    pub fn new(urls: Vec<String>, secret: &[u8], ttl_secs: u64) -> Result<Self> {
        if secret.len() < crate::auth::MIN_SECRET_LEN {
            bail!(
                "calls.turn_secret_file must hold at least {} characters",
                crate::auth::MIN_SECRET_LEN
            );
        }
        Ok(Self {
            urls,
            key: ring::hmac::Key::new(ring::hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, secret),
            ttl_secs,
        })
    }

    /// Read the secret file: a `0600` regular file, checked like
    /// `session_secret_file`. Surrounding whitespace (a trailing newline) is
    /// ignored, because coturn reads the same value from one config line;
    /// what is left must be printable ASCII without spaces. Errors never
    /// contain the secret.
    pub fn load(urls: Vec<String>, path: &Path, ttl_secs: u64) -> Result<Self> {
        crate::auth::check_private_file(path, "calls.turn_secret_file")?;
        let raw = std::fs::read(path)
            .with_context(|| format!("read calls.turn_secret_file {}", path.display()))?;
        let secret = raw.trim_ascii();
        if !secret.iter().all(u8::is_ascii_graphic) {
            bail!(
                "calls.turn_secret_file {} must hold printable ASCII without spaces",
                path.display()
            );
        }
        Self::new(urls, secret, ttl_secs)
    }

    /// `(username, password)` for `account`, valid until `now + ttl`:
    /// `<expiry_unix>:<account>` and base64 HMAC-SHA1 of it, as coturn
    /// checks with `use-auth-secret`.
    pub fn credential(&self, account: &str, now_secs: u64) -> (String, String) {
        let username = format!("{}:{account}", now_secs.saturating_add(self.ttl_secs));
        let tag = ring::hmac::sign(&self.key, username.as_bytes());
        (username, crate::push::b64std(tag.as_ref()))
    }

    /// One `RTCIceServer` holding every TURN URL and a fresh credential.
    fn ice_server(&self, account: &str, now_secs: u64) -> Value {
        let (username, credential) = self.credential(account, now_secs);
        json!({ "urls": self.urls, "username": username, "credential": credential })
    }
}

/// `[calls]` settings in force.
pub struct Settings {
    /// Ring time, in milliseconds.
    pub ring_ms: i64,
    /// `None`: no TURN relay configured.
    pub turn: Option<Turn>,
}

impl Settings {
    /// From a validated `[calls]` table; reads the TURN secret file.
    pub fn from_config(cfg: &CallsConfig) -> Result<Self> {
        let turn = match (&cfg.turn_secret_file, cfg.turn_urls.is_empty()) {
            (Some(path), false) => Some(Turn::load(
                cfg.turn_urls.clone(),
                path,
                cfg.turn_credential_ttl_secs,
            )?),
            _ => None,
        };
        Ok(Self {
            ring_ms: (cfg.ring_secs as i64).saturating_mul(1000),
            turn,
        })
    }

    pub fn has_turn(&self) -> bool {
        self.turn.is_some()
    }

    /// The ICE servers handed to `account`'s browser: TURN only. No public
    /// STUN server is ever added (coturn answers STUN too).
    pub fn ice_servers(&self, account: &str, now_secs: u64) -> Value {
        match &self.turn {
            Some(t) => json!([t.ice_server(account, now_secs)]),
            None => json!([]),
        }
    }
}

// ---------------------------------------------------------------- state

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallState {
    Ringing,
    Active,
    Ended,
}

impl CallState {
    pub fn as_str(self) -> &'static str {
        match self {
            CallState::Ringing => "ringing",
            CallState::Active => "active",
            CallState::Ended => "ended",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "ringing" => Some(CallState::Ringing),
            "active" => Some(CallState::Active),
            "ended" => Some(CallState::Ended),
            _ => None,
        }
    }
}

/// What is known about one call, in memory and in the `calls` table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Record {
    pub id: String,
    /// Always a DM in slice 1.
    pub conv: Conv,
    /// Account names as configured.
    pub caller: String,
    pub callee: String,
    pub state: CallState,
    pub reason: Option<String>,
    pub created_ms: i64,
    pub ring_deadline_ms: i64,
    pub answered_ms: Option<i64>,
    pub ended_ms: Option<i64>,
    /// Bumped on every state change; a signal poll with `v` set returns
    /// when it differs.
    pub version: i64,
}

impl Record {
    /// Whether `who` is one of the two accounts.
    pub fn is_party(&self, who: &str) -> bool {
        self.caller.eq_ignore_ascii_case(who) || self.callee.eq_ignore_ascii_case(who)
    }

    /// The API view for `me`. `mine`: the asking session holds `me`'s leg.
    pub fn to_json(&self, me: &str, mine: bool) -> Value {
        let outgoing = self.caller.eq_ignore_ascii_case(me);
        let duration = match (self.answered_ms, self.ended_ms) {
            (Some(a), Some(e)) => Some((e - a).max(0) / 1000),
            _ => None,
        };
        json!({
            "id": self.id,
            "conv": self.conv.label(me),
            "caller": self.caller,
            "callee": self.callee,
            "direction": if outgoing { "outgoing" } else { "incoming" },
            "state": self.state.as_str(),
            "reason": self.reason,
            "created": clock::format_ts(self.created_ms),
            "answered": self.answered_ms.map(clock::format_ts),
            "ended": self.ended_ms.map(clock::format_ts),
            "duration_secs": duration,
            "version": self.version,
            "mine": mine,
        })
    }
}

/// The session bound to one side of a call.
#[derive(Debug, Clone)]
struct Leg {
    /// `auth::token_hash` of the bearer token.
    session: String,
    last_seen_ms: i64,
    window_start_ms: i64,
    window_count: u32,
}

impl Leg {
    fn new(session: &str, now: i64) -> Self {
        Self {
            session: session.to_string(),
            last_seen_ms: now,
            window_start_ms: now,
            window_count: 0,
        }
    }

    fn stale(&self, now: i64) -> bool {
        now - self.last_seen_ms > LEG_GRACE_MS
    }
}

/// One signal waiting for a leg. Opaque: never parsed, stored, or logged.
#[derive(Clone)]
struct Pending {
    seq: u64,
    kind: String,
    data: Value,
}

struct Live {
    rec: Record,
    caller_leg: Option<Leg>,
    callee_leg: Option<Leg>,
    to_caller: VecDeque<Pending>,
    to_callee: VecDeque<Pending>,
    next_seq: u64,
}

impl Live {
    fn is_caller(&self, who: &str) -> bool {
        self.rec.caller.eq_ignore_ascii_case(who)
    }

    fn is_callee(&self, who: &str) -> bool {
        self.rec.callee.eq_ignore_ascii_case(who)
    }

    fn leg(&self, who: &str) -> Option<&Leg> {
        if self.is_caller(who) {
            self.caller_leg.as_ref()
        } else if self.is_callee(who) {
            self.callee_leg.as_ref()
        } else {
            None
        }
    }

    fn leg_mut(&mut self, who: &str) -> Option<&mut Leg> {
        if self.is_caller(who) {
            self.caller_leg.as_mut()
        } else if self.is_callee(who) {
            self.callee_leg.as_mut()
        } else {
            None
        }
    }

    /// Whether `session` holds `who`'s leg.
    fn is_mine(&self, who: &str, session: &str) -> bool {
        self.leg(who).is_some_and(|l| l.session == session)
    }

    fn answer(&mut self, session: &str, now: i64) {
        self.callee_leg = Some(Leg::new(session, now));
        self.rec.state = CallState::Active;
        self.rec.answered_ms = Some(now);
        self.rec.version += 1;
    }

    fn end(&mut self, why: &str, now: i64) {
        self.rec.state = CallState::Ended;
        self.rec.reason = Some(why.to_string());
        self.rec.ended_ms = Some(now);
        self.rec.version += 1;
        self.to_caller.clear();
        self.to_callee.clear();
    }
}

/// Why a call operation was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Not in memory (ended long ago, unknown, or from before a restart):
    /// the route looks in the database.
    NotLive,
    /// The asker is not one of the two accounts.
    NotFound,
    PeerBusy,
    SelfBusy,
    NotRinging,
    AnsweredElsewhere,
    NotActive,
    WrongLeg,
    TooMany,
    Full,
    Internal,
}

impl Refusal {
    pub fn api(self) -> ApiError {
        match self {
            Refusal::NotLive | Refusal::NotFound => ApiError::not_found(),
            Refusal::PeerBusy => ApiError::new(StatusCode::CONFLICT, "peer is on another call"),
            Refusal::SelfBusy => ApiError::new(StatusCode::CONFLICT, "you are already in a call"),
            Refusal::NotRinging => ApiError::new(StatusCode::CONFLICT, "call is not ringing"),
            Refusal::AnsweredElsewhere => {
                ApiError::new(StatusCode::CONFLICT, "answered on another device")
            }
            Refusal::NotActive => ApiError::new(StatusCode::CONFLICT, "call is not active"),
            Refusal::WrongLeg => ApiError::new(StatusCode::FORBIDDEN, "not your call leg"),
            Refusal::TooMany => {
                ApiError::new(StatusCode::TOO_MANY_REQUESTS, "too many signals; slow down")
            }
            Refusal::Full => ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "too many calls"),
            Refusal::Internal => ApiError::internal(),
        }
    }
}

/// The result of [`Calls::start`].
#[derive(Debug, Clone)]
pub struct Started {
    pub rec: Record,
    /// The state changed (a new call, or an answer by pressing Call).
    pub changed: bool,
    /// A new call: it rings the callee.
    pub created: bool,
}

/// What a signal poll found.
pub struct Polled {
    pub rec: Record,
    signals: Vec<Pending>,
    /// The newest seq returned, or `after`.
    pub cursor: u64,
}

impl Polled {
    pub fn signal_count(&self) -> usize {
        self.signals.len()
    }

    fn to_json(&self, me: &str) -> Value {
        let signals: Vec<Value> = self
            .signals
            .iter()
            .map(|p| json!({ "seq": p.seq, "type": p.kind, "data": p.data }))
            .collect();
        json!({
            "call": self.rec.to_json(me, true),
            "signals": signals,
            "cursor": self.cursor,
        })
    }
}

/// Live calls (in memory) and the wake-up for signal polls. Methods take
/// `now` (Unix milliseconds) so timeouts are testable.
pub struct Calls {
    pub settings: Settings,
    inner: Mutex<HashMap<String, Live>>,
    tx: watch::Sender<u64>,
    closed: AtomicBool,
}

fn busy(map: &HashMap<String, Live>, who: &str) -> bool {
    map.values()
        .any(|l| l.rec.state != CallState::Ended && l.rec.is_party(who))
}

impl Calls {
    pub fn new(settings: Settings) -> Self {
        let (tx, _rx) = watch::channel(0u64);
        Self {
            settings,
            inner: Mutex::new(HashMap::new()),
            tx,
            closed: AtomicBool::new(false),
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Live>> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Wake every waiting signal poll.
    fn bump(&self) {
        self.tx.send_modify(|v| *v = v.wrapping_add(1));
    }

    fn subscribe(&self) -> watch::Receiver<u64> {
        self.tx.subscribe()
    }

    /// End every wait now and answer later ones at once (shutdown).
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.bump();
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// `me` (from `session`) calls `peer`. Both are account names as
    /// configured; the caller checked that `peer` exists and is not `me`.
    pub fn start(&self, me: &str, session: &str, peer: &str, now: i64) -> Result<Started, Refusal> {
        let conv = Conv::dm(me, peer);
        let out = {
            let mut map = self.lock();
            let existing: Option<String> = map
                .iter()
                .find(|(_, l)| l.rec.state != CallState::Ended && l.rec.conv == conv)
                .map(|(id, _)| id.clone());
            if let Some(id) = existing {
                let live = map.get_mut(&id).ok_or(Refusal::Internal)?;
                if live.rec.state == CallState::Ringing && live.is_callee(me) {
                    // Both pressed Call at once: this one answers.
                    live.answer(session, now);
                    Started {
                        rec: live.rec.clone(),
                        changed: true,
                        created: false,
                    }
                } else if live.is_mine(me, session) {
                    Started {
                        rec: live.rec.clone(),
                        changed: false,
                        created: false,
                    }
                } else {
                    // In this call already, on another device.
                    return Err(Refusal::SelfBusy);
                }
            } else {
                if busy(&map, me) {
                    return Err(Refusal::SelfBusy);
                }
                if busy(&map, peer) {
                    return Err(Refusal::PeerBusy);
                }
                if map.len() >= MAX_CALLS {
                    return Err(Refusal::Full);
                }
                let id = crate::files::new_id().map_err(|_| Refusal::Internal)?;
                let rec = Record {
                    id: id.clone(),
                    conv,
                    caller: me.to_string(),
                    callee: peer.to_string(),
                    state: CallState::Ringing,
                    reason: None,
                    created_ms: now,
                    ring_deadline_ms: now.saturating_add(self.settings.ring_ms),
                    answered_ms: None,
                    ended_ms: None,
                    version: 1,
                };
                map.insert(
                    id,
                    Live {
                        rec: rec.clone(),
                        caller_leg: Some(Leg::new(session, now)),
                        callee_leg: None,
                        to_caller: VecDeque::new(),
                        to_callee: VecDeque::new(),
                        next_seq: 0,
                    },
                );
                Started {
                    rec,
                    changed: true,
                    created: true,
                }
            }
        };
        if out.changed {
            self.bump();
        }
        Ok(out)
    }

    /// The callee answers from `session`. The first session to answer
    /// takes the call. Returns the record and whether it changed.
    pub fn answer(
        &self,
        id: &str,
        me: &str,
        session: &str,
        now: i64,
    ) -> Result<(Record, bool), Refusal> {
        let out = {
            let mut map = self.lock();
            let live = map
                .get_mut(id)
                .filter(|l| l.rec.is_party(me))
                .ok_or(Refusal::NotLive)?;
            if !live.is_callee(me) {
                return Err(Refusal::NotRinging);
            }
            match live.rec.state {
                CallState::Ringing => {
                    live.answer(session, now);
                    (live.rec.clone(), true)
                }
                CallState::Active if live.is_mine(me, session) => (live.rec.clone(), false),
                CallState::Active => return Err(Refusal::AnsweredElsewhere),
                CallState::Ended => return Err(Refusal::NotRinging),
            }
        };
        if out.1 {
            self.bump();
        }
        Ok(out)
    }

    /// Decline a ringing call (the caller declining cancels it).
    pub fn decline(&self, id: &str, me: &str, now: i64) -> Result<(Record, bool), Refusal> {
        self.finish(id, me, now, |live, me| match live.rec.state {
            CallState::Ringing => Ok(Some(ringing_end(live, me))),
            CallState::Active => Err(Refusal::NotRinging),
            CallState::Ended => Ok(None),
        })
    }

    /// Hang up from any session of either account. A 1:1 call ends for
    /// both. `failed`: the client could not connect the media.
    pub fn leave(
        &self,
        id: &str,
        me: &str,
        failed: bool,
        now: i64,
    ) -> Result<(Record, bool), Refusal> {
        self.finish(id, me, now, |live, me| match live.rec.state {
            CallState::Ringing => Ok(Some(ringing_end(live, me))),
            CallState::Active if failed => Ok(Some(reason::FAILED)),
            CallState::Active => Ok(Some(reason::COMPLETED)),
            CallState::Ended => Ok(None),
        })
    }

    fn finish(
        &self,
        id: &str,
        me: &str,
        now: i64,
        pick: impl FnOnce(&Live, &str) -> Result<Option<&'static str>, Refusal>,
    ) -> Result<(Record, bool), Refusal> {
        let out = {
            let mut map = self.lock();
            let live = map
                .get_mut(id)
                .filter(|l| l.rec.is_party(me))
                .ok_or(Refusal::NotLive)?;
            match pick(&*live, me)? {
                Some(why) => {
                    live.end(why, now);
                    (live.rec.clone(), true)
                }
                None => (live.rec.clone(), false),
            }
        };
        if out.1 {
            self.bump();
        }
        Ok(out)
    }

    /// Queue one signal from `me`'s leg for the other leg. Returns its seq.
    pub fn signal(
        &self,
        id: &str,
        me: &str,
        session: &str,
        kind: String,
        data: Value,
        now: i64,
    ) -> Result<u64, Refusal> {
        let seq = {
            let mut map = self.lock();
            let live = map
                .get_mut(id)
                .filter(|l| l.rec.is_party(me))
                .ok_or(Refusal::NotLive)?;
            if !live.is_mine(me, session) {
                return Err(Refusal::WrongLeg);
            }
            if live.rec.state != CallState::Active {
                return Err(Refusal::NotActive);
            }
            let outgoing = live.is_caller(me);
            {
                let leg = live.leg_mut(me).ok_or(Refusal::WrongLeg)?;
                leg.last_seen_ms = now;
                if now - leg.window_start_ms >= SIGNAL_WINDOW_MS {
                    leg.window_start_ms = now;
                    leg.window_count = 0;
                }
                if leg.window_count >= MAX_SIGNALS_PER_WINDOW {
                    return Err(Refusal::TooMany);
                }
                leg.window_count += 1;
            }
            let seq = live.next_seq + 1;
            let queue = if outgoing {
                &mut live.to_callee
            } else {
                &mut live.to_caller
            };
            if queue.len() >= MAX_PENDING_SIGNALS {
                return Err(Refusal::TooMany);
            }
            queue.push_back(Pending { seq, kind, data });
            live.next_seq = seq;
            seq
        };
        self.bump();
        Ok(seq)
    }

    /// Signals for `me`'s leg after `after` (those up to `after` were
    /// received and are dropped). Also marks the leg alive.
    pub fn poll(
        &self,
        id: &str,
        me: &str,
        session: &str,
        after: u64,
        now: i64,
    ) -> Result<Polled, Refusal> {
        let mut map = self.lock();
        let Some(live) = map.get_mut(id) else {
            return Err(Refusal::NotLive);
        };
        if !live.rec.is_party(me) {
            return Err(Refusal::NotFound);
        }
        if !live.is_mine(me, session) {
            return Err(Refusal::WrongLeg);
        }
        let outgoing = live.is_caller(me);
        if let Some(leg) = live.leg_mut(me) {
            leg.last_seen_ms = now;
        }
        let queue = if outgoing {
            &mut live.to_caller
        } else {
            &mut live.to_callee
        };
        while queue.front().is_some_and(|p| p.seq <= after) {
            queue.pop_front();
        }
        let signals: Vec<Pending> = queue.iter().cloned().collect();
        let cursor = signals.last().map_or(after, |p| p.seq);
        Ok(Polled {
            rec: live.rec.clone(),
            signals,
            cursor,
        })
    }

    /// Ring timeouts and lost legs at `now`; forget calls that ended more
    /// than [`ENDED_KEEP_MS`] ago. Returns the calls that changed.
    pub fn sweep(&self, now: i64) -> Vec<Record> {
        let mut changed = Vec::new();
        {
            let mut map = self.lock();
            for live in map.values_mut() {
                let why = match live.rec.state {
                    CallState::Ringing if now >= live.rec.ring_deadline_ms => Some(reason::MISSED),
                    CallState::Ringing => live
                        .caller_leg
                        .as_ref()
                        .filter(|l| l.stale(now))
                        .map(|_| reason::LOST),
                    CallState::Active => {
                        let gone = |l: &Option<Leg>| l.as_ref().map_or(true, |l| l.stale(now));
                        (gone(&live.caller_leg) || gone(&live.callee_leg)).then_some(reason::LOST)
                    }
                    CallState::Ended => None,
                };
                if let Some(why) = why {
                    live.end(why, now);
                    changed.push(live.rec.clone());
                }
            }
            map.retain(|_, l| {
                l.rec.state != CallState::Ended
                    || l.rec.ended_ms.map_or(true, |e| now - e <= ENDED_KEEP_MS)
            });
        }
        if !changed.is_empty() {
            self.bump();
        }
        changed
    }

    /// `me`'s live (ringing or active) calls, oldest first.
    pub fn live_for(&self, me: &str, session: &str) -> Vec<Value> {
        let map = self.lock();
        let mut calls: Vec<&Live> = map
            .values()
            .filter(|l| l.rec.state != CallState::Ended && l.rec.is_party(me))
            .collect();
        calls.sort_by_key(|l| l.rec.created_ms);
        calls
            .into_iter()
            .map(|l| l.rec.to_json(me, l.is_mine(me, session)))
            .collect()
    }

    /// One call held in memory, for one of its two accounts.
    pub fn get(&self, id: &str, me: &str, session: &str) -> Option<Value> {
        let map = self.lock();
        map.get(id)
            .filter(|l| l.rec.is_party(me))
            .map(|l| l.rec.to_json(me, l.is_mine(me, session)))
    }

    /// Forget every live call, as a restart does (tests).
    #[cfg(test)]
    pub(crate) fn forget_all(&self) {
        self.lock().clear();
    }
}

/// The end reason when `me` ends a ringing call.
fn ringing_end(live: &Live, me: &str) -> &'static str {
    if live.is_callee(me) {
        reason::DECLINED
    } else {
        reason::CANCELLED
    }
}

// ---------------------------------------------------------------- storage

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS calls (
    id TEXT PRIMARY KEY,
    conv TEXT NOT NULL,
    caller TEXT NOT NULL,
    caller_key TEXT NOT NULL,
    callee TEXT NOT NULL,
    callee_key TEXT NOT NULL,
    state TEXT NOT NULL,
    reason TEXT,
    created_ms INTEGER NOT NULL,
    ring_deadline_ms INTEGER NOT NULL,
    answered_ms INTEGER,
    ended_ms INTEGER,
    version INTEGER NOT NULL DEFAULT 0,
    msgid TEXT
);
CREATE INDEX IF NOT EXISTS calls_conv ON calls (conv, created_ms);
CREATE INDEX IF NOT EXISTS calls_msgid ON calls (msgid);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// Startup: end every call the last run left open (live state was in
/// memory), and drop their queued call pushes. Returns how many ended.
pub fn recover(conn: &Connection) -> Result<usize> {
    let n = conn.execute(
        "UPDATE calls SET state = 'ended', reason = ?1, ended_ms = ?2, version = version + 1
          WHERE state != 'ended'",
        params![reason::RESTART, now_ms()],
    )?;
    conn.execute(
        "DELETE FROM push_outbox WHERE kind = ?1",
        params![crate::push::KIND_CALL],
    )?;
    Ok(n)
}

/// Write a call's current state. A write never moves a row back to an
/// older version (two requests may commit out of order).
fn save(conn: &Connection, r: &Record) -> Result<()> {
    conn.execute(
        "INSERT INTO calls (id, conv, caller, caller_key, callee, callee_key, state, reason,
                            created_ms, ring_deadline_ms, answered_ms, ended_ms, version)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT (id) DO UPDATE SET
             state = excluded.state, reason = excluded.reason,
             answered_ms = excluded.answered_ms, ended_ms = excluded.ended_ms,
             version = excluded.version
          WHERE excluded.version > calls.version",
        params![
            r.id,
            r.conv.key(),
            r.caller,
            r.caller.to_ascii_lowercase(),
            r.callee,
            r.callee.to_ascii_lowercase(),
            r.state.as_str(),
            r.reason,
            r.created_ms,
            r.ring_deadline_ms,
            r.answered_ms,
            r.ended_ms,
            r.version
        ],
    )?;
    Ok(())
}

/// A stored call by id.
pub fn load(conn: &Connection, id: &str) -> Result<Option<Record>> {
    let row = conn
        .query_row(
            "SELECT id, conv, caller, callee, state, reason, created_ms, ring_deadline_ms,
                    answered_ms, ended_ms, version
               FROM calls WHERE id = ?1",
            params![id],
            |r| {
                let conv: String = r.get(1)?;
                let state: String = r.get(4)?;
                let (Some(conv), Some(state)) = (Conv::from_key(&conv), CallState::parse(&state))
                else {
                    return Ok(None);
                };
                Ok(Some(Record {
                    id: r.get(0)?,
                    conv,
                    caller: r.get(2)?,
                    callee: r.get(3)?,
                    state,
                    reason: r.get(5)?,
                    created_ms: r.get(6)?,
                    ring_deadline_ms: r.get(7)?,
                    answered_ms: r.get(8)?,
                    ended_ms: r.get(9)?,
                    version: r.get(10)?,
                }))
            },
        )
        .optional()?;
    Ok(row.flatten())
}

/// Ingest: link the DM line `msgid` (tagged [`CALL_TAG`] = `call_id`) to
/// its call, when the call is in this DM and `sender` started it. Returns
/// whether it is such a line (then it is not pushed as a DM).
pub fn attach(
    conn: &Connection,
    msgid: &str,
    call_id: &str,
    conv_key: &str,
    sender: &str,
) -> Result<bool> {
    if !crate::files::valid_id(call_id) {
        return Ok(false);
    }
    let linked: Option<Option<String>> = conn
        .query_row(
            "SELECT msgid FROM calls WHERE id = ?1 AND conv = ?2 AND caller_key = ?3",
            params![call_id, conv_key, sender.to_ascii_lowercase()],
            |r| r.get(0),
        )
        .optional()?;
    let Some(linked) = linked else {
        return Ok(false);
    };
    if linked.is_none() {
        conn.execute(
            "UPDATE calls SET msgid = ?1 WHERE id = ?2 AND msgid IS NULL",
            params![msgid, call_id],
        )?;
        // The call may have ended (missed) before its line arrived.
        missed_item(conn, call_id)?;
    }
    Ok(true)
}

/// The callee's `missed_call` Activity item on the DM line, once the call
/// ended missed and its line is known. Idempotent.
fn missed_item(conn: &Connection, call_id: &str) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO activity (account, kind, actor, conv, msgid, reaction, ts, is_read)
         SELECT c.callee_key, ?2, c.caller, c.conv, c.msgid, m.ts, '', 0
           FROM calls c JOIN messages m ON m.msgid = c.msgid
          WHERE c.id = ?1 AND c.state = 'ended' AND c.reason = ?3",
        params![call_id, MISSED_CALL, reason::MISSED],
    )?;
    Ok(())
}

/// Queue a `call` push to each of the callee's subscriptions, unless
/// do-not-disturb, quiet hours, or `desktop_mode = "none"` hold it back.
/// Muting the DM does not silence a call.
fn queue_ring(conn: &Connection, rec: &Record, now: i64) -> Result<usize> {
    let callee = rec.callee.to_ascii_lowercase();
    let prefs = crate::prefs::get_prefs(conn, &callee)?;
    if crate::prefs::held_back(&prefs, None, false, now) {
        return Ok(0);
    }
    Ok(conn.execute(
        "INSERT OR IGNORE INTO push_outbox
                (sub_id, kind, conv, actor, msgid, ts, queued_ms, next_ms)
         SELECT id, ?2, ?3, ?4, ?5, ?6, ?7, ?7 FROM push_subscriptions
          WHERE account = ?1 ORDER BY rowid",
        params![
            callee,
            crate::push::KIND_CALL,
            rec.conv.key(),
            rec.caller,
            rec.id,
            clock::format_ts(rec.created_ms),
            now
        ],
    )?)
}

/// Push delivery: the payload and `TTL` for a queued `call` push to
/// `account`, or `None` once the call stopped ringing.
pub fn push_payload(
    conn: &Connection,
    account: &str,
    call_id: &str,
    now: i64,
) -> Result<Option<(Value, u64)>> {
    let Some(rec) = load(conn, call_id)? else {
        return Ok(None);
    };
    if rec.state != CallState::Ringing
        || now >= rec.ring_deadline_ms
        || !rec.callee.eq_ignore_ascii_case(account)
    {
        return Ok(None);
    }
    let ttl = ((rec.ring_deadline_ms - now) / 1000).max(1) as u64;
    Ok(Some((
        json!({
            "v": 1,
            "kind": crate::push::KIND_CALL,
            "conv": rec.conv.label(account),
            "from": rec.caller,
            "call": rec.id,
            "ts": clock::format_ts(rec.created_ms),
        }),
        ttl,
    )))
}

/// Persist changed calls, then tell both accounts. `ring`: the first record
/// is a new call; ring the callee's devices.
async fn commit(st: &Shared, changed: Vec<Record>, ring: bool, now: i64) -> ApiResult<()> {
    if changed.is_empty() {
        return Ok(());
    }
    let push_on = st.push.is_some();
    let recs = changed.clone();
    with_db(st, move |c| {
        for rec in &recs {
            save(c, rec)?;
            if rec.state != CallState::Ringing {
                c.execute(
                    "DELETE FROM push_outbox WHERE kind = ?1 AND msgid = ?2",
                    params![crate::push::KIND_CALL, rec.id],
                )?;
            }
            if rec.state == CallState::Ended {
                missed_item(c, &rec.id)?;
            }
        }
        if let (true, true, Some(rec)) = (ring, push_on, recs.first()) {
            if rec.state == CallState::Ringing {
                queue_ring(c, rec, now)?;
            }
        }
        Ok(())
    })
    .await?;
    for rec in &changed {
        st.changes
            .publish(topic::CALLS, Scope::account(&rec.caller));
        st.changes
            .publish(topic::CALLS, Scope::account(&rec.callee));
        if rec.state == CallState::Ended {
            tracing::info!(call = %rec.id, reason = rec.reason.as_deref().unwrap_or(""), "call ended");
        }
    }
    Ok(())
}

/// Apply timeouts at `now`: the sweeper's work, callable from tests.
pub async fn sweep_at(st: &Shared, now: i64) -> ApiResult<usize> {
    let Some(calls) = st.calls.as_ref() else {
        return Ok(0);
    };
    let changed = calls.sweep(now);
    let n = changed.len();
    commit(st, changed, false, now).await?;
    Ok(n)
}

/// The timeout sweeper. Stop it with [`Worker::stop`].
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

/// Check for ring timeouts and lost legs every [`SWEEP_EVERY`].
pub fn spawn_sweeper(st: Shared) -> Worker {
    let (tx, mut rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut rx => break,
                () = tokio::time::sleep(SWEEP_EVERY) => {}
            }
            if let Err(e) = sweep_at(&st, now_ms()).await {
                tracing::warn!(error = e.message, "call sweep failed");
            }
        }
    });
    Worker { stop: tx, task }
}

// ---------------------------------------------------------------- routes

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/calls/config", get(config_route))
        .route(
            "/v1/calls",
            get(list_route)
                .post(start_route)
                .layer(DefaultBodyLimit::max(4096)),
        )
        .route("/v1/calls/{id}", get(get_route))
        .route(
            "/v1/calls/{id}/answer",
            post(answer_route).layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/v1/calls/{id}/decline",
            post(decline_route).layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/v1/calls/{id}/leave",
            post(leave_route).layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/v1/calls/{id}/signal",
            get(poll_route)
                .post(signal_route)
                .layer(DefaultBodyLimit::max(MAX_SIGNAL_BYTES)),
        )
}

/// The call state, or 404 when `[calls]` is not configured (the client
/// hides its Call button).
fn enabled(st: &Shared) -> ApiResult<Arc<Calls>> {
    st.calls
        .as_ref()
        .map(Arc::clone)
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "calls are not configured"))
}

/// The bearer's account and its session (the token hash).
fn who(st: &Shared, headers: &HeaderMap) -> ApiResult<(String, String)> {
    let me = caller(st, headers)?;
    let token = api::bearer(headers).ok_or_else(ApiError::unauthorized)?;
    Ok((me, crate::auth::token_hash(token)))
}

/// A call id has the shape of a file id; anything else is unknown.
fn check_id(id: &str) -> ApiResult<()> {
    if crate::files::valid_id(id) {
        Ok(())
    } else {
        Err(ApiError::not_found())
    }
}

fn now_secs(now: i64) -> u64 {
    (now / 1000).max(0) as u64
}

/// A stored call `me` is one of the two accounts of, or 404.
async fn stored(st: &Shared, id: &str, me: &str) -> ApiResult<Record> {
    let id = id.to_string();
    let rec = with_db(st, move |c| load(c, &id)).await?;
    rec.filter(|r| r.is_party(me))
        .ok_or_else(ApiError::not_found)
}

/// `GET /v1/calls/config`.
async fn config_route(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let calls = enabled(&st)?;
    caller(&st, &headers)?;
    Ok(Json(json!({
        "enabled": true,
        "ring_secs": calls.settings.ring_ms / 1000,
        "turn": calls.settings.has_turn(),
    })))
}

#[derive(Deserialize)]
struct StartBody {
    #[serde(default)]
    conv: Option<String>,
}

/// `POST /v1/calls {conv: "@peer"}`.
async fn start_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let calls = enabled(&st)?;
    let (me, session) = who(&st, &headers)?;
    let req: StartBody = json_body(&body)?;
    let raw = req.conv.unwrap_or_default();
    api::parse_conv(Some(raw.as_str()), &me)?;
    let Some(peer_raw) = raw.strip_prefix('@') else {
        return Err(ApiError::bad_request("calls are in DMs only (use @peer)"));
    };
    if peer_raw.eq_ignore_ascii_case(&me) {
        return Err(ApiError::bad_request("you cannot call yourself"));
    }
    let peer = st
        .accounts
        .names()
        .into_iter()
        .find(|n| n.eq_ignore_ascii_case(peer_raw))
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "no such account"))?;
    let now = now_ms();
    let started = calls
        .start(&me, &session, &peer, now)
        .map_err(Refusal::api)?;
    if started.changed {
        commit(&st, vec![started.rec.clone()], started.created, now).await?;
    }
    if started.created {
        tracing::info!(call = %started.rec.id, "call started");
    } else if started.changed {
        tracing::info!(call = %started.rec.id, "call answered");
    }
    Ok(Json(json!({
        "call": started.rec.to_json(&me, true),
        "ice_servers": calls.settings.ice_servers(&me, now_secs(now)),
    })))
}

/// `GET /v1/calls[?active=1]`: the caller's live calls (the query is
/// accepted and ignored: only live calls are listed).
async fn list_route(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let calls = enabled(&st)?;
    let (me, session) = who(&st, &headers)?;
    Ok(Json(json!({ "calls": calls.live_for(&me, &session) })))
}

/// `GET /v1/calls/{id}`: one call, live or stored, for its two accounts.
async fn get_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let calls = enabled(&st)?;
    let (me, session) = who(&st, &headers)?;
    check_id(&id)?;
    if let Some(v) = calls.get(&id, &me, &session) {
        return Ok(Json(v));
    }
    let rec = stored(&st, &id, &me).await?;
    Ok(Json(rec.to_json(&me, false)))
}

/// `POST /v1/calls/{id}/answer`.
async fn answer_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let calls = enabled(&st)?;
    let (me, session) = who(&st, &headers)?;
    check_id(&id)?;
    let now = now_ms();
    let (rec, changed) = match calls.answer(&id, &me, &session, now) {
        Ok(v) => v,
        Err(Refusal::NotLive) => {
            stored(&st, &id, &me).await?;
            return Err(Refusal::NotRinging.api());
        }
        Err(e) => return Err(e.api()),
    };
    if changed {
        commit(&st, vec![rec.clone()], false, now).await?;
        tracing::info!(call = %rec.id, "call answered");
    }
    Ok(Json(json!({
        "call": rec.to_json(&me, true),
        "ice_servers": calls.settings.ice_servers(&me, now_secs(now)),
    })))
}

/// Shared tail of decline and leave.
async fn ended_reply(
    st: &Shared,
    id: &str,
    me: &str,
    session: &str,
    result: Result<(Record, bool), Refusal>,
    now: i64,
) -> ApiResult<Json<Value>> {
    let calls = enabled(st)?;
    match result {
        Ok((rec, changed)) => {
            if changed {
                commit(st, vec![rec.clone()], false, now).await?;
            }
            let mine = calls
                .get(id, me, session)
                .is_some_and(|v| v["mine"] == true);
            Ok(Json(json!({ "call": rec.to_json(me, mine) })))
        }
        // Ended and forgotten: answer with how it ended.
        Err(Refusal::NotLive) => {
            let rec = stored(st, id, me).await?;
            Ok(Json(json!({ "call": rec.to_json(me, false) })))
        }
        Err(e) => Err(e.api()),
    }
}

/// `POST /v1/calls/{id}/decline`.
async fn decline_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let calls = enabled(&st)?;
    let (me, session) = who(&st, &headers)?;
    check_id(&id)?;
    let now = now_ms();
    let result = calls.decline(&id, &me, now);
    ended_reply(&st, &id, &me, &session, result, now).await
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct LeaveBody {
    #[serde(default)]
    reason: Option<String>,
}

/// `POST /v1/calls/{id}/leave [{reason: "failed"}]`.
async fn leave_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let calls = enabled(&st)?;
    let (me, session) = who(&st, &headers)?;
    check_id(&id)?;
    let req: LeaveBody = json_body(&body)?;
    let failed = match req.reason.as_deref() {
        None => false,
        Some(r) if r == reason::FAILED => true,
        Some(_) => return Err(ApiError::bad_request("reason must be \"failed\" or absent")),
    };
    let now = now_ms();
    let result = calls.leave(&id, &me, failed, now);
    ended_reply(&st, &id, &me, &session, result, now).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SignalBody {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    data: Value,
}

fn valid_type(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_TYPE_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `POST /v1/calls/{id}/signal {type, data}`: pass one signal to the other
/// leg. The body is never parsed beyond this, stored, or logged.
async fn signal_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let calls = enabled(&st)?;
    let (me, session) = who(&st, &headers)?;
    check_id(&id)?;
    let req: SignalBody = json_body(&body)?;
    if !valid_type(&req.kind) {
        return Err(ApiError::bad_request("bad signal type"));
    }
    match calls.signal(&id, &me, &session, req.kind, req.data, now_ms()) {
        Ok(seq) => Ok((StatusCode::ACCEPTED, Json(json!({ "seq": seq })))),
        Err(Refusal::NotLive) => {
            stored(&st, &id, &me).await?;
            Err(Refusal::NotActive.api())
        }
        Err(e) => Err(e.api()),
    }
}

#[derive(Deserialize)]
struct PollQuery {
    after: Option<String>,
    v: Option<String>,
    wait: Option<String>,
}

fn parse_num(raw: Option<&str>, what: &'static str) -> ApiResult<Option<u64>> {
    match raw.filter(|s| !s.is_empty()) {
        None => Ok(None),
        Some(s) => s
            .parse::<u64>()
            .map(Some)
            .map_err(|_| ApiError::bad_request(what)),
    }
}

/// `GET /v1/calls/{id}/signal?after=<seq>&v=<version>&wait=<secs>`: long
/// poll for the other leg's signals and for state changes. Answers at once
/// when there are signals after `after`, when the call's version is not
/// `v`, or when the call ended; otherwise after `wait` seconds (at most
/// [`MAX_WAIT_SECS`]). Polling keeps the leg alive.
async fn poll_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
    Query(q): Query<PollQuery>,
) -> ApiResult<Json<Value>> {
    let calls = enabled(&st)?;
    let (me, session) = who(&st, &headers)?;
    check_id(&id)?;
    let after = parse_num(q.after.as_deref(), "after must be a whole number")?.unwrap_or(0);
    let version = parse_num(q.v.as_deref(), "v must be a whole number")?;
    let wait = parse_num(q.wait.as_deref(), "wait must be a whole number of seconds")?
        .unwrap_or(0)
        .min(MAX_WAIT_SECS);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(wait);
    // Subscribed before the first look, so a change in between still wakes us.
    let mut rx = calls.subscribe();
    let mut last = false;
    loop {
        let polled = match calls.poll(&id, &me, &session, after, now_ms()) {
            Ok(p) => p,
            Err(Refusal::NotLive) => {
                let rec = stored(&st, &id, &me).await?;
                return Ok(Json(json!({
                    "call": rec.to_json(&me, false),
                    "signals": [],
                    "cursor": after,
                })));
            }
            Err(e) => return Err(e.api()),
        };
        let done = last
            || wait == 0
            || calls.is_closed()
            || polled.signal_count() > 0
            || polled.rec.state == CallState::Ended
            || version != Some(polled.rec.version as u64);
        if done {
            return Ok(Json(polled.to_json(&me)));
        }
        let got = tokio::time::timeout_at(deadline, rx.changed()).await;
        if !matches!(got, Ok(Ok(()))) {
            // Timed out: answer with what is there now.
            last = true;
        }
    }
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
pub(crate) fn test_settings(ring_secs: u64, turn: bool) -> Settings {
    Settings {
        ring_ms: (ring_secs as i64) * 1000,
        turn: turn.then(|| {
            Turn::new(
                vec![
                    "turn:turn.example.test:3478?transport=udp".into(),
                    "turns:turn.example.test:5349?transport=tcp".into(),
                ],
                TEST_TURN_SECRET,
                28_800,
            )
            .unwrap()
        }),
    }
}

/// A made-up secret for tests only (38 bytes). Not used anywhere else.
#[cfg(test)]
pub(crate) const TEST_TURN_SECRET: &[u8] = b"test-only-turn-secret-0123456789abcdef";

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};

    fn fx() -> Fx {
        Fx::with_calls(test_settings(45, true), None)
    }

    async fn start(fx: &Fx, token: &str, conv: &str) -> (StatusCode, Value) {
        fx.send(
            "POST",
            "/v1/calls",
            Some(token),
            Some(json!({ "conv": conv })),
        )
        .await
    }

    async fn post(fx: &Fx, token: &str, id: &str, what: &str) -> (StatusCode, Value) {
        fx.send("POST", &format!("/v1/calls/{id}/{what}"), Some(token), None)
            .await
    }

    async fn signal(
        fx: &Fx,
        token: &str,
        id: &str,
        kind: &str,
        data: Value,
    ) -> (StatusCode, Value) {
        fx.send(
            "POST",
            &format!("/v1/calls/{id}/signal"),
            Some(token),
            Some(json!({ "type": kind, "data": data })),
        )
        .await
    }

    async fn poll(fx: &Fx, token: &str, id: &str, after: u64) -> (StatusCode, Value) {
        fx.get(&format!("/v1/calls/{id}/signal?after={after}"), Some(token))
            .await
    }

    /// alice calls bob; returns (alice, bob, call id).
    async fn ringing(fx: &Fx) -> (String, String, String) {
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let (s, b) = start(fx, &alice, "@bob").await;
        assert_eq!(s, StatusCode::OK, "{b}");
        (alice, bob, b["call"]["id"].as_str().unwrap().to_string())
    }

    fn stored_row(fx: &Fx, id: &str) -> Record {
        load(&fx.state.db.lock().unwrap(), id).unwrap().unwrap()
    }

    #[test]
    fn turn_credentials_match_coturns_check() {
        // Reference from Python: base64(hmac.new(secret, b"1800028800:alice", sha1)).
        let t = Turn::new(vec!["turn:h".into()], TEST_TURN_SECRET, 28_800).unwrap();
        let (user, pass) = t.credential("alice", 1_800_000_000);
        assert_eq!(user, "1800028800:alice");
        assert_eq!(pass, "e02xmdmu/ys2WoufkD+JFzG3uhg=");
        let ice = t.ice_server("alice", 1_800_000_000);
        assert_eq!(
            ice,
            json!({"urls": ["turn:h"], "username": user, "credential": pass})
        );
        assert!(
            Turn::new(vec![], &TEST_TURN_SECRET[..31], 60).is_err(),
            "short secret"
        );
        let s = Settings {
            ring_ms: 1000,
            turn: None,
        };
        assert_eq!(
            s.ice_servers("alice", 1),
            json!([]),
            "no public STUN fallback"
        );
        assert!(!s.has_turn());
    }

    #[test]
    fn turn_secret_file_is_checked() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("turn.secret");
        let mode =
            |m: u32| std::fs::set_permissions(&path, std::fs::Permissions::from_mode(m)).unwrap();
        let urls = || vec!["turn:h".to_string()];
        assert!(Turn::load(urls(), &path, 60).is_err(), "missing");
        let mut text = TEST_TURN_SECRET.to_vec();
        text.extend_from_slice(b"\n");
        std::fs::write(&path, &text).unwrap();
        mode(0o644);
        let err = Turn::load(urls(), &path, 60).err().unwrap();
        assert!(
            format!("{err:#}").contains("calls.turn_secret_file"),
            "{err:#}"
        );
        assert!(!format!("{err:#}").contains("test-only"), "never the value");
        mode(0o600);
        let loaded = Turn::load(urls(), &path, 60).unwrap();
        let direct = Turn::new(urls(), TEST_TURN_SECRET, 60).unwrap();
        assert_eq!(
            loaded.credential("bob", 5),
            direct.credential("bob", 5),
            "newline trimmed"
        );
        std::fs::write(&path, b"short\n").unwrap();
        assert!(Turn::load(urls(), &path, 60).is_err(), "short");
        std::fs::write(&path, b"test-only turn secret 0123456789abcdef").unwrap();
        assert!(Turn::load(urls(), &path, 60).is_err(), "inner spaces");
        assert!(Turn::load(urls(), dir.path(), 60).is_err(), "a directory");
    }

    #[tokio::test]
    async fn off_unless_configured() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let (s, b) = fx.get("/v1/calls/config", Some(&alice)).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        assert_eq!(b["error"], "calls are not configured");
        assert_eq!(start(&fx, &alice, "@bob").await.0, StatusCode::NOT_FOUND);
        assert_eq!(
            fx.get("/v1/calls", Some(&alice)).await.0,
            StatusCode::NOT_FOUND
        );

        let fx = Fx::with_calls(test_settings(30, false), None);
        let alice = fx.login("alice").await;
        assert_eq!(
            fx.get("/v1/calls/config", None).await.0,
            StatusCode::UNAUTHORIZED
        );
        let (s, b) = fx.get("/v1/calls/config", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b, json!({"enabled": true, "ring_secs": 30, "turn": false}));
        let (s, b) = start(&fx, &alice, "@bob").await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["ice_servers"], json!([]));
    }

    #[tokio::test]
    async fn start_checks_the_conversation() {
        let fx = fx();
        let alice = fx.login("alice").await;
        assert_eq!(
            start(&fx, "bogus", "@bob").await.0,
            StatusCode::UNAUTHORIZED
        );
        for (conv, status) in [
            ("#lab", StatusCode::BAD_REQUEST),
            ("bob", StatusCode::BAD_REQUEST),
            ("", StatusCode::BAD_REQUEST),
            ("@ALICE", StatusCode::BAD_REQUEST),
            ("@zed", StatusCode::NOT_FOUND),
        ] {
            assert_eq!(start(&fx, &alice, conv).await.0, status, "{conv}");
        }
        let (s, _) = fx.send("POST", "/v1/calls", Some(&alice), None).await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn a_whole_call() {
        let fx = fx();
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let (_, c0) = fx.get("/v1/changes", Some(&bob)).await;
        let cursor = c0["cursor"].as_str().unwrap().to_string();

        let (s, b) = start(&fx, &alice, "@BOB").await;
        assert_eq!(s, StatusCode::OK, "{b}");
        let call = &b["call"];
        let id = call["id"].as_str().unwrap().to_string();
        assert!(crate::files::valid_id(&id));
        assert_eq!(call["conv"], "@bob");
        assert_eq!(
            (call["caller"].as_str(), call["callee"].as_str()),
            (Some("alice"), Some("bob"))
        );
        assert_eq!(call["direction"], "outgoing");
        assert_eq!(call["state"], "ringing");
        assert_eq!(call["mine"], true);
        let ice = b["ice_servers"].as_array().unwrap();
        assert_eq!(ice.len(), 1);
        assert_eq!(ice[0]["urls"].as_array().unwrap().len(), 2);
        assert!(ice[0]["username"].as_str().unwrap().ends_with(":alice"));
        assert!(!ice[0]["credential"].as_str().unwrap().is_empty());
        assert_eq!(stored_row(&fx, &id).state, CallState::Ringing);

        // Bob's tab wakes on a `calls` hint and sees it ringing, without
        // any TURN credential.
        let (_, ch) = fx
            .get(&format!("/v1/changes?since={cursor}"), Some(&bob))
            .await;
        assert!(
            ch["changes"]
                .as_array()
                .unwrap()
                .contains(&json!({"topic": "calls"})),
            "{ch}"
        );
        let (s, list) = fx.get("/v1/calls?active=1", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK);
        let mine = &list["calls"][0];
        assert_eq!(mine["id"], id.as_str());
        assert_eq!(mine["conv"], "@alice");
        assert_eq!(mine["direction"], "incoming");
        assert_eq!(mine["mine"], false);
        assert!(!list.to_string().contains("credential"), "{list}");
        let (s, one) = fx.get(&format!("/v1/calls/{id}"), Some(&bob)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(one["state"], "ringing");

        // Before the answer there is nobody to signal, and bob has no leg.
        let (s, _) = signal(&fx, &alice, &id, "offer", json!({"sdp": "x"})).await;
        assert_eq!(s, StatusCode::CONFLICT);
        assert_eq!(poll(&fx, &bob, &id, 0).await.0, StatusCode::FORBIDDEN);
        let (s, p) = poll(&fx, &alice, &id, 0).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(p["call"]["state"], "ringing");
        let v0 = p["call"]["version"].as_u64().unwrap();

        // Bob answers: his own credential, and the call is his.
        let (s, a) = post(&fx, &bob, &id, "answer").await;
        assert_eq!(s, StatusCode::OK, "{a}");
        assert_eq!(a["call"]["state"], "active");
        assert_eq!(a["call"]["mine"], true);
        assert!(a["ice_servers"][0]["username"]
            .as_str()
            .unwrap()
            .ends_with(":bob"));
        // Answering again from the same session changes nothing.
        assert_eq!(post(&fx, &bob, &id, "answer").await.0, StatusCode::OK);
        // The caller cannot answer.
        assert_eq!(
            post(&fx, &alice, &id, "answer").await.0,
            StatusCode::CONFLICT
        );

        // Alice's poll with the old version returns at once with the change.
        let (s, p) = fx
            .get(
                &format!("/v1/calls/{id}/signal?after=0&v={v0}&wait=20"),
                Some(&alice),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(p["call"]["state"], "active");
        let v1 = p["call"]["version"].as_u64().unwrap();
        assert!(v1 > v0);

        // Offer, answer, candidates: passed through untouched, in order.
        let (s, o) = signal(
            &fx,
            &alice,
            &id,
            "offer",
            json!({"type": "offer", "sdp": "v=0..."}),
        )
        .await;
        assert_eq!(s, StatusCode::ACCEPTED, "{o}");
        let seq1 = o["seq"].as_u64().unwrap();
        signal(&fx, &alice, &id, "candidate", json!({"candidate": "c1"})).await;
        let (s, got) = poll(&fx, &bob, &id, 0).await;
        assert_eq!(s, StatusCode::OK);
        let sigs = got["signals"].as_array().unwrap();
        assert_eq!(sigs.len(), 2);
        assert_eq!(sigs[0]["seq"].as_u64(), Some(seq1));
        assert_eq!(sigs[0]["type"], "offer");
        assert_eq!(sigs[0]["data"], json!({"type": "offer", "sdp": "v=0..."}));
        assert_eq!(sigs[1]["data"], json!({"candidate": "c1"}));
        let cursor = got["cursor"].as_u64().unwrap();
        // Acknowledged by the next poll's `after`: not delivered again.
        let (_, again) = poll(&fx, &bob, &id, cursor).await;
        assert_eq!(again["signals"], json!([]));
        assert_eq!(again["cursor"].as_u64(), Some(cursor));
        // Not echoed to the sender.
        let (_, own) = poll(&fx, &alice, &id, 0).await;
        assert_eq!(own["signals"], json!([]));
        signal(&fx, &bob, &id, "answer", json!({"sdp": "answer"})).await;
        let (_, back) = poll(&fx, &alice, &id, 0).await;
        assert_eq!(back["signals"][0]["type"], "answer");

        // A waiting poll wakes when the other side signals.
        let uri = format!("/v1/calls/{id}/signal?after={cursor}&v={v1}&wait=20");
        let started = std::time::Instant::now();
        let (got, _) = tokio::join!(fx.get(&uri, Some(&bob)), async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            signal(&fx, &alice, &id, "candidate", json!({"candidate": "c2"})).await
        });
        assert_eq!(got.0, StatusCode::OK);
        assert_eq!(got.1["signals"][0]["data"]["candidate"], "c2");
        assert!(started.elapsed() < Duration::from_secs(10));

        // Hang up: completed for both, with a duration.
        let (s, l) = post(&fx, &bob, &id, "leave").await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(l["call"]["state"], "ended");
        assert_eq!(l["call"]["reason"], "completed");
        assert!(l["call"]["duration_secs"].is_number());
        let (_, p) = poll(&fx, &alice, &id, 0).await;
        assert_eq!(p["call"]["state"], "ended");
        let row = stored_row(&fx, &id);
        assert_eq!(
            (row.state, row.reason.as_deref()),
            (CallState::Ended, Some("completed"))
        );
        assert!(row.answered_ms.is_some() && row.ended_ms.is_some());
        assert_eq!(
            fx.get("/v1/calls", Some(&alice)).await.1["calls"],
            json!([])
        );
        // Leaving again is harmless; signaling an ended call is refused.
        assert_eq!(
            post(&fx, &alice, &id, "leave").await.1["call"]["reason"],
            "completed"
        );
        assert_eq!(
            signal(&fx, &alice, &id, "x", json!(1)).await.0,
            StatusCode::CONFLICT
        );
        // Once forgotten from memory it is still readable from the database.
        fx.state.calls.as_ref().unwrap().forget_all();
        let (s, one) = fx.get(&format!("/v1/calls/{id}"), Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(one["reason"], "completed");
        assert_eq!(one["conv"], "@bob");
        let (s, p) = poll(&fx, &bob, &id, 0).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(p["call"]["state"], "ended");
        assert_eq!(post(&fx, &bob, &id, "answer").await.0, StatusCode::CONFLICT);
        assert_eq!(
            signal(&fx, &bob, &id, "x", json!(1)).await.0,
            StatusCode::CONFLICT
        );
    }

    #[tokio::test]
    async fn a_third_account_gets_404_everywhere() {
        let fx = fx();
        let (alice, bob, id) = ringing(&fx).await;
        let carol = fx.login("carol").await;
        async fn check(fx: &Fx, carol: &str, id: &str, when: &str) {
            let (s, _) = fx.get(&format!("/v1/calls/{id}"), Some(carol)).await;
            assert_eq!(s, StatusCode::NOT_FOUND, "{when}");
            for what in ["answer", "decline", "leave"] {
                assert_eq!(
                    post(fx, carol, id, what).await.0,
                    StatusCode::NOT_FOUND,
                    "{when} {what}"
                );
            }
            let (s, _) = signal(fx, carol, id, "offer", json!({})).await;
            assert_eq!(s, StatusCode::NOT_FOUND, "{when}");
            assert_eq!(
                poll(fx, carol, id, 0).await.0,
                StatusCode::NOT_FOUND,
                "{when}"
            );
            let (_, list) = fx.get("/v1/calls", Some(carol)).await;
            assert_eq!(list["calls"], json!([]), "{when}");
        }
        check(&fx, &carol, &id, "ringing").await;
        assert_eq!(post(&fx, &bob, &id, "answer").await.0, StatusCode::OK);
        check(&fx, &carol, &id, "active").await;
        assert_eq!(post(&fx, &alice, &id, "leave").await.0, StatusCode::OK);
        check(&fx, &carol, &id, "ended").await;
        fx.state.calls.as_ref().unwrap().forget_all();
        check(&fx, &carol, &id, "stored").await;
        // An id that was never a call, and one that is not an id.
        for bad in ["00000000000000000000000000000000", "nope"] {
            assert_eq!(
                fx.get(&format!("/v1/calls/{bad}"), Some(&alice)).await.0,
                StatusCode::NOT_FOUND
            );
            assert_eq!(
                post(&fx, &alice, bad, "leave").await.0,
                StatusCode::NOT_FOUND
            );
        }
    }

    #[tokio::test]
    async fn signals_from_the_wrong_session_are_refused() {
        let fx = fx();
        let (alice, bob, id) = ringing(&fx).await;
        let bob_phone = fx.login("bob").await;
        let alice_phone = fx.login("alice").await;
        // Every device of bob's sees it ringing.
        let (_, list) = fx.get("/v1/calls", Some(&bob_phone)).await;
        assert_eq!(list["calls"][0]["state"], "ringing");

        assert_eq!(post(&fx, &bob, &id, "answer").await.0, StatusCode::OK);
        let (s, b) = post(&fx, &bob_phone, &id, "answer").await;
        assert_eq!(s, StatusCode::CONFLICT);
        assert_eq!(b["error"], "answered on another device");
        let (_, list) = fx.get("/v1/calls", Some(&bob_phone)).await;
        assert_eq!(list["calls"][0]["state"], "active");
        assert_eq!(list["calls"][0]["mine"], false, "answered elsewhere");
        let (_, list) = fx.get("/v1/calls", Some(&bob)).await;
        assert_eq!(list["calls"][0]["mine"], true);

        for token in [&bob_phone, &alice_phone] {
            let (s, b) = signal(&fx, token, &id, "offer", json!({"sdp": "x"})).await;
            assert_eq!(s, StatusCode::FORBIDDEN);
            assert_eq!(b["error"], "not your call leg");
            assert_eq!(poll(&fx, token, &id, 0).await.0, StatusCode::FORBIDDEN);
            // Nor can it take the call over by starting it again.
            let conv = if token == &bob_phone {
                "@alice"
            } else {
                "@bob"
            };
            assert_eq!(start(&fx, token, conv).await.0, StatusCode::CONFLICT);
        }
        assert_eq!(
            signal(&fx, &alice, &id, "offer", json!({})).await.0,
            StatusCode::ACCEPTED
        );
        // Nothing from the refused signals reached bob.
        let (_, got) = poll(&fx, &bob, &id, 0).await;
        assert_eq!(got["signals"].as_array().unwrap().len(), 1);
        // Another session may still hang up.
        let (s, l) = post(&fx, &bob_phone, &id, "leave").await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(l["call"]["reason"], "completed");
        // A signed-out session is not a leg.
        let (s, _) = fx.send("DELETE", "/v1/session", Some(&alice), None).await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        assert_eq!(poll(&fx, &alice, &id, 0).await.0, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn calling_each_other_at_once_makes_one_call() {
        let fx = fx();
        let (alice, bob, id) = ringing(&fx).await;
        let (s, b) = start(&fx, &bob, "@alice").await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["call"]["id"], id.as_str());
        assert_eq!(b["call"]["state"], "active", "bob's press answered");
        assert_eq!(b["call"]["direction"], "incoming");
        assert!(b["ice_servers"][0]["username"]
            .as_str()
            .unwrap()
            .ends_with(":bob"));
        // Pressing again from the same tab returns the same call.
        let (s, b) = start(&fx, &alice, "@bob").await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["call"]["id"], id.as_str());
        assert_eq!(stored_row(&fx, &id).state, CallState::Active);
    }

    #[tokio::test]
    async fn busy() {
        let fx = fx();
        let (alice, bob, id) = ringing(&fx).await;
        let carol = fx.login("carol").await;
        let (s, b) = start(&fx, &carol, "@bob").await;
        assert_eq!(s, StatusCode::CONFLICT);
        assert_eq!(b["error"], "peer is on another call");
        assert_eq!(
            start(&fx, &carol, "@alice").await.1["error"],
            "peer is on another call"
        );
        let (s, b) = start(&fx, &alice, "@carol").await;
        assert_eq!(s, StatusCode::CONFLICT);
        assert_eq!(b["error"], "you are already in a call");
        assert_eq!(
            start(&fx, &bob, "@carol").await.1["error"],
            "you are already in a call"
        );
        assert_eq!(
            fx.get("/v1/calls", Some(&carol)).await.1["calls"],
            json!([])
        );
        // Free again once it ends.
        assert_eq!(post(&fx, &bob, &id, "decline").await.0, StatusCode::OK);
        let (s, b) = start(&fx, &carol, "@bob").await;
        assert_eq!(s, StatusCode::OK, "{b}");
    }

    #[tokio::test]
    async fn decline_and_cancel() {
        let fx = fx();
        let (alice, bob, id) = ringing(&fx).await;
        let (s, d) = post(&fx, &bob, &id, "decline").await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(d["call"]["reason"], "declined");
        assert!(d["call"]["duration_secs"].is_null());
        let (_, p) = poll(&fx, &alice, &id, 0).await;
        assert_eq!(
            (p["call"]["state"].as_str(), p["call"]["reason"].as_str()),
            (Some("ended"), Some("declined"))
        );
        assert_eq!(
            post(&fx, &bob, &id, "decline").await.1["call"]["reason"],
            "declined"
        );

        let (s, b) = start(&fx, &alice, "@bob").await;
        assert_eq!(s, StatusCode::OK);
        let id2 = b["call"]["id"].as_str().unwrap().to_string();
        assert_ne!(id2, id);
        let (_, c) = post(&fx, &alice, &id2, "leave").await;
        assert_eq!(c["call"]["reason"], "cancelled");

        let (_, b) = start(&fx, &alice, "@bob").await;
        let id3 = b["call"]["id"].as_str().unwrap().to_string();
        post(&fx, &bob, &id3, "answer").await;
        assert_eq!(
            post(&fx, &bob, &id3, "decline").await.0,
            StatusCode::CONFLICT,
            "not ringing"
        );
        let (s, _) = fx
            .send(
                "POST",
                &format!("/v1/calls/{id3}/leave"),
                Some(&alice),
                Some(json!({"reason": "bored"})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let (_, f) = fx
            .send(
                "POST",
                &format!("/v1/calls/{id3}/leave"),
                Some(&alice),
                Some(json!({"reason": "failed"})),
            )
            .await;
        assert_eq!(f["call"]["reason"], "failed");
    }

    #[tokio::test]
    async fn ring_timeout_is_a_missed_call() {
        let fx = fx();
        let (alice, bob, id) = ringing(&fx).await;
        let now = now_ms();
        assert_eq!(
            sweep_at(&fx.state, now + 10_000).await.unwrap(),
            0,
            "still ringing"
        );
        assert_eq!(sweep_at(&fx.state, now + 46_000).await.unwrap(), 1);
        let (_, p) = poll(&fx, &alice, &id, 0).await;
        assert_eq!(p["call"]["reason"], "missed");
        assert_eq!(stored_row(&fx, &id).reason.as_deref(), Some("missed"));
        assert_eq!(post(&fx, &bob, &id, "answer").await.0, StatusCode::CONFLICT);
        // Forgotten a minute later; still readable from the database.
        sweep_at(&fx.state, now + 46_000 + ENDED_KEEP_MS + 1)
            .await
            .unwrap();
        assert!(fx
            .state
            .calls
            .as_ref()
            .unwrap()
            .get(&id, "alice", "")
            .is_none());
        assert_eq!(
            fx.get(&format!("/v1/calls/{id}"), Some(&bob)).await.1["reason"],
            "missed"
        );

        // The DM line arrives: linked, and a missed-call Activity item for bob.
        let line = rec(
            "dl1",
            "PRIVMSG",
            "alice",
            "bob",
            "started a call in Toight",
            json!({ CALL_TAG: id.clone() }),
        );
        fx.feed(line);
        let msgid: Option<String> = fx
            .state
            .db
            .lock()
            .unwrap()
            .query_row("SELECT msgid FROM calls WHERE id = ?1", params![id], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(msgid.as_deref(), Some("dl1"));
        let (_, feed) = fx.get("/v1/activity", Some(&bob)).await;
        let item = &feed["items"][0];
        assert_eq!(item["kind"], MISSED_CALL, "{feed}");
        assert_eq!(item["actor"], "alice");
        assert_eq!(item["msgid"], "dl1");
        assert_eq!(item["conv"], "@alice");
        let (_, feed) = fx.get("/v1/activity", Some(&alice)).await;
        assert_eq!(feed["items"], json!([]), "not for the caller");
    }

    #[tokio::test]
    async fn the_dm_line_links_only_to_its_own_call() {
        let fx = fx();
        let (alice, bob, id) = ringing(&fx).await;
        // Bob cannot claim alice's call, nor can a line in another DM.
        fx.feed(rec(
            "x1",
            "PRIVMSG",
            "bob",
            "alice",
            "fake",
            json!({ CALL_TAG: id.clone() }),
        ));
        fx.feed(rec(
            "x2",
            "PRIVMSG",
            "alice",
            "carol",
            "fake",
            json!({ CALL_TAG: id.clone() }),
        ));
        fx.feed(rec(
            "x3",
            "PRIVMSG",
            "alice",
            "#lab",
            "fake",
            json!({ CALL_TAG: id.clone() }),
        ));
        fx.feed(rec(
            "x4",
            "PRIVMSG",
            "alice",
            "bob",
            "fake",
            json!({ CALL_TAG: "nope" }),
        ));
        let linked: Option<String> = fx
            .state
            .db
            .lock()
            .unwrap()
            .query_row("SELECT msgid FROM calls WHERE id = ?1", params![id], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(linked, None);
        fx.feed(rec(
            "ok",
            "PRIVMSG",
            "alice",
            "bob",
            "started a call in Toight",
            json!({ CALL_TAG: id.clone() }),
        ));
        fx.feed(rec(
            "ok2",
            "PRIVMSG",
            "alice",
            "bob",
            "again",
            json!({ CALL_TAG: id.clone() }),
        ));
        let linked: Option<String> = fx
            .state
            .db
            .lock()
            .unwrap()
            .query_row("SELECT msgid FROM calls WHERE id = ?1", params![id], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(linked.as_deref(), Some("ok"), "the first line wins");
        // Answered and hung up: no missed-call item.
        post(&fx, &bob, &id, "answer").await;
        post(&fx, &alice, &id, "leave").await;
        let (_, feed) = fx.get("/v1/activity", Some(&bob)).await;
        assert!(!feed.to_string().contains(MISSED_CALL), "{feed}");
    }

    #[tokio::test]
    async fn a_leg_that_stops_polling_ends_the_call() {
        let fx = fx();
        let (alice, bob, id) = ringing(&fx).await;
        post(&fx, &bob, &id, "answer").await;
        let now = now_ms();
        assert_eq!(
            sweep_at(&fx.state, now + LEG_GRACE_MS - 5_000)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            sweep_at(&fx.state, now + LEG_GRACE_MS + 5_000)
                .await
                .unwrap(),
            1
        );
        let (_, p) = poll(&fx, &alice, &id, 0).await;
        assert_eq!(p["call"]["reason"], "lost");
        assert_eq!(fx.get("/v1/calls", Some(&bob)).await.1["calls"], json!([]));

        // A ringing call whose caller went away stops ringing too.
        let (_, b) = start(&fx, &alice, "@bob").await;
        let id2 = b["call"]["id"].as_str().unwrap().to_string();
        let now = now_ms();
        // Within the ring time, but past the caller's grace.
        assert_eq!(
            sweep_at(&fx.state, now + LEG_GRACE_MS + 1_000)
                .await
                .unwrap(),
            1
        );
        assert_eq!(stored_row(&fx, &id2).reason.as_deref(), Some("lost"));
    }

    #[tokio::test]
    async fn a_restart_ends_open_calls() {
        let fx = fx();
        let (alice, bob, id) = ringing(&fx).await;
        post(&fx, &bob, &id, "answer").await;
        // The process dies: memory is gone, the row still says active.
        fx.state.calls.as_ref().unwrap().forget_all();
        assert_eq!(stored_row(&fx, &id).state, CallState::Active);
        let n = recover(&fx.state.db.lock().unwrap()).unwrap();
        assert_eq!(n, 1);
        let row = stored_row(&fx, &id);
        assert_eq!(
            (row.state, row.reason.as_deref()),
            (CallState::Ended, Some("restart"))
        );
        assert_eq!(recover(&fx.state.db.lock().unwrap()).unwrap(), 0, "once");
        let (_, one) = fx.get(&format!("/v1/calls/{id}"), Some(&alice)).await;
        assert_eq!(one["reason"], "restart");
        let (_, p) = poll(&fx, &bob, &id, 0).await;
        assert_eq!(p["call"]["state"], "ended");
        assert_eq!(
            fx.get("/v1/calls", Some(&alice)).await.1["calls"],
            json!([])
        );
        assert_eq!(
            start(&fx, &bob, "@alice").await.0,
            StatusCode::OK,
            "not busy any more"
        );
    }

    #[tokio::test]
    async fn signal_limits() {
        let fx = fx();
        let (alice, bob, id) = ringing(&fx).await;
        post(&fx, &bob, &id, "answer").await;
        for bad in [
            json!({"type": ""}),
            json!({"type": "a b"}),
            json!({"type": "x".repeat(33)}),
            json!({"data": 1}),
            json!({"type": "offer", "extra": 1}),
        ] {
            let (s, _) = fx
                .send(
                    "POST",
                    &format!("/v1/calls/{id}/signal"),
                    Some(&alice),
                    Some(bad.clone()),
                )
                .await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{bad}");
        }
        let big = json!({"type": "offer", "data": "x".repeat(MAX_SIGNAL_BYTES)});
        let (s, _) = fx
            .send(
                "POST",
                &format!("/v1/calls/{id}/signal"),
                Some(&alice),
                Some(big),
            )
            .await;
        assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);
        // Bob does not poll: his queue fills up.
        for i in 0..MAX_PENDING_SIGNALS {
            let (s, _) = signal(&fx, &alice, &id, "candidate", json!(i)).await;
            assert_eq!(s, StatusCode::ACCEPTED, "{i}");
        }
        let (s, b) = signal(&fx, &alice, &id, "candidate", json!("more")).await;
        assert_eq!(s, StatusCode::TOO_MANY_REQUESTS);
        assert!(b["error"].is_string());
        // Rate limit per leg.
        let calls = fx.state.calls.as_ref().unwrap();
        let session = crate::auth::token_hash(&bob);
        let now = now_ms();
        for i in 0..MAX_SIGNALS_PER_WINDOW {
            calls
                .signal(&id, "bob", &session, "c".into(), json!(i), now)
                .unwrap();
            // Alice drains as she goes.
            calls
                .poll(
                    &id,
                    "alice",
                    &crate::auth::token_hash(&alice),
                    u64::MAX,
                    now,
                )
                .unwrap();
        }
        assert_eq!(
            calls.signal(&id, "bob", &session, "c".into(), json!(0), now),
            Err(Refusal::TooMany)
        );
        assert!(calls
            .signal(
                &id,
                "bob",
                &session,
                "c".into(),
                json!(0),
                now + SIGNAL_WINDOW_MS
            )
            .is_ok());
        // Bad query values.
        for q in ["after=x", "v=-1", "wait=soon"] {
            let (s, _) = fx
                .get(&format!("/v1/calls/{id}/signal?{q}"), Some(&alice))
                .await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{q}");
        }
    }

    #[tokio::test]
    async fn a_waiting_poll_ends_on_close() {
        let fx = fx();
        let (alice, _bob, id) = ringing(&fx).await;
        let (_, p) = poll(&fx, &alice, &id, 0).await;
        let v = p["call"]["version"].as_u64().unwrap();
        let uri = format!("/v1/calls/{id}/signal?after=0&v={v}&wait=20");
        let started = std::time::Instant::now();
        let (got, _) = tokio::join!(fx.get(&uri, Some(&alice)), async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            fx.state.calls.as_ref().unwrap().close();
        });
        assert_eq!(got.0, StatusCode::OK);
        assert_eq!(got.1["call"]["state"], "ringing");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "shutdown is not held up"
        );
    }

    // ------------------------------------------------------------ push

    fn subscribe(fx: &Fx, account: &str, n: u8) -> String {
        let id = format!("{n:032x}");
        fx.state
            .db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO push_subscriptions (id, account, endpoint, p256dh, auth, label, created)
                 VALUES (?1, ?2, ?3, 'k', 'a', '', '2026-12-30T00:00:00.000Z')",
                params![id, account, format!("https://push.example.test/{n}")],
            )
            .unwrap();
        id
    }

    fn outbox(fx: &Fx) -> Vec<(String, String, String)> {
        let conn = fx.state.db.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT sub_id, kind, msgid FROM push_outbox ORDER BY id")
            .unwrap();
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        rows
    }

    fn fresh(mut v: Value) -> Value {
        v["ts"] = Value::from(clock::now_ts());
        v
    }

    #[tokio::test]
    async fn a_call_rings_by_push_while_it_rings() {
        let dir = tempfile::tempdir().unwrap();
        let push = crate::push::test_push(dir.path(), false, false);
        let fx = Fx::with_calls(test_settings(45, true), Some(push));
        let sub = subscribe(&fx, "bob", 1);
        subscribe(&fx, "alice", 2);
        let (alice, bob, id) = ringing(&fx).await;
        assert_eq!(
            outbox(&fx),
            vec![(sub.clone(), "call".to_string(), id.clone())],
            "bob only"
        );
        let now = now_ms();
        let jobs = crate::push::due_jobs(&fx.state.db.lock().unwrap(), now, 10, false).unwrap();
        assert_eq!(jobs.len(), 1);
        let p = jobs[0].payload.clone().unwrap();
        assert_eq!(p["kind"], "call");
        assert_eq!(p["conv"], "@alice");
        assert_eq!(p["from"], "alice");
        assert_eq!(p["call"], id.as_str());
        assert!(
            jobs[0].ttl >= 1 && jobs[0].ttl <= 45,
            "short TTL: {}",
            jobs[0].ttl
        );
        assert!(!p.to_string().contains("credential"));
        // Past the ring time the queued push is dropped unsent.
        let late =
            crate::push::due_jobs(&fx.state.db.lock().unwrap(), now + 50_000, 10, false).unwrap();
        assert!(late[0].payload.is_none());

        // The caller's DM line is not pushed as a DM; an ordinary DM is.
        fx.feed(fresh(rec(
            "dl",
            "PRIVMSG",
            "alice",
            "bob",
            "started a call in Toight",
            json!({ CALL_TAG: id.clone() }),
        )));
        assert_eq!(outbox(&fx).len(), 1, "{:?}", outbox(&fx));
        fx.feed(fresh(rec(
            "dm",
            "PRIVMSG",
            "alice",
            "bob",
            "hello",
            json!({}),
        )));
        assert_eq!(outbox(&fx).len(), 2);

        // Answered: the queued call push is gone.
        post(&fx, &bob, &id, "answer").await;
        assert!(
            outbox(&fx).iter().all(|(_, k, _)| k != "call"),
            "{:?}",
            outbox(&fx)
        );
        post(&fx, &alice, &id, "leave").await;

        // Do-not-disturb holds the ring back; the call still rings in an open tab.
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/preferences/notifications",
                Some(&bob),
                Some(json!({"dnd_until": clock::format_ts(now_ms() + 3_600_000)})),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        let (s, b) = start(&fx, &alice, "@bob").await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert!(outbox(&fx).iter().all(|(_, k, _)| k != "call"));
        assert_eq!(
            fx.get("/v1/calls", Some(&bob)).await.1["calls"][0]["state"],
            "ringing"
        );
    }

    // ------------------------------------------------------------ logs

    #[derive(Clone, Default)]
    struct Capture(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for Capture {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Capture {
        type Writer = Capture;
        fn make_writer(&'a self) -> Self::Writer {
            self.clone()
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn signals_and_credentials_never_reach_the_log() {
        let capture = Capture::default();
        let subscriber = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::TRACE)
            .with_writer(capture.clone())
            .with_ansi(false)
            .finish();
        // Other tests start calls on other threads with no subscriber, which
        // caches Interest::never for "call started". A thread-local default
        // cannot see that callsite afterwards. A process-wide default can.
        tracing::subscriber::set_global_default(subscriber)
            .expect("no other test installs a global tracing subscriber");
        tracing::callsite::rebuild_interest_cache();
        tracing::info!("capture-probe");
        let probe = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
        assert!(
            probe.contains("capture-probe"),
            "the subscriber captured nothing: {probe}"
        );

        let fx = fx();
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let (_, b) = start(&fx, &alice, "@bob").await;
        let id = b["call"]["id"].as_str().unwrap().to_string();
        let alice_cred = b["ice_servers"][0]["credential"]
            .as_str()
            .unwrap()
            .to_string();
        let (_, a) = post(&fx, &bob, &id, "answer").await;
        let bob_cred = a["ice_servers"][0]["credential"]
            .as_str()
            .unwrap()
            .to_string();
        let marker = "a=candidate:SECRET-MARKER 1 udp 2122260223 192.0.2.7 54400 typ host";
        signal(
            &fx,
            &alice,
            &id,
            "candidate",
            json!({ "candidate": marker }),
        )
        .await;
        poll(&fx, &bob, &id, 0).await;
        // A refused signal is not logged either.
        let other = fx.login("alice").await;
        signal(&fx, &other, &id, "offer", json!({ "sdp": marker })).await;
        post(&fx, &alice, &id, "leave").await;

        let log = String::from_utf8(capture.0.lock().unwrap().clone()).unwrap();
        assert!(log.contains("call started"), "the capture works: {log}");
        for secret in [
            marker,
            "SECRET-MARKER",
            "192.0.2.7",
            alice_cred.as_str(),
            bob_cred.as_str(),
            alice.as_str(),
            bob.as_str(),
        ] {
            assert!(!log.contains(secret), "{secret} in the log");
        }
        assert!(!log.contains("test-only-turn-secret"));
    }
}
