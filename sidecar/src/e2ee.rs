//! End-to-end encrypted 1:1 DMs, slice 1 (`docs/dev/e2ee-design.md`).
//!
//! The sidecar is only a **public directory** and a mailbox for device
//! linking. It never holds a private key and never decrypts anything:
//!
//! - `e2ee_accounts`: each account's public account key (ECDSA P-256), its
//!   generation (bumped by a reset), and the current signed device list
//!   (version and the account key's signature over it).
//! - `e2ee_devices`: each device's public ECDH and ECDSA keys, the account
//!   key's signature over them, a label, and created / revoked times.
//! - `e2ee_links`: pending link requests from a new device, and the opaque
//!   blob an existing device answers with (the account key encrypted to the
//!   new device). Expire after [`LINK_TTL_SECS`].
//! - `e2ee_dm_state`: the latest "turned encryption on / off" line of each
//!   1:1 DM (`+dsc/e2e-state`), so a new device knows the DM's state.
//!
//! Every write is scoped to the bearer's own Toight account. Anyone signed
//! in may read anyone's public keys. Signatures are checked here for
//! hygiene only (`ECDSA_P256_SHA256_FIXED`, the WebCrypto format); clients
//! check them again against the key they pinned and never rely on this.
//!
//! Ingest helpers: a message tagged [`E2E_TAG`] is stored as is, but kept
//! out of search, link previews, mention parsing, keyword alerts, push
//! text, and quote resolution ([`is_encrypted`], [`PLAIN_SQL`]).
//!
//! With `[e2ee] enabled = false` (the default) every route answers 404 and
//! nothing is written to the directory tables.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

use anyhow::Result;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::api::{caller, check_name, json_body, with_db, ApiError, ApiResult, AppState, Shared};
use crate::auth::unix_now;
use crate::push::{b64url, b64url_decode};
use crate::store::Conv;

/// Client tag on an encrypted PRIVMSG (`+dsc/e2e=1`). Any value counts.
pub const E2E_TAG: &str = "+dsc/e2e";
/// Client tag on the "turned encryption on / off" line of a DM: `on` | `off`.
pub const STATE_TAG: &str = "+dsc/e2e-state";
/// Readable text in front of every envelope, for clients that cannot read it.
pub const ENVELOPE_PREFIX: &str = "[encrypted message, open Toight to read] dsce1.";
/// SQL condition (messages aliased `m`): not an encrypted message.
pub const PLAIN_SQL: &str = "instr(m.tags, '\"+dsc/e2e\"') = 0";

/// Default and largest `[e2ee] max_devices`. Keeps one envelope (both
/// accounts' devices) well inside one IRC line.
pub const MAX_DEVICES: u32 = 10;
/// A link request waits this long for approval, then is gone.
pub const LINK_TTL_SECS: u64 = 600;
/// Link requests one account may have waiting at once.
pub const MAX_PENDING_LINKS: usize = 3;
/// Link requests one account may create per hour.
pub const LINKS_PER_HOUR: usize = 10;
/// Resets (a new account key replacing one) per account per day.
pub const RESETS_PER_DAY: usize = 3;
/// Longest device label, in characters.
pub const MAX_LABEL_CHARS: usize = 64;
/// Longest link response blob (base64url), in bytes.
pub const MAX_BLOB_LEN: usize = 4096;
/// Largest request body on the directory routes.
pub const MAX_BODY: usize = 16 * 1024;

/// Change topics (`changes` module).
pub const TOPIC_KEYS: &str = crate::changes::topic::E2EE_KEYS;
pub const TOPIC_LINKS: &str = crate::changes::topic::E2EE_LINKS;

// ---------------------------------------------------------------- settings

/// Directory settings and in-memory rate limits; `None` in [`AppState`]
/// means encryption is off and every route answers 404.
pub struct Directory {
    pub max_devices: u32,
    limits: Mutex<HashMap<(String, &'static str), VecDeque<u64>>>,
}

impl Directory {
    pub fn new(max_devices: u32) -> Self {
        Self {
            max_devices: max_devices.clamp(1, MAX_DEVICES),
            limits: Mutex::new(HashMap::new()),
        }
    }

    /// Record one `kind` event for `account` at `now` if fewer than `max`
    /// happened in the last `window` seconds. Returns whether it was allowed.
    fn allow(&self, account: &str, kind: &'static str, max: usize, window: u64, now: u64) -> bool {
        let mut map = self.limits.lock().unwrap_or_else(|e| e.into_inner());
        let q = map.entry((account.to_string(), kind)).or_default();
        while q.front().is_some_and(|t| t + window <= now) {
            q.pop_front();
        }
        if q.len() >= max {
            return false;
        }
        q.push_back(now);
        true
    }
}

// ---------------------------------------------------------------- schema

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS e2ee_accounts (
             account TEXT PRIMARY KEY,
             account_key TEXT NOT NULL,
             generation INTEGER NOT NULL,
             list_version INTEGER NOT NULL,
             list_sig TEXT NOT NULL,
             created_at INTEGER NOT NULL,
             updated_at INTEGER NOT NULL
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS e2ee_devices (
             account TEXT NOT NULL,
             device_id TEXT NOT NULL,
             generation INTEGER NOT NULL,
             ecdh_key TEXT NOT NULL,
             sign_key TEXT NOT NULL,
             signature TEXT NOT NULL,
             label TEXT NOT NULL,
             created_at INTEGER NOT NULL,
             revoked_at INTEGER,
             list_version INTEGER NOT NULL,
             PRIMARY KEY (account, device_id)
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS e2ee_links (
             id TEXT PRIMARY KEY,
             account TEXT NOT NULL,
             device_id TEXT NOT NULL,
             ecdh_key TEXT NOT NULL,
             sign_key TEXT NOT NULL,
             label TEXT NOT NULL,
             created_at INTEGER NOT NULL,
             expires_at INTEGER NOT NULL,
             blob TEXT,
             approved_at INTEGER
         ) WITHOUT ROWID;
         CREATE INDEX IF NOT EXISTS e2ee_links_account ON e2ee_links (account, expires_at);
         CREATE TABLE IF NOT EXISTS e2ee_dm_state (
             conv TEXT PRIMARY KEY,
             enabled INTEGER NOT NULL,
             by_account TEXT NOT NULL,
             msgid TEXT NOT NULL,
             ts TEXT NOT NULL
         ) WITHOUT ROWID;",
    )?;
    Ok(())
}

// ---------------------------------------------------------------- ingest helpers

/// Whether a record's (or stored message's) tags mark it encrypted.
pub fn is_encrypted(tags: &Map<String, Value>) -> bool {
    tags.contains_key(E2E_TAG)
}

/// Whether a stored tags JSON string marks the message encrypted.
pub fn tags_encrypted(tags_json: &str) -> bool {
    serde_json::from_str::<Map<String, Value>>(tags_json)
        .map(|t| is_encrypted(&t))
        .unwrap_or(false)
}

/// Whether the stored message `msgid` is encrypted (`false` when unknown).
pub fn message_encrypted(conn: &Connection, msgid: &str) -> Result<bool> {
    let tags: Option<String> = conn
        .query_row(
            "SELECT tags FROM messages WHERE msgid = ?1",
            params![msgid],
            |r| r.get(0),
        )
        .optional()?;
    Ok(tags.is_some_and(|t| tags_encrypted(&t)))
}

/// Text that is an encryption envelope (for places without the tags, such
/// as a reminder's linked message).
pub fn looks_encrypted(text: &str) -> bool {
    text.starts_with(ENVELOPE_PREFIX)
}

/// An edit may only keep a message's encryption state: an encrypted edit of
/// a plain message, or a plain edit of an encrypted one, is dropped.
pub fn edit_allowed(conn: &Connection, target: &str, edit_encrypted: bool) -> Result<bool> {
    Ok(message_encrypted(conn, target)? == edit_encrypted)
}

/// Ingest: remember a DM's latest "encryption on / off" line.
pub fn record_dm_state(
    conn: &Connection,
    conv: &Conv,
    sender: &str,
    value: &str,
    msgid: &str,
    ts: &str,
) -> Result<bool> {
    if !matches!(conv, Conv::Dm(..)) {
        return Ok(false);
    }
    let enabled = match value {
        "on" => true,
        "off" => false,
        _ => return Ok(false),
    };
    conn.execute(
        "INSERT INTO e2ee_dm_state (conv, enabled, by_account, msgid, ts)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (conv) DO UPDATE SET enabled = excluded.enabled,
             by_account = excluded.by_account, msgid = excluded.msgid, ts = excluded.ts
         WHERE excluded.ts >= e2ee_dm_state.ts",
        params![conv.key(), enabled, sender.to_ascii_lowercase(), msgid, ts],
    )?;
    Ok(true)
}

// ---------------------------------------------------------------- statements

/// The exact bytes the account key signs for one device. Must match
/// `deviceStatement` in `web/public/js/core/e2ee.js`.
pub fn device_statement(
    account: &str,
    generation: i64,
    device_id: &str,
    ecdh: &str,
    sign: &str,
) -> String {
    format!(
        "toight-e2ee-device-v1\n{}\n{generation}\n{device_id}\n{ecdh}\n{sign}",
        account.to_ascii_lowercase()
    )
}

/// The exact bytes the account key signs for a device list (active device
/// ids, sorted). Must match `listStatement` in `core/e2ee.js`.
pub fn list_statement(
    account: &str,
    generation: i64,
    version: i64,
    account_key: &str,
    ids: &[String],
) -> String {
    let mut ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    ids.sort_unstable();
    format!(
        "toight-e2ee-list-v1\n{}\n{generation}\n{version}\n{account_key}\n{}",
        account.to_ascii_lowercase(),
        ids.join(",")
    )
}

/// A P-256 public key: base64url of the 65-byte uncompressed point.
fn check_key(s: &str) -> Option<Vec<u8>> {
    let raw = b64url_decode(s)?;
    (raw.len() == 65 && raw[0] == 4 && b64url(&raw) == s).then_some(raw)
}

/// A device id: 16 base64url characters (12 random bytes).
pub fn valid_device_id(s: &str) -> bool {
    s.len() == 16
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// A link id: 32 lowercase hex characters.
fn valid_link_id(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Check an ECDSA P-256 / SHA-256 signature (64 bytes, r || s, base64url).
pub fn verify(public: &[u8], message: &[u8], sig_b64: &str) -> bool {
    let Some(sig) = b64url_decode(sig_b64) else {
        return false;
    };
    sig.len() == 64
        && UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, public)
            .verify(message, &sig)
            .is_ok()
}

fn clean_label(s: &str) -> ApiResult<String> {
    let t: String = s.trim().chars().filter(|c| !c.is_control()).collect();
    if t.chars().count() > MAX_LABEL_CHARS {
        return Err(ApiError::bad_request("device label is too long"));
    }
    Ok(t)
}

// ---------------------------------------------------------------- reads

/// One active device, as published.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Device {
    pub id: String,
    pub ecdh: String,
    pub sign: String,
    /// The account key's signature over [`device_statement`].
    pub sig: String,
    pub label: String,
    pub created_at: u64,
}

/// An account's published keys.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Keys {
    pub account: String,
    /// `null` when the account has not set up encryption.
    pub account_key: Option<String>,
    pub generation: i64,
    pub list_version: i64,
    /// The account key's signature over [`list_statement`] of `devices`.
    pub list_sig: Option<String>,
    pub devices: Vec<Device>,
}

struct AccountRow {
    account_key: String,
    generation: i64,
    list_version: i64,
}

fn account_row(conn: &Connection, account: &str) -> Result<Option<AccountRow>> {
    Ok(conn
        .query_row(
            "SELECT account_key, generation, list_version FROM e2ee_accounts WHERE account = ?1",
            params![account],
            |r| {
                Ok(AccountRow {
                    account_key: r.get(0)?,
                    generation: r.get(1)?,
                    list_version: r.get(2)?,
                })
            },
        )
        .optional()?)
}

fn active_devices(conn: &Connection, account: &str) -> Result<Vec<Device>> {
    let mut stmt = conn.prepare(
        "SELECT device_id, ecdh_key, sign_key, signature, label, created_at FROM e2ee_devices
          WHERE account = ?1 AND revoked_at IS NULL ORDER BY device_id",
    )?;
    let rows = stmt
        .query_map(params![account], |r| {
            Ok(Device {
                id: r.get(0)?,
                ecdh: r.get(1)?,
                sign: r.get(2)?,
                sig: r.get(3)?,
                label: r.get(4)?,
                created_at: r.get::<_, i64>(5)?.max(0) as u64,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// The published keys of `account` (lowercased).
pub fn keys(conn: &Connection, account: &str) -> Result<Keys> {
    let account = account.to_ascii_lowercase();
    let Some(row) = account_row(conn, &account)? else {
        return Ok(Keys {
            account,
            account_key: None,
            generation: 0,
            list_version: 0,
            list_sig: None,
            devices: Vec::new(),
        });
    };
    let list_sig: String = conn.query_row(
        "SELECT list_sig FROM e2ee_accounts WHERE account = ?1",
        params![account],
        |r| r.get(0),
    )?;
    Ok(Keys {
        devices: active_devices(conn, &account)?,
        account,
        account_key: Some(row.account_key),
        generation: row.generation,
        list_version: row.list_version,
        list_sig: Some(list_sig),
    })
}

// ---------------------------------------------------------------- writes

/// Why a directory write was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    /// Malformed key, id, or signature encoding.
    Bad(&'static str),
    /// A signature does not check against the account key.
    BadSignature,
    /// The account already has a key (a reset must say so).
    HasKey,
    /// The account has no key yet.
    NoKey,
    /// The generation or list version is not the next one.
    Stale,
    /// The device id is already used (or was revoked).
    DeviceExists,
    NoSuchDevice,
    TooManyDevices,
    NoSuchLink,
    LinkMismatch,
    RateLimited,
}

impl From<Refused> for ApiError {
    fn from(r: Refused) -> Self {
        match r {
            Refused::Bad(m) => ApiError::bad_request(m),
            Refused::BadSignature => {
                ApiError::bad_request("signature does not match the account key")
            }
            Refused::HasKey => ApiError::new(
                StatusCode::CONFLICT,
                "this account already has an encryption key; link this device or reset",
            ),
            Refused::NoKey => ApiError::new(
                StatusCode::CONFLICT,
                "this account has not set up encryption",
            ),
            Refused::Stale => ApiError::new(
                StatusCode::CONFLICT,
                "the device list changed; fetch the keys and try again",
            ),
            Refused::DeviceExists => {
                ApiError::new(StatusCode::CONFLICT, "that device id is already used")
            }
            Refused::NoSuchDevice => ApiError::not_found(),
            Refused::TooManyDevices => ApiError::new(
                StatusCode::CONFLICT,
                "this account has the most devices allowed; remove one first",
            ),
            Refused::NoSuchLink => ApiError::not_found(),
            Refused::LinkMismatch => {
                ApiError::bad_request("the device does not match the link request")
            }
            Refused::RateLimited => ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "too many requests; try later",
            ),
        }
    }
}

/// A device's public keys and the account key's signature over them.
#[derive(Debug, Clone, Deserialize)]
pub struct NewDevice {
    pub id: String,
    pub ecdh: String,
    pub sign: String,
    #[serde(default)]
    pub label: String,
    pub sig: String,
}

impl NewDevice {
    fn check(&self, account: &str, generation: i64, account_key: &[u8]) -> Result<(), Refused> {
        if !valid_device_id(&self.id) {
            return Err(Refused::Bad("bad device id"));
        }
        if check_key(&self.ecdh).is_none() || check_key(&self.sign).is_none() {
            return Err(Refused::Bad("bad device key"));
        }
        let stmt = device_statement(account, generation, &self.id, &self.ecdh, &self.sign);
        if !verify(account_key, stmt.as_bytes(), &self.sig) {
            return Err(Refused::BadSignature);
        }
        Ok(())
    }
}

fn insert_device(
    conn: &Connection,
    account: &str,
    generation: i64,
    d: &NewDevice,
    label: &str,
    version: i64,
    now: u64,
) -> Result<()> {
    conn.execute(
        "INSERT INTO e2ee_devices (account, device_id, generation, ecdh_key, sign_key, signature,
                                   label, created_at, revoked_at, list_version)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9)",
        params![account, d.id, generation, d.ecdh, d.sign, d.sig, label, now as i64, version],
    )?;
    Ok(())
}

fn ids_of(devices: &[Device]) -> Vec<String> {
    devices.iter().map(|d| d.id.clone()).collect()
}

/// `PUT /v1/e2ee/identity` body: the first account key, or (with `reset`)
/// a new one replacing every device.
#[derive(Debug, Clone, Deserialize)]
pub struct IdentityBody {
    pub account_key: String,
    pub generation: i64,
    pub device: NewDevice,
    pub list_sig: String,
    #[serde(default)]
    pub reset: bool,
}

/// Set the first key, or reset. The first device is the one list entry.
pub fn put_identity(
    conn: &Connection,
    dir: &Directory,
    account: &str,
    b: &IdentityBody,
    now: u64,
) -> Result<Result<bool, Refused>> {
    let account = account.to_ascii_lowercase();
    let Some(key) = check_key(&b.account_key) else {
        return Ok(Err(Refused::Bad("bad account key")));
    };
    let existing = account_row(conn, &account)?;
    let expected = match (&existing, b.reset) {
        (None, _) => 1,
        (Some(_), false) => return Ok(Err(Refused::HasKey)),
        (Some(r), true) => r.generation + 1,
    };
    if b.generation != expected {
        return Ok(Err(Refused::Stale));
    }
    if let Err(e) = b.device.check(&account, expected, &key) {
        return Ok(Err(e));
    }
    let list = list_statement(
        &account,
        expected,
        1,
        &b.account_key,
        &[b.device.id.clone()],
    );
    if !verify(&key, list.as_bytes(), &b.list_sig) {
        return Ok(Err(Refused::BadSignature));
    }
    let label = match clean_label(&b.device.label) {
        Ok(l) => l,
        Err(_) => return Ok(Err(Refused::Bad("device label is too long"))),
    };
    if existing.is_some() && !dir.allow(&account, "reset", RESETS_PER_DAY, 86_400, now) {
        return Ok(Err(Refused::RateLimited));
    }
    // A reset drops every old device and pending link of the account.
    conn.execute(
        "DELETE FROM e2ee_devices WHERE account = ?1",
        params![account],
    )?;
    conn.execute(
        "DELETE FROM e2ee_links WHERE account = ?1",
        params![account],
    )?;
    conn.execute(
        "INSERT INTO e2ee_accounts (account, account_key, generation, list_version, list_sig,
                                    created_at, updated_at)
         VALUES (?1, ?2, ?3, 1, ?4, ?5, ?5)
         ON CONFLICT (account) DO UPDATE SET account_key = excluded.account_key,
             generation = excluded.generation, list_version = 1,
             list_sig = excluded.list_sig, updated_at = excluded.updated_at",
        params![account, b.account_key, expected, b.list_sig, now as i64],
    )?;
    insert_device(conn, &account, expected, &b.device, &label, 1, now)?;
    Ok(Ok(existing.is_some()))
}

/// `POST /v1/e2ee/devices` body: a device signed into the account by a
/// device that holds the account key, and the new signed list.
#[derive(Debug, Clone, Deserialize)]
pub struct AddDeviceBody {
    pub device: NewDevice,
    pub list_version: i64,
    pub list_sig: String,
    /// The link request this device came from, if any: its keys must match.
    #[serde(default)]
    pub link: Option<String>,
}

pub fn add_device(
    conn: &Connection,
    dir: &Directory,
    account: &str,
    b: &AddDeviceBody,
    now: u64,
) -> Result<Result<(), Refused>> {
    let account = account.to_ascii_lowercase();
    let Some(row) = account_row(conn, &account)? else {
        return Ok(Err(Refused::NoKey));
    };
    let Some(key) = check_key(&row.account_key) else {
        return Ok(Err(Refused::NoKey));
    };
    if let Err(e) = b.device.check(&account, row.generation, &key) {
        return Ok(Err(e));
    }
    if let Some(link) = &b.link {
        prune_links(conn, now)?;
        let found: Option<(String, String, String)> = conn
            .query_row(
                "SELECT device_id, ecdh_key, sign_key FROM e2ee_links WHERE id = ?1 AND account = ?2",
                params![link, account],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        match found {
            None => return Ok(Err(Refused::NoSuchLink)),
            Some((id, ecdh, sign))
                if id != b.device.id || ecdh != b.device.ecdh || sign != b.device.sign =>
            {
                return Ok(Err(Refused::LinkMismatch))
            }
            Some(_) => {}
        }
    }
    let used: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM e2ee_devices WHERE account = ?1 AND device_id = ?2)",
        params![account, b.device.id],
        |r| r.get(0),
    )?;
    if used {
        return Ok(Err(Refused::DeviceExists));
    }
    let active = active_devices(conn, &account)?;
    if active.len() as u32 >= dir.max_devices {
        return Ok(Err(Refused::TooManyDevices));
    }
    if b.list_version != row.list_version + 1 {
        return Ok(Err(Refused::Stale));
    }
    let mut ids = ids_of(&active);
    ids.push(b.device.id.clone());
    let list = list_statement(
        &account,
        row.generation,
        b.list_version,
        &row.account_key,
        &ids,
    );
    if !verify(&key, list.as_bytes(), &b.list_sig) {
        return Ok(Err(Refused::BadSignature));
    }
    let label = match clean_label(&b.device.label) {
        Ok(l) => l,
        Err(_) => return Ok(Err(Refused::Bad("device label is too long"))),
    };
    insert_device(
        conn,
        &account,
        row.generation,
        &b.device,
        &label,
        b.list_version,
        now,
    )?;
    conn.execute(
        "UPDATE e2ee_accounts SET list_version = ?2, list_sig = ?3, updated_at = ?4 WHERE account = ?1",
        params![account, b.list_version, b.list_sig, now as i64],
    )?;
    Ok(Ok(()))
}

/// `POST /v1/e2ee/devices/{id}/revoke` body: the new signed list without it.
#[derive(Debug, Clone, Deserialize)]
pub struct RevokeBody {
    pub list_version: i64,
    pub list_sig: String,
}

pub fn revoke_device(
    conn: &Connection,
    account: &str,
    device_id: &str,
    b: &RevokeBody,
    now: u64,
) -> Result<Result<(), Refused>> {
    let account = account.to_ascii_lowercase();
    let Some(row) = account_row(conn, &account)? else {
        return Ok(Err(Refused::NoKey));
    };
    let Some(key) = check_key(&row.account_key) else {
        return Ok(Err(Refused::NoKey));
    };
    let active = active_devices(conn, &account)?;
    if !active.iter().any(|d| d.id == device_id) {
        return Ok(Err(Refused::NoSuchDevice));
    }
    if b.list_version != row.list_version + 1 {
        return Ok(Err(Refused::Stale));
    }
    let ids: Vec<String> = ids_of(&active)
        .into_iter()
        .filter(|i| i != device_id)
        .collect();
    let list = list_statement(
        &account,
        row.generation,
        b.list_version,
        &row.account_key,
        &ids,
    );
    if !verify(&key, list.as_bytes(), &b.list_sig) {
        return Ok(Err(Refused::BadSignature));
    }
    conn.execute(
        "UPDATE e2ee_devices SET revoked_at = ?3, list_version = ?4
          WHERE account = ?1 AND device_id = ?2",
        params![account, device_id, now as i64, b.list_version],
    )?;
    conn.execute(
        "UPDATE e2ee_accounts SET list_version = ?2, list_sig = ?3, updated_at = ?4 WHERE account = ?1",
        params![account, b.list_version, b.list_sig, now as i64],
    )?;
    Ok(Ok(()))
}

// ---------------------------------------------------------------- links

/// `POST /v1/e2ee/links` body: the new device's public keys.
#[derive(Debug, Clone, Deserialize)]
pub struct LinkBody {
    pub device_id: String,
    pub ecdh: String,
    pub sign: String,
    #[serde(default)]
    pub label: String,
}

/// A pending link request, as the account's other devices see it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Link {
    pub id: String,
    pub device_id: String,
    pub ecdh: String,
    pub sign: String,
    pub label: String,
    pub created_at: u64,
    pub expires_at: u64,
}

pub fn prune_links(conn: &Connection, now: u64) -> Result<()> {
    conn.execute(
        "DELETE FROM e2ee_links WHERE expires_at <= ?1",
        params![now as i64],
    )?;
    Ok(())
}

fn random_id() -> Result<String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|e| anyhow::anyhow!("random: {e}"))?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

pub fn create_link(
    conn: &Connection,
    dir: &Directory,
    account: &str,
    b: &LinkBody,
    now: u64,
) -> Result<Result<(String, u64), Refused>> {
    let account = account.to_ascii_lowercase();
    if !valid_device_id(&b.device_id) {
        return Ok(Err(Refused::Bad("bad device id")));
    }
    if check_key(&b.ecdh).is_none() || check_key(&b.sign).is_none() {
        return Ok(Err(Refused::Bad("bad device key")));
    }
    let label = match clean_label(&b.label) {
        Ok(l) => l,
        Err(_) => return Ok(Err(Refused::Bad("device label is too long"))),
    };
    if account_row(conn, &account)?.is_none() {
        return Ok(Err(Refused::NoKey));
    }
    prune_links(conn, now)?;
    let pending: i64 = conn.query_row(
        "SELECT COUNT(*) FROM e2ee_links WHERE account = ?1 AND approved_at IS NULL",
        params![account],
        |r| r.get(0),
    )?;
    if pending as usize >= MAX_PENDING_LINKS
        || !dir.allow(&account, "link", LINKS_PER_HOUR, 3600, now)
    {
        return Ok(Err(Refused::RateLimited));
    }
    let id = random_id()?;
    let expires = now + LINK_TTL_SECS;
    conn.execute(
        "INSERT INTO e2ee_links (id, account, device_id, ecdh_key, sign_key, label, created_at,
                                 expires_at, blob, approved_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL)",
        params![
            id,
            account,
            b.device_id,
            b.ecdh,
            b.sign,
            label,
            now as i64,
            expires as i64
        ],
    )?;
    Ok(Ok((id, expires)))
}

/// Pending (unapproved, unexpired) link requests of `account`.
pub fn pending_links(conn: &Connection, account: &str, now: u64) -> Result<Vec<Link>> {
    prune_links(conn, now)?;
    let mut stmt = conn.prepare(
        "SELECT id, device_id, ecdh_key, sign_key, label, created_at, expires_at FROM e2ee_links
          WHERE account = ?1 AND approved_at IS NULL ORDER BY created_at, id",
    )?;
    let rows = stmt
        .query_map(params![account.to_ascii_lowercase()], |r| {
            Ok(Link {
                id: r.get(0)?,
                device_id: r.get(1)?,
                ecdh: r.get(2)?,
                sign: r.get(3)?,
                label: r.get(4)?,
                created_at: r.get::<_, i64>(5)?.max(0) as u64,
                expires_at: r.get::<_, i64>(6)?.max(0) as u64,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Store the answer to a link request: an opaque blob for the new device.
pub fn approve_link(
    conn: &Connection,
    account: &str,
    id: &str,
    blob: &str,
    now: u64,
) -> Result<Result<(), Refused>> {
    if blob.is_empty()
        || blob.len() > MAX_BLOB_LEN
        || !blob
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Ok(Err(Refused::Bad("bad link response")));
    }
    prune_links(conn, now)?;
    let n = conn.execute(
        "UPDATE e2ee_links SET blob = ?3, approved_at = ?4
          WHERE id = ?1 AND account = ?2 AND approved_at IS NULL",
        params![id, account.to_ascii_lowercase(), blob, now as i64],
    )?;
    Ok(if n == 1 {
        Ok(())
    } else {
        Err(Refused::NoSuchLink)
    })
}

/// One link request's state, for its own account only.
pub fn link_state(conn: &Connection, account: &str, id: &str, now: u64) -> Result<Option<Value>> {
    prune_links(conn, now)?;
    let row: Option<(String, Option<String>, i64)> = conn
        .query_row(
            "SELECT device_id, blob, expires_at FROM e2ee_links WHERE id = ?1 AND account = ?2",
            params![id, account.to_ascii_lowercase()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    Ok(row.map(|(device_id, blob, expires)| {
        let mut v = json!({
            "id": id,
            "device_id": device_id,
            "state": if blob.is_some() { "approved" } else { "pending" },
            "expires_in": (expires.max(0) as u64).saturating_sub(now),
        });
        if let Some(b) = blob {
            v["blob"] = Value::from(b);
        }
        v
    }))
}

/// A DM's latest encryption state line, if any.
pub fn dm_state(conn: &Connection, me: &str, peer: &str) -> Result<Value> {
    let conv = Conv::dm(me, peer);
    let row: Option<(bool, String, String, String)> = conn
        .query_row(
            "SELECT enabled, by_account, msgid, ts FROM e2ee_dm_state WHERE conv = ?1",
            params![conv.key()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    Ok(match row {
        Some((enabled, by, msgid, ts)) => json!({
            "peer": peer.to_ascii_lowercase(), "enabled": enabled, "by": by, "msgid": msgid, "ts": ts,
        }),
        None => {
            json!({ "peer": peer.to_ascii_lowercase(), "enabled": false, "by": null, "msgid": null, "ts": null })
        }
    })
}

// ---------------------------------------------------------------- routes

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/e2ee/keys/{account}", get(get_keys))
        .route("/v1/e2ee/identity", put(put_identity_route))
        .route("/v1/e2ee/devices", post(add_device_route))
        .route("/v1/e2ee/devices/{id}/revoke", post(revoke_route))
        .route(
            "/v1/e2ee/links",
            post(create_link_route).get(list_links_route),
        )
        .route("/v1/e2ee/links/{id}/approve", post(approve_route))
        .route("/v1/e2ee/links/{id}", get(link_route))
        .route("/v1/e2ee/dms/{peer}", get(dm_state_route))
        .layer(DefaultBodyLimit::max(MAX_BODY))
}

/// The directory, or 404 when `[e2ee]` is off; and the caller, or 401.
fn enabled(st: &AppState, headers: &HeaderMap) -> ApiResult<String> {
    let me = caller(st, headers)?;
    if st.e2ee.is_none() {
        return Err(ApiError::not_found());
    }
    Ok(me)
}

fn dir(st: &Shared) -> std::sync::Arc<Directory> {
    // Only called after `enabled` succeeded.
    st.e2ee.clone().expect("e2ee enabled")
}

async fn get_keys(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(account): Path<String>,
) -> ApiResult<Json<Value>> {
    enabled(&st, &headers)?;
    check_name(&account, "bad account")?;
    let max = dir(&st).max_devices;
    let k = with_db(&st, move |c| keys(c, &account)).await?;
    let mut v = json!(k);
    v["max_devices"] = Value::from(max);
    Ok(Json(v))
}

async fn put_identity_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = enabled(&st, &headers)?;
    let b: IdentityBody = json_body(&body)?;
    let d = dir(&st);
    let who = me.clone();
    let (reset, k) = with_db(&st, move |c| {
        let tx = c.unchecked_transaction()?;
        let r = put_identity(&tx, &d, &who, &b, unix_now())?;
        tx.commit()?;
        Ok(match r {
            Ok(reset) => Ok((reset, keys(c, &who)?)),
            Err(e) => Err(e),
        })
    })
    .await??;
    if reset {
        tracing::info!(account = %me, "encryption keys reset");
    }
    Ok(Json(json!(k)))
}

async fn add_device_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = enabled(&st, &headers)?;
    let b: AddDeviceBody = json_body(&body)?;
    if let Some(l) = &b.link {
        if !valid_link_id(l) {
            return Err(ApiError::bad_request("bad link id"));
        }
    }
    let d = dir(&st);
    let k = with_db(&st, move |c| {
        let tx = c.unchecked_transaction()?;
        let r = add_device(&tx, &d, &me, &b, unix_now())?;
        tx.commit()?;
        Ok(match r {
            Ok(()) => Ok(keys(c, &me)?),
            Err(e) => Err(e),
        })
    })
    .await??;
    Ok(Json(json!(k)))
}

async fn revoke_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let me = enabled(&st, &headers)?;
    if !valid_device_id(&id) {
        return Err(ApiError::bad_request("bad device id"));
    }
    let b: RevokeBody = json_body(&body)?;
    let k = with_db(&st, move |c| {
        let tx = c.unchecked_transaction()?;
        let r = revoke_device(&tx, &me, &id, &b, unix_now())?;
        tx.commit()?;
        Ok(match r {
            Ok(()) => Ok(keys(c, &me)?),
            Err(e) => Err(e),
        })
    })
    .await??;
    Ok(Json(json!(k)))
}

async fn create_link_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let me = enabled(&st, &headers)?;
    let b: LinkBody = json_body(&body)?;
    let d = dir(&st);
    let now = unix_now();
    let (id, expires) = with_db(&st, move |c| create_link(c, &d, &me, &b, now)).await??;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "id": id, "expires_in": expires.saturating_sub(now) })),
    ))
}

async fn list_links_route(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = enabled(&st, &headers)?;
    let links = with_db(&st, move |c| pending_links(c, &me, unix_now())).await?;
    Ok(Json(json!({ "links": links })))
}

#[derive(Deserialize)]
struct ApproveBody {
    blob: String,
}

async fn approve_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Bytes,
) -> ApiResult<axum::response::Response> {
    use axum::response::IntoResponse;
    let me = enabled(&st, &headers)?;
    if !valid_link_id(&id) {
        return Err(ApiError::bad_request("bad link id"));
    }
    let b: ApproveBody = json_body(&body)?;
    with_db(&st, move |c| approve_link(c, &me, &id, &b.blob, unix_now())).await??;
    Ok(StatusCode::NO_CONTENT.into_response())
}

async fn link_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    let me = enabled(&st, &headers)?;
    if !valid_link_id(&id) {
        return Err(ApiError::bad_request("bad link id"));
    }
    with_db(&st, move |c| link_state(c, &me, &id, unix_now()))
        .await?
        .map(Json)
        .ok_or_else(ApiError::not_found)
}

async fn dm_state_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(peer): Path<String>,
) -> ApiResult<Json<Value>> {
    let me = enabled(&st, &headers)?;
    check_name(&peer, "bad peer account")?;
    if peer.starts_with('#') {
        return Err(ApiError::bad_request("encryption is for 1:1 DMs only"));
    }
    Ok(Json(with_db(&st, move |c| dm_state(c, &me, &peer)).await?))
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
pub(crate) mod testkeys {
    //! Throwaway P-256 keys for tests. Never used outside `cargo test`.

    use ring::rand::SystemRandom;
    use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};

    use super::*;

    pub struct TestKey {
        pair: EcdsaKeyPair,
        rng: SystemRandom,
    }

    impl TestKey {
        pub fn new() -> Self {
            let rng = SystemRandom::new();
            let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
            let pair =
                EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, doc.as_ref(), &rng)
                    .unwrap();
            Self { pair, rng }
        }

        pub fn public(&self) -> String {
            b64url(self.pair.public_key().as_ref())
        }

        pub fn sign(&self, msg: &str) -> String {
            b64url(self.pair.sign(&self.rng, msg.as_bytes()).unwrap().as_ref())
        }
    }

    /// A device: its id and two public keys (ECDH is only a P-256 point to
    /// the directory, so a signing key's public half stands in for it).
    pub struct TestDevice {
        pub id: String,
        pub ecdh: TestKey,
        pub sign: TestKey,
    }

    impl TestDevice {
        pub fn new(n: u8) -> Self {
            Self {
                id: format!("dev{n:0>13}"),
                ecdh: TestKey::new(),
                sign: TestKey::new(),
            }
        }

        pub fn signed(&self, account: &str, generation: i64, by: &TestKey) -> Value {
            let stmt = device_statement(
                account,
                generation,
                &self.id,
                &self.ecdh.public(),
                &self.sign.public(),
            );
            json!({
                "id": self.id, "ecdh": self.ecdh.public(), "sign": self.sign.public(),
                "label": format!("Device {}", self.id), "sig": by.sign(&stmt),
            })
        }
    }

    pub fn list_sig(
        account: &str,
        generation: i64,
        version: i64,
        key: &TestKey,
        ids: &[&TestDevice],
    ) -> String {
        let ids: Vec<String> = ids.iter().map(|d| d.id.clone()).collect();
        key.sign(&list_statement(
            account,
            generation,
            version,
            &key.public(),
            &ids,
        ))
    }

    pub fn identity(
        account: &str,
        generation: i64,
        key: &TestKey,
        dev: &TestDevice,
        reset: bool,
    ) -> Value {
        json!({
            "account_key": key.public(),
            "generation": generation,
            "device": dev.signed(account, generation, key),
            "list_sig": list_sig(account, generation, 1, key, &[dev]),
            "reset": reset,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::testkeys::*;
    use super::*;
    use crate::testutil::{rec, Fx};

    #[test]
    fn statements_are_stable() {
        assert_eq!(
            device_statement("Alice", 1, "AAAAAAAAAAAAAAAA", "E", "S"),
            "toight-e2ee-device-v1\nalice\n1\nAAAAAAAAAAAAAAAA\nE\nS"
        );
        assert_eq!(
            list_statement("alice", 2, 3, "K", &["b".into(), "a".into()]),
            "toight-e2ee-list-v1\nalice\n2\n3\nK\na,b"
        );
        assert!(valid_device_id("abcdefghijklmn-_"));
        assert!(!valid_device_id("short"));
        assert!(!valid_device_id("abcdefghijklmn+/"));
        assert!(looks_encrypted(&format!("{ENVELOPE_PREFIX}AAAA")));
        assert!(!looks_encrypted("dsce1.AAAA"));
    }

    #[tokio::test]
    async fn routes_are_404_when_off() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        for uri in ["/v1/e2ee/keys/bob", "/v1/e2ee/links", "/v1/e2ee/dms/bob"] {
            let (s, _) = fx.get(uri, Some(&alice)).await;
            assert_eq!(s, StatusCode::NOT_FOUND, "{uri}");
        }
        let (s, _) = fx
            .send("PUT", "/v1/e2ee/identity", Some(&alice), Some(json!({})))
            .await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        // Still 401 first without a token.
        let (s, _) = fx.get("/v1/e2ee/keys/bob", None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn first_key_then_a_second_key_needs_a_reset() {
        let fx = Fx::with_e2ee(10);
        let alice = fx.login("alice").await;
        let (s, b) = fx.get("/v1/e2ee/keys/alice", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert!(b["account_key"].is_null() && b["devices"] == json!([]));
        assert_eq!(b["max_devices"], 10);

        let key = TestKey::new();
        let d1 = TestDevice::new(1);
        let (s, b) = fx
            .send(
                "PUT",
                "/v1/e2ee/identity",
                Some(&alice),
                Some(identity("alice", 1, &key, &d1, false)),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["account_key"], key.public());
        assert_eq!(b["devices"][0]["id"], d1.id);
        assert_eq!(b["list_version"], 1);

        // Bob reads alice's public keys.
        let bob = fx.login("bob").await;
        let (s, b) = fx.get("/v1/e2ee/keys/ALICE", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["account"], "alice");
        assert_eq!(b["generation"], 1);
        let stmt = list_statement("alice", 1, 1, &key.public(), &[d1.id.clone()]);
        let raw = b64url_decode(&key.public()).unwrap();
        assert!(verify(
            &raw,
            stmt.as_bytes(),
            b["list_sig"].as_str().unwrap()
        ));

        // A second key without a reset is refused, as is a stale generation.
        let key2 = TestKey::new();
        let d2 = TestDevice::new(2);
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/e2ee/identity",
                Some(&alice),
                Some(identity("alice", 2, &key2, &d2, false)),
            )
            .await;
        assert_eq!(s, StatusCode::CONFLICT);
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/e2ee/identity",
                Some(&alice),
                Some(identity("alice", 1, &key2, &d2, true)),
            )
            .await;
        assert_eq!(s, StatusCode::CONFLICT, "generation must be the next one");
        // A reset: new key, generation 2, old devices gone.
        let (s, b) = fx
            .send(
                "PUT",
                "/v1/e2ee/identity",
                Some(&alice),
                Some(identity("alice", 2, &key2, &d2, true)),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["account_key"], key2.public());
        assert_eq!(b["devices"].as_array().unwrap().len(), 1);
        assert_eq!(b["devices"][0]["id"], d2.id);
    }

    #[tokio::test]
    async fn resets_are_rate_limited() {
        let fx = Fx::with_e2ee(10);
        let alice = fx.login("alice").await;
        let dev = TestDevice::new(1);
        let first = TestKey::new();
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/e2ee/identity",
                Some(&alice),
                Some(identity("alice", 1, &first, &dev, false)),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        for g in 2..(2 + RESETS_PER_DAY as i64) {
            let k = TestKey::new();
            let (s, _) = fx
                .send(
                    "PUT",
                    "/v1/e2ee/identity",
                    Some(&alice),
                    Some(identity("alice", g, &k, &dev, true)),
                )
                .await;
            assert_eq!(s, StatusCode::OK, "reset {g}");
        }
        let k = TestKey::new();
        let g = 2 + RESETS_PER_DAY as i64;
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/e2ee/identity",
                Some(&alice),
                Some(identity("alice", g, &k, &dev, true)),
            )
            .await;
        assert_eq!(s, StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn unsigned_or_badly_signed_devices_are_refused() {
        let fx = Fx::with_e2ee(10);
        let alice = fx.login("alice").await;
        let key = TestKey::new();
        let d1 = TestDevice::new(1);
        fx.send(
            "PUT",
            "/v1/e2ee/identity",
            Some(&alice),
            Some(identity("alice", 1, &key, &d1, false)),
        )
        .await;

        let d2 = TestDevice::new(2);
        let list = list_sig("alice", 1, 2, &key, &[&d1, &d2]);
        // No signature at all.
        let mut dev = d2.signed("alice", 1, &key);
        dev.as_object_mut().unwrap().remove("sig");
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({"device": dev, "list_version": 2, "list_sig": list})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        // Signed by some other key (the server cannot add devices on its own).
        let other = TestKey::new();
        let dev = d2.signed("alice", 1, &other);
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({"device": dev, "list_version": 2, "list_sig": list})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        // Signed for another account.
        let dev = d2.signed("bob", 1, &key);
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({"device": dev, "list_version": 2, "list_sig": list})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        // Good device, list signature over the wrong set.
        let dev = d2.signed("alice", 1, &key);
        let wrong = list_sig("alice", 1, 2, &key, &[&d2]);
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({"device": dev, "list_version": 2, "list_sig": wrong})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        // Stale list version.
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({"device": dev, "list_version": 1, "list_sig": list})),
            )
            .await;
        assert_eq!(s, StatusCode::CONFLICT);
        // Correct.
        let (s, b) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({"device": dev, "list_version": 2, "list_sig": list})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["devices"].as_array().unwrap().len(), 2);
        assert_eq!(b["list_version"], 2);
        // The same id again.
        let list3 = list_sig("alice", 1, 3, &key, &[&d1, &d2, &d2]);
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({"device": dev, "list_version": 3, "list_sig": list3})),
            )
            .await;
        assert_eq!(s, StatusCode::CONFLICT);
        // Before any key: no devices can be added.
        let bob = fx.login("bob").await;
        let (s, _) = fx.send("POST", "/v1/e2ee/devices", Some(&bob), Some(json!({"device": d2.signed("bob", 1, &key), "list_version": 1, "list_sig": list}))).await;
        assert_eq!(s, StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn revocation_and_device_limit() {
        let fx = Fx::with_e2ee(2);
        let alice = fx.login("alice").await;
        let key = TestKey::new();
        let d1 = TestDevice::new(1);
        let d2 = TestDevice::new(2);
        let d3 = TestDevice::new(3);
        fx.send(
            "PUT",
            "/v1/e2ee/identity",
            Some(&alice),
            Some(identity("alice", 1, &key, &d1, false)),
        )
        .await;
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({
                    "device": d2.signed("alice", 1, &key), "list_version": 2,
                    "list_sig": list_sig("alice", 1, 2, &key, &[&d1, &d2]),
                })),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        // max_devices = 2.
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({
                    "device": d3.signed("alice", 1, &key), "list_version": 3,
                    "list_sig": list_sig("alice", 1, 3, &key, &[&d1, &d2, &d3]),
                })),
            )
            .await;
        assert_eq!(s, StatusCode::CONFLICT);
        // Revoke d2 with a list signed without it.
        let bad = list_sig("alice", 1, 3, &key, &[&d1, &d2]);
        let uri = format!("/v1/e2ee/devices/{}/revoke", d2.id);
        let (s, _) = fx
            .send(
                "POST",
                &uri,
                Some(&alice),
                Some(json!({"list_version": 3, "list_sig": bad})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let good = list_sig("alice", 1, 3, &key, &[&d1]);
        let (s, b) = fx
            .send(
                "POST",
                &uri,
                Some(&alice),
                Some(json!({"list_version": 3, "list_sig": good})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["devices"].as_array().unwrap().len(), 1);
        assert_eq!(b["list_version"], 3);
        let (s, _) = fx
            .send(
                "POST",
                &uri,
                Some(&alice),
                Some(json!({"list_version": 4, "list_sig": good})),
            )
            .await;
        assert_eq!(s, StatusCode::NOT_FOUND, "already revoked");
        // A revoked id cannot come back.
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({
                    "device": d2.signed("alice", 1, &key), "list_version": 4,
                    "list_sig": list_sig("alice", 1, 4, &key, &[&d1, &d2]),
                })),
            )
            .await;
        assert_eq!(s, StatusCode::CONFLICT);
        // Now there is room for d3.
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({
                    "device": d3.signed("alice", 1, &key), "list_version": 4,
                    "list_sig": list_sig("alice", 1, 4, &key, &[&d1, &d3]),
                })),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        // Bob cannot revoke alice's devices: his own account has none.
        let bob = fx.login("bob").await;
        let uri = format!("/v1/e2ee/devices/{}/revoke", d1.id);
        let (s, _) = fx
            .send(
                "POST",
                &uri,
                Some(&bob),
                Some(json!({"list_version": 5, "list_sig": good})),
            )
            .await;
        assert_eq!(s, StatusCode::CONFLICT);
        let conn = fx.state.db.lock().unwrap();
        assert_eq!(keys(&conn, "alice").unwrap().devices.len(), 2);
    }

    #[tokio::test]
    async fn links_expire_are_scoped_and_rate_limited() {
        let fx = Fx::with_e2ee(10);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let key = TestKey::new();
        let d1 = TestDevice::new(1);
        let d2 = TestDevice::new(2);
        let req = json!({"device_id": d2.id, "ecdh": d2.ecdh.public(), "sign": d2.sign.public(), "label": "Phone"});
        // No account key yet: nothing to link to.
        let (s, _) = fx
            .send("POST", "/v1/e2ee/links", Some(&alice), Some(req.clone()))
            .await;
        assert_eq!(s, StatusCode::CONFLICT);
        fx.send(
            "PUT",
            "/v1/e2ee/identity",
            Some(&alice),
            Some(identity("alice", 1, &key, &d1, false)),
        )
        .await;
        let (s, b) = fx
            .send("POST", "/v1/e2ee/links", Some(&alice), Some(req.clone()))
            .await;
        assert_eq!(s, StatusCode::CREATED, "{b}");
        let id = b["id"].as_str().unwrap().to_string();
        assert_eq!(b["expires_in"], LINK_TTL_SECS);
        // Alice's other device sees it; Bob does not.
        let (_, b) = fx.get("/v1/e2ee/links", Some(&alice)).await;
        assert_eq!(b["links"][0]["id"], id.as_str());
        assert_eq!(b["links"][0]["label"], "Phone");
        let (_, b) = fx.get("/v1/e2ee/links", Some(&bob)).await;
        assert_eq!(b["links"], json!([]));
        let (s, _) = fx.get(&format!("/v1/e2ee/links/{id}"), Some(&bob)).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        let (s, _) = fx
            .send(
                "POST",
                &format!("/v1/e2ee/links/{id}/approve"),
                Some(&bob),
                Some(json!({"blob": "abc"})),
            )
            .await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        // Pending, then approved with an opaque blob.
        let (_, b) = fx.get(&format!("/v1/e2ee/links/{id}"), Some(&alice)).await;
        assert_eq!(b["state"], "pending");
        assert!(b.get("blob").is_none());
        let (s, _) = fx
            .send(
                "POST",
                &format!("/v1/e2ee/links/{id}/approve"),
                Some(&alice),
                Some(json!({"blob": "not base64!"})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        // The device added for a link must be the one that asked.
        let d3 = TestDevice::new(3);
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({
                    "device": d3.signed("alice", 1, &key), "list_version": 2, "link": id,
                    "list_sig": list_sig("alice", 1, 2, &key, &[&d1, &d3]),
                })),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/devices",
                Some(&alice),
                Some(json!({
                    "device": d2.signed("alice", 1, &key), "list_version": 2, "link": id,
                    "list_sig": list_sig("alice", 1, 2, &key, &[&d1, &d2]),
                })),
            )
            .await;
        assert_eq!(s, StatusCode::OK);
        let (s, _) = fx
            .send(
                "POST",
                &format!("/v1/e2ee/links/{id}/approve"),
                Some(&alice),
                Some(json!({"blob": "c2VhbGVk"})),
            )
            .await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        let (_, b) = fx.get(&format!("/v1/e2ee/links/{id}"), Some(&alice)).await;
        assert_eq!(
            (b["state"].as_str(), b["blob"].as_str()),
            (Some("approved"), Some("c2VhbGVk"))
        );
        let (s, _) = fx
            .send(
                "POST",
                &format!("/v1/e2ee/links/{id}/approve"),
                Some(&alice),
                Some(json!({"blob": "b3RoZXI"})),
            )
            .await;
        assert_eq!(s, StatusCode::NOT_FOUND, "answered once");
        let (_, b) = fx.get("/v1/e2ee/links", Some(&alice)).await;
        assert_eq!(
            b["links"],
            json!([]),
            "approved links are no longer pending"
        );

        // Expiry: ten minutes later the request is gone.
        {
            let conn = fx.state.db.lock().unwrap();
            let later = unix_now() + LINK_TTL_SECS + 1;
            assert!(link_state(&conn, "alice", &id, later).unwrap().is_none());
        }

        // At most MAX_PENDING_LINKS waiting at once.
        for i in 0..MAX_PENDING_LINKS {
            let d = TestDevice::new(10 + i as u8);
            let r = json!({"device_id": d.id, "ecdh": d.ecdh.public(), "sign": d.sign.public()});
            let (s, _) = fx
                .send("POST", "/v1/e2ee/links", Some(&alice), Some(r))
                .await;
            assert_eq!(s, StatusCode::CREATED);
        }
        let (s, _) = fx
            .send("POST", "/v1/e2ee/links", Some(&alice), Some(req))
            .await;
        assert_eq!(s, StatusCode::TOO_MANY_REQUESTS);
        // Malformed keys.
        let (s, _) = fx
            .send(
                "POST",
                "/v1/e2ee/links",
                Some(&bob),
                Some(json!({"device_id": "x", "ecdh": "y", "sign": "z"})),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn hourly_link_limit() {
        let dir = Directory::new(10);
        for _ in 0..LINKS_PER_HOUR {
            assert!(dir.allow("alice", "link", LINKS_PER_HOUR, 3600, 1000));
        }
        assert!(!dir.allow("alice", "link", LINKS_PER_HOUR, 3600, 1000));
        assert!(
            dir.allow("bob", "link", LINKS_PER_HOUR, 3600, 1000),
            "per account"
        );
        assert!(
            dir.allow("alice", "link", LINKS_PER_HOUR, 3600, 4600),
            "window slides"
        );
        assert_eq!(Directory::new(99).max_devices, MAX_DEVICES);
        assert_eq!(Directory::new(0).max_devices, 1);
    }

    #[tokio::test]
    async fn key_changes_are_published() {
        let fx = Fx::with_e2ee(10);
        let alice = fx.login("alice").await;
        let key = TestKey::new();
        let d1 = TestDevice::new(1);
        let d2 = TestDevice::new(2);
        fx.send(
            "PUT",
            "/v1/e2ee/identity",
            Some(&alice),
            Some(identity("alice", 1, &key, &d1, false)),
        )
        .await;
        fx.send(
            "POST",
            "/v1/e2ee/links",
            Some(&alice),
            Some(json!({"device_id": d2.id, "ecdh": d2.ecdh.public(), "sign": d2.sign.public()})),
        )
        .await;
        let topics = fx.state.changes.topics_since(0);
        assert_eq!(topics[0], (TOPIC_KEYS, crate::changes::Scope::All));
        assert_eq!(
            topics[1],
            (TOPIC_LINKS, crate::changes::Scope::account("alice"))
        );
    }

    #[tokio::test]
    async fn dm_state_follows_the_latest_line() {
        let fx = Fx::with_e2ee(10);
        let alice = fx.login("alice").await;
        let (_, b) = fx.get("/v1/e2ee/dms/bob", Some(&alice)).await;
        assert_eq!(b["enabled"], false);
        fx.feed(rec(
            "s1",
            "PRIVMSG",
            "bob",
            "alice",
            "bob turned on encryption.",
            json!({STATE_TAG: "on"}),
        ));
        let (_, b) = fx.get("/v1/e2ee/dms/BOB", Some(&alice)).await;
        assert_eq!(
            (b["enabled"].as_bool(), b["by"].as_str()),
            (Some(true), Some("bob"))
        );
        // A channel line never sets a DM state; bad values are ignored.
        fx.feed(rec(
            "s2",
            "PRIVMSG",
            "bob",
            "#lab",
            "x",
            json!({STATE_TAG: "off"}),
        ));
        fx.feed(rec(
            "s3",
            "PRIVMSG",
            "bob",
            "alice",
            "x",
            json!({STATE_TAG: "maybe"}),
        ));
        let (_, b) = fx.get("/v1/e2ee/dms/bob", Some(&alice)).await;
        assert_eq!(b["enabled"], true);
        let mut off = rec(
            "s4",
            "PRIVMSG",
            "alice",
            "bob",
            "alice turned off encryption.",
            json!({STATE_TAG: "off"}),
        );
        off["ts"] = Value::from("2026-12-28T16:00:00.000Z");
        fx.feed(off);
        let (_, b) = fx.get("/v1/e2ee/dms/bob", Some(&alice)).await;
        assert_eq!(
            (b["enabled"].as_bool(), b["by"].as_str()),
            (Some(false), Some("alice"))
        );
        let (s, _) = fx.get("/v1/e2ee/dms/%23lab", Some(&alice)).await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
    }

    // ------------------------------------------------------------ ingest

    fn envelope(tag: &str) -> String {
        format!("{ENVELOPE_PREFIX}{tag}AAAAhttpsexamplecomsecret")
    }

    fn enc(id: &str, from: &str, to: &str, text: &str) -> Value {
        rec(id, "PRIVMSG", from, to, text, json!({E2E_TAG: "1"}))
    }

    #[tokio::test]
    async fn encrypted_messages_are_stored_but_not_searchable() {
        let fx = Fx::with_e2ee(10);
        fx.feed(rec(
            "p1",
            "PRIVMSG",
            "alice",
            "bob",
            "plain words here",
            json!({}),
        ));
        let text = envelope("x");
        fx.feed(enc("e1", "alice", "bob", &text));
        let bob = fx.login("bob").await;
        let (_, b) = fx.get("/v1/dms/alice/messages", Some(&bob)).await;
        let msgs = b["messages"].as_array().unwrap();
        assert_eq!(
            msgs[1]["text"],
            text.as_str(),
            "the envelope is served as is"
        );
        assert_eq!(msgs[1]["tags"][E2E_TAG], "1");
        // Not in the full-text index, not even with modifiers only.
        for q in [
            "encrypted",
            "Toight",
            "httpsexamplecomsecret",
            "from:alice",
            "in:@alice",
        ] {
            let (_, b) = fx
                .get(
                    &format!("/v1/search?q={}", q.replace(':', "%3A").replace('@', "%40")),
                    Some(&bob),
                )
                .await;
            let ids: Vec<&str> = b["results"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|r| r["message"]["msgid"].as_str())
                .collect();
            assert!(!ids.contains(&"e1"), "{q}: {b}");
        }
        let conn = fx.state.db.lock().unwrap();
        let n: i64 = conn
            .query_row("SELECT count(*) FROM messages_fts WHERE rowid = (SELECT seq FROM messages WHERE msgid = 'e1')", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn encrypted_messages_skip_mentions_previews_and_keywords() {
        let fx = Fx::with_e2ee(10);
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "carol", "#lab", "", json!({})));
        // A crafted envelope naming @bob and a link: neither is parsed.
        let mut m = enc(
            "e1",
            "alice",
            "bob",
            &format!("{ENVELOPE_PREFIX}x @bob https://example.com/"),
        );
        m["ts"] = Value::from(crate::clock::format_ts(crate::push::now_ms()));
        assert_eq!(fx.feed(m.clone()), crate::ingest::Applied::Message);
        let conn = fx.state.db.lock().unwrap();
        let n: i64 = conn
            .query_row(
                "SELECT count(*) FROM activity WHERE msgid = 'e1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 0, "no mention items");
        let n: i64 = conn
            .query_row(
                "SELECT count(*) FROM thread_mentions WHERE root = 'e1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(n, 0);
        let job = crate::previews::job_for(
            crate::ingest::Applied::Message,
            m.to_string().as_bytes(),
            crate::push::now_ms(),
        );
        assert!(job.is_none(), "no link preview job");
    }

    #[tokio::test]
    async fn an_encrypted_source_is_unavailable_as_a_quote() {
        let fx = Fx::with_e2ee(10);
        fx.feed(enc("e1", "alice", "bob", &envelope("q")));
        fx.feed(rec(
            "f1",
            "PRIVMSG",
            "bob",
            "alice",
            "fwd",
            json!({"+dsc/quote": "e1"}),
        ));
        let alice = fx.login("alice").await;
        let (_, b) = fx.get("/v1/dms/bob/messages", Some(&alice)).await;
        let f = b["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["msgid"] == "f1")
            .unwrap()
            .clone();
        assert_eq!(f["quoted"], json!({"msgid": "e1", "unavailable": true}));
        assert!(
            f["quoted"].get("text").is_none(),
            "never the envelope or any text"
        );
    }

    #[test]
    fn edits_keep_the_encryption_state() {
        let fx = Fx::with_e2ee(10);
        fx.feed(enc("e1", "alice", "bob", &envelope("one")));
        fx.feed(rec("p1", "PRIVMSG", "alice", "bob", "plain", json!({})));
        let edit = |id: &str, of: &str, text: &str, encrypted: bool| {
            let mut tags = json!({"+dsc/edit": of});
            if encrypted {
                tags[E2E_TAG] = Value::from("1");
            }
            rec(id, "PRIVMSG", "alice", "bob", text, tags)
        };
        use crate::ingest::Applied;
        // A plain edit of an encrypted message, and an encrypted edit of a
        // plain one, are dropped.
        assert_eq!(fx.feed(edit("x1", "e1", "leaked", false)), Applied::Dropped);
        assert_eq!(
            fx.feed(edit("x2", "p1", &envelope("two"), true)),
            Applied::Dropped
        );
        // An encrypted edit stores the new envelope, still unindexed.
        let new = envelope("three");
        assert_eq!(fx.feed(edit("x3", "e1", &new, true)), Applied::Edited);
        assert_eq!(
            fx.feed(edit("x4", "p1", "plain edit", false)),
            Applied::Edited
        );
        let conn = fx.state.db.lock().unwrap();
        let m = crate::store::get_message(&conn, "e1").unwrap().unwrap();
        assert_eq!(m.text, new);
        assert!(m.edited);
        let n: i64 = conn
            .query_row("SELECT count(*) FROM messages_fts WHERE rowid = (SELECT seq FROM messages WHERE msgid = 'e1')", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
        assert_eq!(
            crate::store::get_message(&conn, "p1")
                .unwrap()
                .unwrap()
                .text,
            "plain edit"
        );
    }

    #[test]
    fn helpers() {
        let fx = Fx::new();
        fx.feed(enc("e1", "alice", "bob", &envelope("h")));
        fx.feed(rec("p1", "PRIVMSG", "alice", "bob", "x", json!({})));
        let conn = fx.state.db.lock().unwrap();
        assert!(message_encrypted(&conn, "e1").unwrap());
        assert!(!message_encrypted(&conn, "p1").unwrap());
        assert!(!message_encrypted(&conn, "zz").unwrap());
        assert!(tags_encrypted(r#"{"+dsc/e2e":"1"}"#));
        assert!(!tags_encrypted("not json"));
        assert!(edit_allowed(&conn, "e1", true).unwrap());
        assert!(!edit_allowed(&conn, "e1", false).unwrap());
    }
}
