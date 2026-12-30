//! Web Push: browser subscriptions, and notifications for new messages.
//!
//! - Subscriptions (`POST /v1/push/subscribe`) hold a push service endpoint
//!   and the browser's P-256 key and auth secret, per account, at most
//!   [`MAX_SUBSCRIPTIONS`] each.
//! - Ingest queues one outbox row per subscription of each recipient of a new
//!   PRIVMSG, in the same transaction as the message. [`alert_kind`] is the
//!   one rule that picks the recipients and the push kind, in this order: a
//!   mention-like Activity item (`mention`, `broadcast`, `here`, `keyword`),
//!   a reply in a followed thread (with `notify_threads`), a 1:1 DM, a
//!   top-level message in a channel whose effective level is `all`. Only
//!   accounts with a subscription are considered, and only fresh messages
//!   ([`FRESH_MS`]) are queued, so a replay of the event log does not push
//!   old history.
//! - A delivery task drains the outbox: payloads are encrypted with
//!   `aes128gcm` (RFC 8291) and signed with VAPID (RFC 8292). A 404 or 410
//!   from the push service deletes the subscription.
//! - Message text goes in the payload only with `push_preview = true`, and
//!   never for an end-to-end encrypted message (`+dsc/e2e`).
//! - [`crate::prefs::held_back`] then holds a push back when the recipient
//!   muted the conversation (unless the mute keeps mentions and this one is
//!   mention-like), is in do-not-disturb or quiet hours, or set
//!   `desktop_mode = "none"`.

use std::collections::HashMap;
use std::fs::{OpenOptions, Permissions};
use std::io::Write;
use std::net::IpAddr;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context, Result};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as UrlPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use reqwest::Url;
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
use ring::{aead, agreement, hkdf};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::api::{caller, json_body, with_db, ApiError, ApiResult, Shared};
use crate::clock;
use crate::config::PushConfig;
use crate::store::Conv;

/// Most push subscriptions (browsers, devices) per account.
pub const MAX_SUBSCRIPTIONS: i64 = 10;
/// Longest accepted push endpoint URL.
pub const MAX_ENDPOINT_LEN: usize = 2048;
/// Longest device label, in characters.
pub const MAX_LABEL_CHARS: usize = 64;
/// Longest message preview, in characters (`push_preview = true` only).
pub const MAX_PREVIEW_CHARS: usize = 200;
/// Messages older (or further in the future) than this are not pushed.
pub const FRESH_MS: i64 = 10 * 60 * 1000;
/// Queued pushes older than this are dropped undelivered.
pub const MAX_QUEUE_MS: i64 = 60 * 60 * 1000;
/// Delivery attempts per push before it is dropped.
pub const MAX_ATTEMPTS: i64 = 5;
/// First retry delay; doubles per attempt.
pub const RETRY_BASE_MS: i64 = 5_000;
/// How long a push service keeps an undelivered message (`TTL` header).
pub const TTL_SECS: u64 = 24 * 3600;
/// VAPID token lifetime (push services reject more than 24 hours).
pub const JWT_TTL_SECS: i64 = 12 * 3600;
/// `aes128gcm` record size. Every payload fits one record.
pub const RECORD_SIZE: u32 = 4096;
/// Largest plaintext: a 4096-byte body minus the 86-byte header, the
/// delimiter, and the 16-byte tag.
pub const MAX_PLAINTEXT: usize = 4096 - 86 - 1 - 16;
/// Pushes sent per outbox pass.
pub const BATCH: usize = 32;
/// Per-request timeout towards a push service.
pub const SEND_TIMEOUT: Duration = Duration::from_secs(15);

/// Outbox kind: a direct message.
pub const KIND_DM: &str = "dm";
/// Outbox kind: a mention (direct, group, broadcast, or keyword) in a
/// channel or DM.
pub const KIND_MENTION: &str = "mention";
/// Outbox kind: a reply in a thread the recipient follows.
pub const KIND_REPLY: &str = "reply";
/// Outbox kind: one of the recipient's own reminders came due
/// (`crate::reminders`). Its outbox row names no message; the payload is
/// built from the reminder when it is sent.
pub const KIND_REMINDER: &str = "reminder";
/// Outbox kind: a top-level message in a channel or group DM whose level
/// is `all`.
pub const KIND_MESSAGE: &str = "message";

const MAX_BODY: usize = 8192;
const TAG_LEN: usize = 16;

// ---------------------------------------------------------------- base64

const URL_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const STD_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn encode_with(bytes: &[u8], alphabet: &[u8; 64], pad: bool) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b1 = chunk.get(1).copied().unwrap_or(0);
        let b2 = chunk.get(2).copied().unwrap_or(0);
        let n = (u32::from(chunk[0]) << 16) | (u32::from(b1) << 8) | u32::from(b2);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(alphabet[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else if pad {
                out.push('=');
            }
        }
    }
    out
}

fn decode_with(text: &str, alphabet: &[u8; 64]) -> Option<Vec<u8>> {
    let text = text.trim_end_matches('=');
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut bits = 0u32;
    for c in text.bytes() {
        let v = alphabet.iter().position(|&a| a == c)? as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    // One stray character cannot hold a byte, and unused bits must be zero.
    if bits >= 6 || acc != 0 {
        return None;
    }
    Some(out)
}

/// Unpadded base64url (RFC 4648 section 5), as Web Push uses for keys.
pub fn b64url(bytes: &[u8]) -> String {
    encode_with(bytes, URL_ALPHABET, false)
}

/// Decode base64url, with or without padding. `None` for anything invalid.
pub fn b64url_decode(text: &str) -> Option<Vec<u8>> {
    decode_with(text, URL_ALPHABET)
}

// ---------------------------------------------------------------- time

/// Milliseconds since the Unix epoch, now.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Milliseconds since the epoch for an RFC 3339 timestamp such as the event
/// log's `ts` (`Z` or a `+hh:mm` offset; any fraction digits).
pub fn parse_ts(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 20 || !matches!(b[10], b'T' | b't' | b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let days = clock::parse_date(s.get(..10)?)?;
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let part = s.get(r)?;
        if part.is_empty() || !part.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        part.parse().ok()
    };
    let (h, m, sec) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if h > 23 || m > 59 || sec > 60 {
        return None;
    }
    let mut i = 19;
    let mut ms = 0;
    if b[i] == b'.' {
        let start = i + 1;
        i = start;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return None;
        }
        let digits = (i - start).min(3);
        ms = num(start..start + digits)? * 10_i64.pow(3 - digits as u32);
    }
    let offset_min = match s.get(i..)? {
        "Z" | "z" => 0,
        tz if tz.len() == 6 && (tz.starts_with('+') || tz.starts_with('-')) && b[i + 3] == b':' => {
            let (oh, om) = (num(i + 1..i + 3)?, num(i + 4..i + 6)?);
            if oh > 23 || om > 59 {
                return None;
            }
            if tz.starts_with('-') {
                -(oh * 60 + om)
            } else {
                oh * 60 + om
            }
        }
        _ => return None,
    };
    Some(days * 86_400_000 + ((h * 60 + m) * 60 + sec) * 1000 + ms - offset_min * 60_000)
}

// ---------------------------------------------------------------- VAPID key

const PEM_BEGIN: &str = "-----BEGIN PRIVATE KEY-----";
const PEM_END: &str = "-----END PRIVATE KEY-----";

fn pem_encode(der: &[u8]) -> String {
    let b64 = encode_with(der, STD_ALPHABET, true);
    let mut out = format!("{PEM_BEGIN}\n");
    for line in b64.as_bytes().chunks(64) {
        out.push_str(std::str::from_utf8(line).unwrap_or_default());
        out.push('\n');
    }
    out.push_str(PEM_END);
    out.push('\n');
    out
}

fn pem_decode(text: &str) -> Option<Vec<u8>> {
    let start = text.find(PEM_BEGIN)? + PEM_BEGIN.len();
    let end = start + text[start..].find(PEM_END)?;
    let body: String = text[start..end]
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    decode_with(&body, STD_ALPHABET).filter(|d| !d.is_empty())
}

/// The application server's VAPID signing key (P-256, ES256).
pub struct VapidKey {
    pair: EcdsaKeyPair,
    rng: SystemRandom,
}

impl VapidKey {
    /// Parse a PKCS#8 DER private key.
    pub fn from_pkcs8(der: &[u8]) -> Result<Self> {
        let rng = SystemRandom::new();
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, der, &rng)
            .map_err(|_| anyhow!("not a P-256 PKCS#8 private key"))?;
        Ok(Self { pair, rng })
    }

    /// Load the PEM key at `path`, or create one there (`0600`) if the file
    /// does not exist. A key file readable by group or others is refused.
    pub fn load_or_create(path: &Path) -> Result<Self> {
        match std::fs::symlink_metadata(path) {
            Ok(meta) => {
                if !meta.file_type().is_file() {
                    bail!("VAPID key {} is not a regular file", path.display());
                }
                if meta.permissions().mode() & 0o077 != 0 {
                    bail!(
                        "VAPID key {} is readable by group or others; chmod 600 it",
                        path.display()
                    );
                }
                let text = std::fs::read_to_string(path)
                    .with_context(|| format!("read VAPID key {}", path.display()))?;
                let der = pem_decode(&text).ok_or_else(|| {
                    anyhow!("VAPID key {} is not a PEM private key", path.display())
                })?;
                Self::from_pkcs8(&der).with_context(|| format!("VAPID key {}", path.display()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let rng = SystemRandom::new();
                let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
                    .map_err(|_| anyhow!("generate VAPID key"))?;
                if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                    if !parent.exists() {
                        std::fs::DirBuilder::new()
                            .recursive(true)
                            .mode(0o700)
                            .create(parent)
                            .with_context(|| format!("create {}", parent.display()))?;
                    }
                }
                let mut f = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .open(path)
                    .with_context(|| format!("create VAPID key {}", path.display()))?;
                f.set_permissions(Permissions::from_mode(0o600))?;
                f.write_all(pem_encode(doc.as_ref()).as_bytes())?;
                f.sync_all()?;
                tracing::info!(path = %path.display(), "generated a new VAPID key");
                Self::from_pkcs8(doc.as_ref())
            }
            Err(e) => Err(e).with_context(|| format!("stat VAPID key {}", path.display())),
        }
    }

    /// Uncompressed public key (65 bytes), the browser's `applicationServerKey`.
    pub fn public_key(&self) -> &[u8] {
        self.pair.public_key().as_ref()
    }

    pub fn public_key_b64(&self) -> String {
        b64url(self.public_key())
    }

    /// `Authorization: vapid t=<JWT>, k=<public key>` for a push to `endpoint`.
    pub fn authorization(&self, endpoint: &Url, subject: &str, now_secs: i64) -> Result<String> {
        let aud = endpoint.origin().ascii_serialization();
        let header = b64url(br#"{"typ":"JWT","alg":"ES256"}"#);
        let claims = json!({ "aud": aud, "exp": now_secs + JWT_TTL_SECS, "sub": subject });
        let input = format!("{header}.{}", b64url(claims.to_string().as_bytes()));
        let sig = self
            .pair
            .sign(&self.rng, input.as_bytes())
            .map_err(|_| anyhow!("sign VAPID token"))?;
        Ok(format!(
            "vapid t={input}.{}, k={}",
            b64url(sig.as_ref()),
            self.public_key_b64()
        ))
    }
}

// ---------------------------------------------------------------- aes128gcm (RFC 8291)

struct Len(usize);

impl hkdf::KeyType for Len {
    fn len(&self) -> usize {
        self.0
    }
}

fn expand(prk: &hkdf::Prk, info: &[&[u8]], out: &mut [u8]) -> Result<()> {
    prk.expand(info, Len(out.len()))
        .and_then(|okm| okm.fill(out))
        .map_err(|_| anyhow!("hkdf expand"))
}

/// Content key and nonce (RFC 8291 section 3.4 and RFC 8188 section 2.2).
pub fn derive_keys(
    ecdh_secret: &[u8],
    auth: &[u8],
    ua_public: &[u8],
    as_public: &[u8],
    salt: &[u8],
) -> Result<([u8; 16], [u8; 12])> {
    let prk_key = hkdf::Salt::new(hkdf::HKDF_SHA256, auth).extract(ecdh_secret);
    let mut ikm = [0u8; 32];
    expand(
        &prk_key,
        &[&b"WebPush: info\0"[..], ua_public, as_public],
        &mut ikm,
    )?;
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, salt).extract(&ikm);
    let mut cek = [0u8; 16];
    expand(&prk, &[&b"Content-Encoding: aes128gcm\0"[..]], &mut cek)?;
    let mut nonce = [0u8; 12];
    expand(&prk, &[&b"Content-Encoding: nonce\0"[..]], &mut nonce)?;
    Ok((cek, nonce))
}

/// One-record `aes128gcm` body: header (salt, record size, key id) and the
/// sealed plaintext with its last-record delimiter.
pub fn seal(
    cek: &[u8; 16],
    nonce: &[u8; 12],
    salt: &[u8; 16],
    as_public: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>> {
    if plaintext.len() > MAX_PLAINTEXT {
        bail!("push payload too large");
    }
    let key = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_128_GCM, cek).map_err(|_| anyhow!("content key"))?,
    );
    let mut record = Vec::with_capacity(plaintext.len() + 1 + TAG_LEN);
    record.extend_from_slice(plaintext);
    record.push(2);
    key.seal_in_place_append_tag(
        aead::Nonce::assume_unique_for_key(*nonce),
        aead::Aad::empty(),
        &mut record,
    )
    .map_err(|_| anyhow!("encrypt push payload"))?;
    let key_id = u8::try_from(as_public.len()).map_err(|_| anyhow!("key id too long"))?;
    let mut out = Vec::with_capacity(21 + as_public.len() + record.len());
    out.extend_from_slice(salt);
    out.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    out.push(key_id);
    out.extend_from_slice(as_public);
    out.extend_from_slice(&record);
    Ok(out)
}

/// Encrypt `plaintext` for a subscription's `p256dh` key and `auth` secret
/// with a fresh ephemeral key and salt.
pub fn encrypt(ua_public: &[u8], auth: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    if ua_public.len() != 65 || ua_public[0] != 4 || auth.len() != 16 {
        bail!("bad subscription keys");
    }
    let rng = SystemRandom::new();
    let mut salt = [0u8; 16];
    rng.fill(&mut salt).map_err(|_| anyhow!("random salt"))?;
    let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng)
        .map_err(|_| anyhow!("ephemeral key"))?;
    let as_public = private
        .compute_public_key()
        .map_err(|_| anyhow!("ephemeral public key"))?
        .as_ref()
        .to_vec();
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, ua_public);
    let (cek, nonce) = agreement::agree_ephemeral(private, &peer, |secret| {
        derive_keys(secret, auth, ua_public, &as_public, &salt)
    })
    .map_err(|_| anyhow!("bad subscription public key"))??;
    seal(&cek, &nonce, &salt, &as_public, plaintext)
}

/// The browser's side: decrypt a one-record `aes128gcm` body with the
/// subscription's private key. Used by tests.
pub fn decrypt(
    ua_private: agreement::EphemeralPrivateKey,
    auth: &[u8],
    body: &[u8],
) -> Result<Vec<u8>> {
    let ua_public = ua_private
        .compute_public_key()
        .map_err(|_| anyhow!("public key"))?
        .as_ref()
        .to_vec();
    if body.len() < 21 {
        bail!("short aes128gcm body");
    }
    let salt = &body[..16];
    let rs = u32::from_be_bytes(body[16..20].try_into()?);
    let id_len = usize::from(body[20]);
    if body.len() < 21 + id_len + TAG_LEN {
        bail!("short aes128gcm body");
    }
    let as_public = &body[21..21 + id_len];
    let mut record = body[21 + id_len..].to_vec();
    if record.len() > rs as usize {
        bail!("multi-record bodies are not supported");
    }
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, as_public);
    let (cek, nonce) = agreement::agree_ephemeral(ua_private, &peer, |secret| {
        derive_keys(secret, auth, &ua_public, as_public, salt)
    })
    .map_err(|_| anyhow!("bad sender key"))??;
    let key = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_128_GCM, &cek).map_err(|_| anyhow!("content key"))?,
    );
    let plain = key
        .open_in_place(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::empty(),
            &mut record,
        )
        .map_err(|_| anyhow!("decrypt push payload"))?;
    let end = plain
        .iter()
        .rposition(|&b| b != 0)
        .ok_or_else(|| anyhow!("no record delimiter"))?;
    if plain[end] != 2 {
        bail!("not a last record");
    }
    Ok(plain[..end].to_vec())
}

// ---------------------------------------------------------------- endpoints

fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            !(v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_documentation()
                || o[0] == 0
                || (o[0] == 100 && (o[1] & 0xc0) == 64)
                || o[0] >= 224)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_ip(IpAddr::V4(v4));
            }
            let s = v6.segments()[0];
            !(v6.is_loopback()
                || v6.is_unspecified()
                || (s & 0xfe00) == 0xfc00
                || (s & 0xffc0) == 0xfe80
                || (s & 0xff00) == 0xff00)
        }
    }
}

fn is_internal_host(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    let bare = h.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<IpAddr>() {
        return !is_public_ip(ip);
    }
    !h.contains('.')
        || h.ends_with(".localhost")
        || h.ends_with(".local")
        || h.ends_with(".internal")
}

/// A push endpoint the sidecar will POST to: `https://` on a public host
/// name or address, no credentials. With `allow_insecure` (tests), `http://`
/// and internal hosts pass too. Host names are not resolved here.
pub fn check_endpoint(raw: &str, allow_insecure: bool) -> Option<Url> {
    if raw.is_empty() || raw.len() > MAX_ENDPOINT_LEN {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return None;
    }
    let host = url.host_str()?;
    if allow_insecure {
        return matches!(url.scheme(), "https" | "http").then_some(url);
    }
    if url.scheme() != "https" || is_internal_host(host) {
        return None;
    }
    Some(url)
}

// ---------------------------------------------------------------- storage

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS push_subscriptions_account ON push_subscriptions (account);
CREATE TABLE IF NOT EXISTS push_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sub_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    conv TEXT NOT NULL,
    actor TEXT NOT NULL,
    msgid TEXT NOT NULL,
    ts TEXT NOT NULL,
    queued_ms INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_ms INTEGER NOT NULL,
    UNIQUE (sub_id, msgid)
);
CREATE INDEX IF NOT EXISTS push_outbox_due ON push_outbox (next_ms);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    // The thread root of a `reply` push.
    crate::store::add_column(conn, "push_outbox", "root", "TEXT")?;
    // The reminder of a `reminder` push (no message behind it).
    crate::store::add_column(conn, "push_outbox", "reminder_id", "INTEGER")?;
    Ok(())
}

/// One stored subscription, as the API returns it (keys omitted).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Subscription {
    pub id: String,
    pub endpoint: String,
    pub label: String,
    pub created: String,
}

/// A validated subscription from a browser.
pub struct NewSubscription<'a> {
    pub endpoint: &'a str,
    /// base64url of the 65-byte P-256 key.
    pub p256dh: &'a str,
    /// base64url of the 16-byte auth secret.
    pub auth: &'a str,
    pub label: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Subscribed {
    Saved(Subscription),
    /// The account already has [`MAX_SUBSCRIPTIONS`].
    Full,
}

fn count_for(conn: &Connection, account: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM push_subscriptions WHERE account = ?1",
        params![account],
        |r| r.get(0),
    )?)
}

fn get_subscription(conn: &Connection, id: &str) -> Result<Option<Subscription>> {
    Ok(conn
        .query_row(
            "SELECT id, endpoint, label, created FROM push_subscriptions WHERE id = ?1",
            params![id],
            |r| {
                Ok(Subscription {
                    id: r.get(0)?,
                    endpoint: r.get(1)?,
                    label: r.get(2)?,
                    created: r.get(3)?,
                })
            },
        )
        .optional()?)
}

/// Save a subscription for `account`. An endpoint already stored (the same
/// browser) is updated in place and moves to `account`; whatever was queued
/// for its previous account is dropped.
pub fn subscribe(
    conn: &Connection,
    account: &str,
    new: &NewSubscription<'_>,
) -> Result<Subscribed> {
    let account = account.to_ascii_lowercase();
    let existing: Option<(String, String)> = conn
        .query_row(
            "SELECT id, account FROM push_subscriptions WHERE endpoint = ?1",
            params![new.endpoint],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let id = match existing {
        Some((id, owner)) => {
            if owner != account {
                if count_for(conn, &account)? >= MAX_SUBSCRIPTIONS {
                    return Ok(Subscribed::Full);
                }
                conn.execute("DELETE FROM push_outbox WHERE sub_id = ?1", params![id])?;
            }
            conn.execute(
                "UPDATE push_subscriptions SET account = ?2, p256dh = ?3, auth = ?4, label = ?5
                  WHERE id = ?1",
                params![id, account, new.p256dh, new.auth, new.label],
            )?;
            id
        }
        None => {
            if count_for(conn, &account)? >= MAX_SUBSCRIPTIONS {
                return Ok(Subscribed::Full);
            }
            let id = crate::files::new_id()?;
            conn.execute(
                "INSERT INTO push_subscriptions (id, account, endpoint, p256dh, auth, label, created)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    id,
                    account,
                    new.endpoint,
                    new.p256dh,
                    new.auth,
                    new.label,
                    clock::now_ts()
                ],
            )?;
            id
        }
    };
    get_subscription(conn, &id)?
        .map(Subscribed::Saved)
        .ok_or_else(|| anyhow!("subscription vanished"))
}

fn remove(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM push_outbox WHERE sub_id = ?1", params![id])?;
    conn.execute("DELETE FROM push_subscriptions WHERE id = ?1", params![id])?;
    Ok(())
}

/// Delete `account`'s subscription `id`. False when it is not theirs.
pub fn unsubscribe(conn: &Connection, account: &str, id: &str) -> Result<bool> {
    let n = conn.execute(
        "DELETE FROM push_subscriptions WHERE id = ?1 AND account = ?2",
        params![id, account.to_ascii_lowercase()],
    )?;
    if n == 0 {
        return Ok(false);
    }
    conn.execute("DELETE FROM push_outbox WHERE sub_id = ?1", params![id])?;
    Ok(true)
}

/// `account`'s subscriptions, oldest first.
pub fn list(conn: &Connection, account: &str) -> Result<Vec<Subscription>> {
    let mut stmt = conn.prepare(
        "SELECT id, endpoint, label, created FROM push_subscriptions
          WHERE account = ?1 ORDER BY created, id",
    )?;
    let rows = stmt
        .query_map(params![account.to_ascii_lowercase()], |r| {
            Ok(Subscription {
                id: r.get(0)?,
                endpoint: r.get(1)?,
                label: r.get(2)?,
                created: r.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Drop everything queued (push is not configured, so nothing will send it).
pub fn clear_outbox(conn: &Connection) -> Result<()> {
    conn.execute("DELETE FROM push_outbox", [])?;
    Ok(())
}

// ---------------------------------------------------------------- ingest

/// Whether a push to `account` for a message in `conv` is held back, now.
/// `mention` is true when the account has a mention-like Activity item
/// (`mention`, `broadcast`, `here`, `keyword`) for the message. Ingest
/// applies the same rule ([`crate::prefs::held_back`]) to rows it already
/// read in bulk.
pub fn suppressed(conn: &Connection, account: &str, conv: &Conv, mention: bool) -> Result<bool> {
    suppressed_at(conn, account, conv, mention, now_ms())
}

/// [`suppressed`] at `now` (milliseconds since the epoch).
///
/// - Do-not-disturb (`dnd_until` in the future), quiet hours, and
///   `desktop_mode = "none"` hold back everything, mentions included.
/// - A mute holds back everything in that conversation, unless it was set
///   with `mute_mentions = true` and this is a mention.
pub fn suppressed_at(
    conn: &Connection,
    account: &str,
    conv: &Conv,
    mention: bool,
    now: i64,
) -> Result<bool> {
    let prefs = crate::prefs::get_prefs(conn, account)?;
    let mute = crate::prefs::mute_state(conn, account, &conv.key())?;
    Ok(crate::prefs::held_back(&prefs, mute, mention, now))
}

/// What the push rule knows about one recipient of one message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AlertInput<'a> {
    /// The recipient has a mention-like Activity item for the message
    /// (`mention`, `broadcast`, `here`, `keyword`).
    pub mention: bool,
    /// The message is a thread reply.
    pub reply: bool,
    /// A thread reply also sent to the conversation (`+dsc/broadcast`):
    /// it alerts like a top-level message too.
    pub broadcast: bool,
    /// The recipient follows the thread (replies only).
    pub follows: bool,
    /// The recipient's `notify_threads` preference.
    pub notify_threads: bool,
    /// The message is in a 1:1 DM (the recipient is the other party).
    pub dm: bool,
    /// The effective level of the channel or group DM (`all` or
    /// `mentions`); ignored for DMs.
    pub level: &'a str,
}

/// The push rule, before mutes and do-not-disturb: which push kind (if
/// any) a recipient gets. In order:
///
/// 1. mention-like Activity item: `mention`;
/// 2. a reply in a followed thread, with `notify_threads`: `reply`;
/// 3. a 1:1 DM, unless it is a reply in a thread the recipient does not
///    follow (and was not also sent to the conversation): `dm`;
/// 4. a top-level channel or group DM message (or a reply also sent to the
///    conversation) at level `all`: `message`.
///
/// One kind per recipient, so a broadcast reply never alerts twice.
///
/// Anything else (in particular a reply in an unfollowed thread) is quiet.
pub fn alert_kind(i: &AlertInput<'_>) -> Option<&'static str> {
    if i.mention {
        return Some(KIND_MENTION);
    }
    if i.reply && i.follows && i.notify_threads {
        return Some(KIND_REPLY);
    }
    let top_level = !i.reply || i.broadcast;
    if i.dm {
        return (top_level || i.follows).then_some(KIND_DM);
    }
    (top_level && i.level == crate::prefs::LEVEL_ALL).then_some(KIND_MESSAGE)
}

/// First column of every row, lowercased.
fn names<P: rusqlite::Params>(conn: &Connection, sql: &str, p: P) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt
        .query_map(p, |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows.into_iter().map(|n| n.to_ascii_lowercase()).collect())
}

/// Ingest: queue pushes for a new PRIVMSG `msgid` by `actor` in `conv`,
/// after its Activity items were written. `root` is the thread root of a
/// reply; `broadcast` marks a reply also sent to the conversation. A fixed set of indexed queries per message, whatever the size of
/// the organization; recipients are subscribed accounts only.
pub fn on_message(
    conn: &Connection,
    conv: &Conv,
    msgid: &str,
    actor: &str,
    ts: &str,
    root: Option<&str>,
    broadcast: bool,
) -> Result<()> {
    let now = now_ms();
    match parse_ts(ts) {
        Some(at) if (now - at).abs() <= FRESH_MS => {}
        _ => return Ok(()),
    }
    let subscribed = names(
        conn,
        "SELECT DISTINCT account FROM push_subscriptions ORDER BY account",
        params![],
    )?;
    if subscribed.is_empty() {
        return Ok(());
    }
    let actor_key = actor.to_ascii_lowercase();
    let conv_key = conv.key();
    let mention_like = names(
        conn,
        "SELECT DISTINCT account FROM activity
          WHERE msgid = ?1 AND is_read = 0
            AND kind IN ('mention', 'broadcast', 'here', 'keyword')",
        params![msgid],
    )?;
    let members = match conv {
        Conv::Channel(c) => crate::store::members_of(conn, c)?,
        Conv::Dm(..) => Vec::new(),
    };
    let followers = match root {
        Some(r) => crate::threads::followers(conn, r)?,
        None => Vec::new(),
    };
    let pairs = |sql: &str| -> Result<HashMap<String, String>> {
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt
            .query_map(params![conv_key], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        Ok(rows)
    };
    let levels = pairs("SELECT account, level FROM notify_levels WHERE conv = ?1")?;
    let mutes = pairs("SELECT account, CAST(mute_mentions AS TEXT) FROM mutes WHERE conv = ?1")?;
    let mut stmt = conn.prepare(&format!(
        "SELECT {} FROM notification_prefs
          WHERE account IN (SELECT account FROM push_subscriptions)",
        crate::prefs::PREFS_COLS
    ))?;
    let prefs: HashMap<String, crate::prefs::Prefs> = stmt
        .query_map([], crate::prefs::row_to_prefs)?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    let defaults = crate::prefs::Prefs::default();
    for account in subscribed {
        let visible = match conv {
            Conv::Channel(_) => members.contains(&account),
            Conv::Dm(a, b) => *a == account || *b == account,
        };
        if account == actor_key || !visible {
            continue;
        }
        let p = prefs.get(&account).unwrap_or(&defaults);
        let level = match conv {
            Conv::Channel(c) => crate::prefs::effective_level(
                levels.get(&account).map(String::as_str),
                c,
                &p.notify_level,
            ),
            Conv::Dm(..) => crate::prefs::LEVEL_MENTIONS,
        };
        let input = AlertInput {
            mention: mention_like.contains(&account),
            reply: root.is_some(),
            broadcast: broadcast && root.is_some(),
            follows: followers.contains(&account),
            notify_threads: p.notify_threads,
            dm: matches!(conv, Conv::Dm(..)),
            level,
        };
        let Some(kind) = alert_kind(&input) else {
            continue;
        };
        let mute = mutes.get(&account).map(|m| m != "0");
        if crate::prefs::held_back(p, mute, input.mention, now) {
            continue;
        }
        conn.execute(
            "INSERT OR IGNORE INTO push_outbox
                    (sub_id, kind, conv, actor, msgid, ts, queued_ms, next_ms, root)
             SELECT id, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8 FROM push_subscriptions
              WHERE account = ?1 ORDER BY rowid",
            params![account, kind, conv_key, actor, msgid, ts, now, root],
        )?;
    }
    Ok(())
}

/// Queue a `reminder` push to every subscription of `account` for its
/// reminder `id` firing at `now`. `fire_key` makes the row unique per
/// firing (a rescheduled reminder may fire again). Returns rows queued.
pub fn queue_reminder(
    conn: &Connection,
    account: &str,
    id: i64,
    fire_key: &str,
    now: i64,
) -> Result<usize> {
    Ok(conn.execute(
        "INSERT OR IGNORE INTO push_outbox
                (sub_id, kind, conv, actor, msgid, ts, queued_ms, next_ms, reminder_id)
         SELECT id, ?2, '', '', ?3, ?4, ?5, ?5, ?6 FROM push_subscriptions
          WHERE account = ?1 ORDER BY rowid",
        params![
            account.to_ascii_lowercase(),
            KIND_REMINDER,
            fire_key,
            clock::format_ts(now),
            now,
            id
        ],
    )?)
}

// ---------------------------------------------------------------- outbox

/// The notification payload (JSON) for `recipient`. `text` is included,
/// trimmed, only when previews are on.
pub fn payload(
    kind: &str,
    conv_key: &str,
    actor: &str,
    msgid: &str,
    ts: &str,
    recipient: &str,
    text: Option<&str>,
) -> Value {
    let conv = Conv::from_key(conv_key)
        .map(|c| c.label(recipient))
        .unwrap_or_default();
    let mut v = json!({
        "v": 1,
        "kind": kind,
        "conv": conv,
        "from": actor,
        "msgid": msgid,
        "ts": ts,
    });
    if let Some(t) = text {
        v["body"] = Value::from(preview_text(t));
    }
    v
}

/// Message text for a notification: one line (line breaks of a multiline
/// message, and runs of whitespace around them, become one space), no
/// control characters (IRC formatting), at most [`MAX_PREVIEW_CHARS`].
pub fn preview_text(text: &str) -> String {
    let mut clean: Vec<char> = Vec::with_capacity(text.len());
    let mut pending_space = false;
    for c in text.chars() {
        if matches!(c, '\n' | '\r' | '\u{2028}') {
            pending_space = true;
            continue;
        }
        if pending_space && matches!(c, ' ' | '\t') {
            continue;
        }
        if c.is_control() {
            continue;
        }
        if pending_space {
            while clean.last() == Some(&' ') {
                clean.pop();
            }
            if !clean.is_empty() {
                clean.push(' ');
            }
            pending_space = false;
        }
        clean.push(c);
    }
    if clean.len() > MAX_PREVIEW_CHARS {
        let mut s: String = clean[..MAX_PREVIEW_CHARS].iter().collect();
        s.push('…');
        s
    } else {
        clean.into_iter().collect()
    }
}

/// One queued push, ready to send.
#[derive(Debug, Clone)]
pub struct Job {
    pub id: i64,
    pub sub_id: String,
    pub attempts: i64,
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    /// `None` when the message was deleted (or is gone) before delivery.
    pub payload: Option<Value>,
}

/// Pushes due at `now`, oldest first. Drops pushes queued too long ago.
pub fn due_jobs(conn: &Connection, now: i64, limit: usize, preview: bool) -> Result<Vec<Job>> {
    conn.execute(
        "DELETE FROM push_outbox WHERE queued_ms < ?1",
        params![now - MAX_QUEUE_MS],
    )?;
    let mut stmt = conn.prepare(
        "SELECT o.id, o.sub_id, o.attempts, o.kind, o.conv, o.actor, o.msgid, o.ts,
                s.account, s.endpoint, s.p256dh, s.auth, m.text, m.deleted, o.root,
                o.reminder_id, m.tags
           FROM push_outbox o
           JOIN push_subscriptions s ON s.id = o.sub_id
           LEFT JOIN messages m ON m.msgid = o.msgid
          WHERE o.next_ms <= ?1
          ORDER BY o.id LIMIT ?2",
    )?;
    let jobs = stmt
        .query_map(params![now, limit as i64], |r| {
            let kind: String = r.get(3)?;
            let conv: String = r.get(4)?;
            let actor: String = r.get(5)?;
            let msgid: String = r.get(6)?;
            let ts: String = r.get(7)?;
            let account: String = r.get(8)?;
            let text: Option<String> = r.get(12)?;
            let deleted: Option<bool> = r.get(13)?;
            let root: Option<String> = r.get(14)?;
            let reminder: Option<i64> = r.get(15)?;
            let tags: Option<String> = r.get(16)?;
            // An encrypted message never puts text in a push, whatever
            // `push_preview` says: "New message from <sender>" only.
            let encrypted = tags.as_deref().is_some_and(crate::e2ee::tags_encrypted);
            let body = match (text, deleted) {
                (Some(text), Some(false)) => {
                    let mut v = payload(
                        &kind,
                        &conv,
                        &actor,
                        &msgid,
                        &ts,
                        &account,
                        (preview && !encrypted).then_some(text.as_str()),
                    );
                    if encrypted {
                        v["encrypted"] = Value::from(true);
                    }
                    // The thread a reply belongs to, so a click opens it.
                    if let Some(root) = root {
                        v["root"] = Value::from(root);
                    }
                    Some(v)
                }
                _ => None,
            };
            let job = Job {
                id: r.get(0)?,
                sub_id: r.get(1)?,
                attempts: r.get(2)?,
                endpoint: r.get(9)?,
                p256dh: r.get(10)?,
                auth: r.get(11)?,
                payload: body,
            };
            let reminder = (kind == KIND_REMINDER).then_some((reminder, account));
            Ok((job, reminder))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut out = Vec::with_capacity(jobs.len());
    for (mut job, reminder) in jobs {
        if let Some((id, account)) = reminder {
            // Built now, so a reminder completed or deleted meanwhile (or
            // whose message went away) is dropped or sent without it.
            job.payload = match id {
                Some(id) => crate::reminders::push_payload(conn, &account, id, preview)?,
                None => None,
            };
        }
        out.push(job);
    }
    Ok(out)
}

/// What became of one delivery attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Accepted by the push service.
    Sent,
    /// 404 or 410 (or unusable keys): the subscription is dead; delete it.
    Gone,
    /// Network error, 408, 429, or 5xx: try again later.
    Retry,
    /// Any other answer, or nothing left to send: drop this push only.
    Drop,
}

impl Outcome {
    pub fn from_status(status: u16) -> Self {
        match status {
            200..=299 => Outcome::Sent,
            404 | 410 => Outcome::Gone,
            408 | 429 | 500..=599 => Outcome::Retry,
            _ => Outcome::Drop,
        }
    }
}

/// Record `outcome` for outbox row `job_id`.
pub fn finish(
    conn: &Connection,
    job_id: i64,
    sub_id: &str,
    attempts: i64,
    outcome: Outcome,
    now: i64,
) -> Result<()> {
    match outcome {
        Outcome::Sent | Outcome::Drop => {
            conn.execute("DELETE FROM push_outbox WHERE id = ?1", params![job_id])?;
        }
        Outcome::Gone => remove(conn, sub_id)?,
        Outcome::Retry if attempts + 1 >= MAX_ATTEMPTS => {
            conn.execute("DELETE FROM push_outbox WHERE id = ?1", params![job_id])?;
        }
        Outcome::Retry => {
            let delay = RETRY_BASE_MS << attempts.clamp(0, 10);
            conn.execute(
                "UPDATE push_outbox SET attempts = attempts + 1, next_ms = ?2 WHERE id = ?1",
                params![job_id, now + delay],
            )?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- delivery

/// Push settings and the VAPID key, shared by the API and the delivery task.
pub struct Push {
    pub key: VapidKey,
    pub subject: String,
    pub preview: bool,
    pub allow_insecure: bool,
    client: reqwest::Client,
}

impl Push {
    /// Load (or create) the key from `[push]` and build the HTTP client.
    pub fn from_config(cfg: &PushConfig) -> Result<Self> {
        let key = VapidKey::load_or_create(&cfg.vapid_key_file)?;
        Self::new(
            key,
            cfg.subject.trim().to_string(),
            cfg.push_preview,
            cfg.allow_insecure_endpoints,
        )
    }

    pub fn new(
        key: VapidKey,
        subject: String,
        preview: bool,
        allow_insecure: bool,
    ) -> Result<Self> {
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(SEND_TIMEOUT)
            .user_agent(concat!("toight-sidecar/", env!("CARGO_PKG_VERSION")));
        if allow_insecure {
            builder = builder.no_proxy();
        }
        let client = builder.build().context("push HTTP client")?;
        Ok(Self {
            key,
            subject,
            preview,
            allow_insecure,
            client,
        })
    }

    /// Encrypt, sign, and POST one push. Never logs the endpoint (it is a
    /// capability URL).
    pub async fn deliver(&self, job: &Job) -> Outcome {
        let Some(payload) = &job.payload else {
            return Outcome::Drop;
        };
        let Some(url) = check_endpoint(&job.endpoint, self.allow_insecure) else {
            return Outcome::Gone;
        };
        let (Some(p256dh), Some(auth)) = (b64url_decode(&job.p256dh), b64url_decode(&job.auth))
        else {
            return Outcome::Gone;
        };
        let body = match encrypt(&p256dh, &auth, payload.to_string().as_bytes()) {
            Ok(b) => b,
            Err(e) => {
                tracing::warn!(subscription = %job.sub_id, error = %e, "push subscription keys unusable");
                return Outcome::Gone;
            }
        };
        let vapid = match self.key.authorization(&url, &self.subject, now_ms() / 1000) {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!(error = %e, "VAPID signing failed");
                return Outcome::Retry;
            }
        };
        let sent = self
            .client
            .post(url)
            .header("TTL", TTL_SECS.to_string())
            .header("Urgency", "high")
            .header("Content-Encoding", "aes128gcm")
            .header("Content-Type", "application/octet-stream")
            .header("Authorization", vapid)
            .body(body)
            .send()
            .await;
        match sent {
            Ok(res) => {
                let outcome = Outcome::from_status(res.status().as_u16());
                if outcome != Outcome::Sent {
                    tracing::debug!(subscription = %job.sub_id, status = res.status().as_u16(), "push not accepted");
                }
                outcome
            }
            Err(e) => {
                tracing::debug!(subscription = %job.sub_id, error = %e, "push send failed");
                Outcome::Retry
            }
        }
    }
}

async fn blocking<T, F>(conn: &Arc<Mutex<Connection>>, f: F) -> Result<T>
where
    F: FnOnce(&Connection) -> Result<T> + Send + 'static,
    T: Send + 'static,
{
    let conn = Arc::clone(conn);
    tokio::task::spawn_blocking(move || {
        let c = conn.lock().unwrap_or_else(|e| e.into_inner());
        f(&c)
    })
    .await?
}

/// Send what is due now. Returns how many pushes were attempted.
pub async fn run_once(push: &Push, conn: &Arc<Mutex<Connection>>) -> Result<usize> {
    let now = now_ms();
    let preview = push.preview;
    let jobs = blocking(conn, move |c| due_jobs(c, now, BATCH, preview)).await?;
    for job in &jobs {
        let outcome = push.deliver(job).await;
        if outcome == Outcome::Gone {
            tracing::info!(subscription = %job.sub_id, "push subscription expired; removed");
        }
        let (id, sub, attempts) = (job.id, job.sub_id.clone(), job.attempts);
        blocking(conn, move |c| {
            finish(c, id, &sub, attempts, outcome, now_ms())
        })
        .await?;
    }
    Ok(jobs.len())
}

/// How often the delivery task checks the outbox.
pub fn poll_interval(poll_ms: u64) -> Duration {
    Duration::from_millis(poll_ms.clamp(50, 1000))
}

/// The background delivery task. Stop it with [`Worker::stop`].
pub struct Worker {
    stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
}

impl Worker {
    /// Signal the task; give an in-flight batch a few seconds, then abort.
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

/// Start draining the outbox every `every` with its own connection.
pub fn spawn_worker(push: Arc<Push>, conn: Connection, every: Duration) -> Worker {
    let conn = Arc::new(Mutex::new(conn));
    let (tx, mut rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut rx => break,
                () = tokio::time::sleep(every) => {}
            }
            loop {
                match run_once(&push, &conn).await {
                    Ok(n) if n == BATCH => continue,
                    Ok(_) => break,
                    Err(e) => {
                        tracing::warn!(error = %e, "push delivery pass failed");
                        break;
                    }
                }
            }
        }
    });
    Worker { stop: tx, task }
}

// ---------------------------------------------------------------- API

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/push/vapid-public-key", get(vapid_public_key))
        .route(
            "/v1/push/subscribe",
            post(subscribe_route).layer(DefaultBodyLimit::max(MAX_BODY)),
        )
        .route("/v1/push/subscribe/{id}", delete(unsubscribe_route))
        .route("/v1/push/subscriptions", get(list_route))
}

fn configured(st: &Shared) -> ApiResult<Arc<Push>> {
    st.push.clone().ok_or(ApiError::new(
        StatusCode::NOT_FOUND,
        "push is not configured",
    ))
}

async fn vapid_public_key(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    caller(&st, &headers)?;
    let push = configured(&st)?;
    Ok(Json(json!({ "public_key": push.key.public_key_b64() })))
}

#[derive(Deserialize)]
struct SubscribeBody {
    endpoint: Option<String>,
    p256dh: Option<String>,
    auth: Option<String>,
    label: Option<String>,
}

fn check_label(raw: Option<&str>) -> ApiResult<String> {
    let label = raw.unwrap_or("").trim();
    if label.chars().count() > MAX_LABEL_CHARS || label.chars().any(char::is_control) {
        return Err(ApiError::bad_request("bad device label"));
    }
    Ok(label.to_string())
}

async fn subscribe_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let me = caller(&st, &headers)?;
    let push = configured(&st)?;
    let req: SubscribeBody = json_body(&body)?;
    // Stored exactly as the browser gave it: an endpoint is an opaque URL.
    let endpoint = req
        .endpoint
        .filter(|e| check_endpoint(e, push.allow_insecure).is_some())
        .ok_or_else(|| ApiError::bad_request("bad push endpoint"))?;
    let p256dh = req
        .p256dh
        .as_deref()
        .and_then(b64url_decode)
        .filter(|k| k.len() == 65 && k[0] == 4)
        .ok_or_else(|| ApiError::bad_request("bad p256dh key"))?;
    let auth = req
        .auth
        .as_deref()
        .and_then(b64url_decode)
        .filter(|a| a.len() == 16)
        .ok_or_else(|| ApiError::bad_request("bad auth secret"))?;
    let label = check_label(req.label.as_deref())?;
    let (p256dh, auth) = (b64url(&p256dh), b64url(&auth));
    let saved = with_db(&st, move |c| {
        subscribe(
            c,
            &me,
            &NewSubscription {
                endpoint: &endpoint,
                p256dh: &p256dh,
                auth: &auth,
                label: &label,
            },
        )
    })
    .await?;
    match saved {
        Subscribed::Saved(sub) => Ok((StatusCode::CREATED, Json(json!(sub)))),
        Subscribed::Full => Err(ApiError::new(
            StatusCode::CONFLICT,
            "too many push subscriptions",
        )),
    }
}

fn is_sub_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

async fn unsubscribe_route(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    configured(&st)?;
    if !is_sub_id(&id) {
        return Err(ApiError::bad_request("bad subscription id"));
    }
    if with_db(&st, move |c| unsubscribe(c, &me, &id)).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::not_found())
    }
}

async fn list_route(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    configured(&st)?;
    let subs = with_db(&st, move |c| list(c, &me)).await?;
    Ok(Json(json!({ "subscriptions": subs })))
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
pub(crate) fn test_push(dir: &Path, preview: bool, allow_insecure: bool) -> Arc<Push> {
    let key = VapidKey::load_or_create(&dir.join("push").join("vapid.pem")).unwrap();
    Arc::new(
        Push::new(
            key,
            "mailto:ops@example.test".into(),
            preview,
            allow_insecure,
        )
        .unwrap(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingest::Applied;
    use crate::testutil::{rec, Fx};

    // RFC 8291 appendix A.
    const RFC_AS_PUBLIC: &str =
        "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
    const RFC_UA_PUBLIC: &str =
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
    const RFC_SALT: &str = "DGv6ra1nlYgDCS1FRnbzlw";
    const RFC_AUTH: &str = "BTBZMqHH6r4Tts7J_aSIgg";
    const RFC_ECDH: &str = "kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs";
    const RFC_CEK: &str = "oIhVW04MRdy2XN9CiKLxTg";
    const RFC_NONCE: &str = "4h_95klXJ5E_qnoN";
    const RFC_PLAINTEXT: &[u8] = b"When I grow up, I want to be a watermelon";
    const RFC_BODY: &str = "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

    fn d(s: &str) -> Vec<u8> {
        b64url_decode(s).unwrap()
    }

    /// A browser-side subscription key pair and auth secret.
    fn ua_keys() -> (agreement::EphemeralPrivateKey, Vec<u8>, Vec<u8>) {
        let rng = SystemRandom::new();
        let private =
            agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).unwrap();
        let public = private.compute_public_key().unwrap().as_ref().to_vec();
        let mut auth = vec![0u8; 16];
        rng.fill(&mut auth).unwrap();
        (private, public, auth)
    }

    #[test]
    fn base64url() {
        assert_eq!(b64url(b""), "");
        assert_eq!(b64url(b"f"), "Zg");
        assert_eq!(b64url(b"fo"), "Zm8");
        assert_eq!(b64url(b"foo"), "Zm9v");
        assert_eq!(b64url(&[0xfb, 0xff]), "-_8");
        assert_eq!(encode_with(b"f", STD_ALPHABET, true), "Zg==");
        assert_eq!(encode_with(&[0xfb, 0xff], STD_ALPHABET, true), "+/8=");
        assert_eq!(b64url_decode("Zg==").unwrap(), b"f");
        assert_eq!(b64url_decode("-_8").unwrap(), [0xfb, 0xff]);
        let all: Vec<u8> = (0..=255u8).collect();
        for n in 0..all.len() {
            assert_eq!(b64url_decode(&b64url(&all[..n])).unwrap(), &all[..n], "{n}");
        }
        for bad in ["Z", "Zh", "Zm+v", "Zm/v", "Z=g", "Zm9v Zg", "é"] {
            assert!(b64url_decode(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn timestamps() {
        for ms in [0, -1, 1_798_470_249_870, 951_782_400_000] {
            assert_eq!(parse_ts(&clock::format_ts(ms)), Some(ms));
        }
        assert_eq!(parse_ts("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_ts("1970-01-01T00:00:00.5Z"), Some(500));
        assert_eq!(parse_ts("1970-01-01T00:00:00.123456z"), Some(123));
        assert_eq!(parse_ts("1970-01-01T01:00:00+01:00"), Some(0));
        assert_eq!(parse_ts("1969-12-31T23:30:00-00:30"), Some(0));
        for bad in [
            "",
            "1970-01-01T00:00:00",
            "1970-01-01T24:00:00Z",
            "1970-01-01T00:60:00Z",
            "1970-01-01T00:00:00.Z",
            "1970-01-01T00:00:00+0100",
            "1970-01-01T00:00:00+01:60",
            "1970-02-30T00:00:00Z",
            "1970-01-01X00:00:00Z",
            "1970-01-01T0a:00:00Z",
        ] {
            assert_eq!(parse_ts(bad), None, "{bad}");
        }
    }

    #[test]
    fn rfc8291_vector() {
        let salt: [u8; 16] = d(RFC_SALT).try_into().unwrap();
        let (cek, nonce) = derive_keys(
            &d(RFC_ECDH),
            &d(RFC_AUTH),
            &d(RFC_UA_PUBLIC),
            &d(RFC_AS_PUBLIC),
            &salt,
        )
        .unwrap();
        assert_eq!(b64url(&cek), RFC_CEK);
        assert_eq!(b64url(&nonce), RFC_NONCE);
        let body = seal(&cek, &nonce, &salt, &d(RFC_AS_PUBLIC), RFC_PLAINTEXT).unwrap();
        assert_eq!(b64url(&body), RFC_BODY);
    }

    #[test]
    fn encrypt_round_trips_with_fresh_keys() {
        let (private, public, auth) = ua_keys();
        let body = encrypt(&public, &auth, b"{\"hello\":1}").unwrap();
        assert_eq!(
            u32::from_be_bytes(body[16..20].try_into().unwrap()),
            RECORD_SIZE
        );
        assert_eq!(body[20], 65, "the key id is the sender's public key");
        assert_eq!(body[21], 4);
        assert_eq!(decrypt(private, &auth, &body).unwrap(), b"{\"hello\":1}");

        let again = encrypt(&public, &auth, b"{\"hello\":1}").unwrap();
        assert_ne!(body, again, "salt and sender key are fresh each time");
        let (other, _, _) = ua_keys();
        assert!(
            decrypt(other, &auth, &again).is_err(),
            "only the subscriber can read it"
        );

        assert!(encrypt(&public[..64], &auth, b"x").is_err());
        assert!(encrypt(&public, &auth[..15], b"x").is_err());
        let mut not_a_point = public.clone();
        not_a_point[1..].fill(0);
        assert!(encrypt(&not_a_point, &auth, b"x").is_err());
        assert!(encrypt(&public, &auth, &vec![b'a'; MAX_PLAINTEXT + 1]).is_err());
        let max = encrypt(&public, &auth, &vec![b'a'; MAX_PLAINTEXT]).unwrap();
        assert_eq!(max.len(), 4096, "the largest payload fills one 4 KiB body");
    }

    #[test]
    fn vapid_key_file_and_token() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keys").join("vapid.pem");
        let key = VapidKey::load_or_create(&path).unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(path.parent().unwrap()), 0o700);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.starts_with(PEM_BEGIN) && text.trim_end().ends_with(PEM_END));
        assert_eq!(key.public_key().len(), 65);
        assert_eq!(key.public_key()[0], 4);

        // Reloading gives the same key.
        let again = VapidKey::load_or_create(&path).unwrap();
        assert_eq!(again.public_key(), key.public_key());

        let url = Url::parse("https://push.example.net:8443/send/abc?x=1").unwrap();
        let header = key
            .authorization(&url, "mailto:ops@example.test", 1_000)
            .unwrap();
        let rest = header.strip_prefix("vapid t=").unwrap();
        let (jwt, k) = rest.split_once(", k=").unwrap();
        assert_eq!(k, key.public_key_b64());
        let (input, sig) = jwt.rsplit_once('.').unwrap();
        let (h, c) = input.split_once('.').unwrap();
        let h: Value = serde_json::from_slice(&d(h)).unwrap();
        assert_eq!(h, json!({"typ": "JWT", "alg": "ES256"}));
        let c: Value = serde_json::from_slice(&d(c)).unwrap();
        assert_eq!(
            c,
            json!({"aud": "https://push.example.net:8443", "exp": 1_000 + JWT_TTL_SECS, "sub": "mailto:ops@example.test"})
        );
        ring::signature::UnparsedPublicKey::new(
            &ring::signature::ECDSA_P256_SHA256_FIXED,
            key.public_key(),
        )
        .verify(input.as_bytes(), &d(sig))
        .expect("ES256 signature verifies");
        let default_port = Url::parse("https://fcm.googleapis.com:443/fcm/send/x").unwrap();
        let header = key.authorization(&default_port, "mailto:a@b", 0).unwrap();
        let claims = header
            .strip_prefix("vapid t=")
            .unwrap()
            .split('.')
            .nth(1)
            .unwrap();
        let claims: Value = serde_json::from_slice(&d(claims)).unwrap();
        assert_eq!(claims["aud"], "https://fcm.googleapis.com");
    }

    #[test]
    fn vapid_key_file_is_checked() {
        let dir = tempfile::tempdir().unwrap();
        let loose = dir.path().join("loose.pem");
        VapidKey::load_or_create(&loose).unwrap();
        std::fs::set_permissions(&loose, Permissions::from_mode(0o644)).unwrap();
        let err = VapidKey::load_or_create(&loose).err().unwrap();
        assert!(format!("{err:#}").contains("chmod 600"), "{err:#}");

        let garbage = dir.path().join("garbage.pem");
        std::fs::write(&garbage, "not a key").unwrap();
        std::fs::set_permissions(&garbage, Permissions::from_mode(0o600)).unwrap();
        assert!(VapidKey::load_or_create(&garbage).is_err());

        let wrong = dir.path().join("wrong.pem");
        std::fs::write(&wrong, pem_encode(b"definitely not pkcs8")).unwrap();
        std::fs::set_permissions(&wrong, Permissions::from_mode(0o600)).unwrap();
        assert!(VapidKey::load_or_create(&wrong).is_err());

        assert!(VapidKey::load_or_create(dir.path()).is_err(), "a directory");
        assert!(pem_decode(&pem_encode(b"abc")).unwrap() == b"abc");
        assert!(pem_decode("-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----\n").is_none());
    }

    #[test]
    fn endpoints() {
        for ok in [
            "https://fcm.googleapis.com/fcm/send/abc:def",
            "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
            "https://web.push.apple.com/QGx",
            "https://8.8.8.8/x",
        ] {
            assert!(check_endpoint(ok, false).is_some(), "{ok}");
        }
        for bad in [
            "",
            "not a url",
            "http://fcm.googleapis.com/x",
            "ftp://push.example.com/x",
            "https://user:pw@push.example.com/x",
            "https://push.example.com/x#frag",
            "https://localhost/x",
            "https://intranet/x",
            "https://db.internal/x",
            "https://printer.local/x",
            "https://127.0.0.1/x",
            "https://0x7f.1/x",
            "https://10.1.2.3/x",
            "https://192.168.1.1/x",
            "https://169.254.169.254/latest",
            "https://100.64.0.1/x",
            "https://[::1]/x",
            "https://[fd00::1]/x",
            "https://[fe80::1]/x",
            "https://[::ffff:127.0.0.1]/x",
            "data:text/plain,hi",
        ] {
            assert!(check_endpoint(bad, false).is_none(), "{bad}");
        }
        let long = format!("https://push.example.com/{}", "a".repeat(MAX_ENDPOINT_LEN));
        assert!(check_endpoint(&long, false).is_none());
        assert!(check_endpoint("http://127.0.0.1:9/x", true).is_some());
        assert!(check_endpoint("ftp://127.0.0.1/x", true).is_none());
    }

    #[test]
    fn statuses() {
        assert_eq!(Outcome::from_status(201), Outcome::Sent);
        assert_eq!(Outcome::from_status(404), Outcome::Gone);
        assert_eq!(Outcome::from_status(410), Outcome::Gone);
        for s in [408, 429, 500, 503] {
            assert_eq!(Outcome::from_status(s), Outcome::Retry, "{s}");
        }
        for s in [400, 401, 403, 413, 301] {
            assert_eq!(Outcome::from_status(s), Outcome::Drop, "{s}");
        }
    }

    #[test]
    fn previews_are_trimmed() {
        assert_eq!(preview_text("\u{2}bold\u{2} text\n"), "bold text");
        assert_eq!(
            preview_text("first para  \n\n  second\r\nthird\u{2028}fourth"),
            "first para second third fourth"
        );
        assert_eq!(preview_text("\n\nlead"), "lead");
        let long = "é".repeat(MAX_PREVIEW_CHARS + 5);
        let p = preview_text(&long);
        assert_eq!(p.chars().count(), MAX_PREVIEW_CHARS + 1);
        assert!(p.ends_with('…'));
    }

    fn fresh(mut v: Value) -> Value {
        v["ts"] = Value::from(clock::format_ts(now_ms()));
        v
    }

    fn sub(fx: &Fx, account: &str, n: u8) -> String {
        let conn = fx.state.db.lock().unwrap();
        let (_, public, auth) = ua_keys();
        let endpoint = format!("https://push.example.com/{account}/{n}");
        match subscribe(
            &conn,
            account,
            &NewSubscription {
                endpoint: &endpoint,
                p256dh: &b64url(&public),
                auth: &b64url(&auth),
                label: "",
            },
        )
        .unwrap()
        {
            Subscribed::Saved(s) => s.id,
            Subscribed::Full => panic!("full"),
        }
    }

    /// (subscription, kind, msgid) for everything queued, in order.
    fn queued(fx: &Fx) -> Vec<(String, String, String)> {
        let conn = fx.state.db.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT sub_id, kind, msgid FROM push_outbox ORDER BY id")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
    }

    fn q(sub: &str, kind: &str, msgid: &str) -> (String, String, String) {
        (sub.into(), kind.into(), msgid.into())
    }

    #[test]
    fn ingest_queues_dms_and_mentions() {
        let fx = Fx::new();
        for (i, who) in ["alice", "bob", "carol"].iter().enumerate() {
            fx.feed(rec(&format!("j{i}"), "JOIN", who, "#lab", "", json!({})));
        }
        fx.feed(rec("j9", "JOIN", "bob", "#side", "", json!({})));
        // Nobody subscribed yet: nothing is queued.
        fx.feed(fresh(rec(
            "m0",
            "PRIVMSG",
            "bob",
            "alice",
            "early",
            json!({}),
        )));
        assert!(queued(&fx).is_empty());

        let a1 = sub(&fx, "alice", 1);
        let a2 = sub(&fx, "Alice", 2);
        let b1 = sub(&fx, "bob", 1);

        // A DM reaches every subscription of the other side, once (as a mention)
        // when it also mentions them.
        let dm = fresh(rec("m1", "PRIVMSG", "bob", "alice", "hi @alice", json!({})));
        assert_eq!(fx.feed(dm.clone()), Applied::Message);
        assert_eq!(fx.feed(dm), Applied::Duplicate);
        // Mentions in a channel; the actor and people without subscriptions are skipped.
        fx.feed(fresh(rec(
            "m2",
            "PRIVMSG",
            "bob",
            "#lab",
            "@alice @carol @bob look",
            json!({}),
        )));
        // A plain message, a stale one, a NOTICE, a note to self, and a mention
        // where alice cannot read the channel: none of these push.
        fx.feed(fresh(rec(
            "m3",
            "PRIVMSG",
            "bob",
            "#lab",
            "no mention here",
            json!({}),
        )));
        let mut stale = rec("m4", "PRIVMSG", "bob", "alice", "old news", json!({}));
        stale["ts"] = Value::from("2020-01-01T00:00:00.000Z");
        fx.feed(stale);
        let mut future = rec(
            "m4b",
            "PRIVMSG",
            "bob",
            "alice",
            "from the future",
            json!({}),
        );
        future["ts"] = Value::from(clock::format_ts(now_ms() + 2 * FRESH_MS));
        fx.feed(future);
        fx.feed(fresh(rec(
            "m5",
            "NOTICE",
            "bob",
            "alice",
            "@alice notice",
            json!({}),
        )));
        fx.feed(fresh(rec(
            "m6",
            "PRIVMSG",
            "alice",
            "alice",
            "@alice memo",
            json!({}),
        )));
        fx.feed(fresh(rec(
            "m7",
            "PRIVMSG",
            "bob",
            "#side",
            "@alice psst",
            json!({}),
        )));
        // Alice writes to bob: bob's one subscription.
        fx.feed(fresh(rec(
            "m8",
            "PRIVMSG",
            "alice",
            "bob",
            "hey",
            json!({}),
        )));
        // A thread reply pushes to the root author, who follows the thread.
        fx.feed(fresh(rec(
            "m9",
            "PRIVMSG",
            "alice",
            "#lab",
            "root",
            json!({}),
        )));
        fx.feed(fresh(rec(
            "m10",
            "PRIVMSG",
            "bob",
            "#lab",
            "reply",
            json!({"+draft/reply": "m9"}),
        )));

        assert_eq!(
            queued(&fx),
            [
                q(&a1, KIND_MENTION, "m1"),
                q(&a2, KIND_MENTION, "m1"),
                q(&a1, KIND_MENTION, "m2"),
                q(&a2, KIND_MENTION, "m2"),
                q(&b1, KIND_DM, "m8"),
                q(&a1, KIND_REPLY, "m10"),
                q(&a2, KIND_REPLY, "m10"),
            ]
        );
        let conn = fx.state.db.lock().unwrap();
        let root: Option<String> = conn
            .query_row(
                "SELECT root FROM push_outbox WHERE msgid = 'm10' LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(root.as_deref(), Some("m9"));
        let jobs = due_jobs(&conn, now_ms(), BATCH, false).unwrap();
        let reply = jobs
            .iter()
            .filter_map(|j| j.payload.clone())
            .find(|p| p["kind"] == "reply");
        let reply = reply.expect("a reply job");
        assert_eq!(
            (reply["msgid"].as_str(), reply["root"].as_str()),
            (Some("m10"), Some("m9"))
        );
        let dm = jobs[0].payload.clone().unwrap();
        assert!(dm.get("root").is_none(), "only replies carry a root");
    }

    #[test]
    fn alert_rule_order() {
        let base = AlertInput {
            mention: false,
            reply: false,
            broadcast: false,
            follows: false,
            notify_threads: true,
            dm: false,
            level: "mentions",
        };
        let k = |i: AlertInput<'_>| alert_kind(&i);
        assert_eq!(k(base), None, "top-level at level mentions");
        assert_eq!(
            k(AlertInput {
                level: "all",
                ..base
            }),
            Some(KIND_MESSAGE)
        );
        assert_eq!(
            k(AlertInput {
                mention: true,
                ..base
            }),
            Some(KIND_MENTION)
        );
        assert_eq!(
            k(AlertInput {
                mention: true,
                reply: true,
                follows: true,
                ..base
            }),
            Some(KIND_MENTION),
            "mentions beat replies"
        );
        let reply = AlertInput {
            reply: true,
            ..base
        };
        assert_eq!(
            k(AlertInput {
                follows: true,
                ..reply
            }),
            Some(KIND_REPLY)
        );
        assert_eq!(
            k(AlertInput {
                level: "all",
                ..reply
            }),
            None,
            "unfollowed replies never alert via all"
        );
        assert_eq!(
            k(AlertInput {
                follows: true,
                notify_threads: false,
                level: "all",
                ..reply
            }),
            None,
            "notify_threads off silences followed replies"
        );
        let dm = AlertInput { dm: true, ..base };
        assert_eq!(k(dm), Some(KIND_DM));
        assert_eq!(
            k(AlertInput {
                reply: true,
                follows: true,
                ..dm
            }),
            Some(KIND_REPLY)
        );
        assert_eq!(
            k(AlertInput {
                reply: true,
                follows: true,
                notify_threads: false,
                ..dm
            }),
            Some(KIND_DM),
            "a followed 1:1 DM thread still alerts as a DM"
        );
        assert_eq!(
            k(AlertInput { reply: true, ..dm }),
            None,
            "an unfollowed DM thread is quiet"
        );
        assert_eq!(
            k(AlertInput {
                reply: true,
                mention: true,
                ..dm
            }),
            Some(KIND_MENTION)
        );
        // Also sent to the conversation: alerts like a top-level message, once.
        let wide = AlertInput {
            broadcast: true,
            ..reply
        };
        assert_eq!(k(wide), None, "at level mentions");
        assert_eq!(
            k(AlertInput {
                level: "all",
                ..wide
            }),
            Some(KIND_MESSAGE)
        );
        assert_eq!(
            k(AlertInput {
                level: "all",
                follows: true,
                ..wide
            }),
            Some(KIND_REPLY)
        );
        assert_eq!(
            k(AlertInput {
                level: "all",
                mention: true,
                ..wide
            }),
            Some(KIND_MENTION)
        );
        assert_eq!(
            k(AlertInput {
                broadcast: true,
                ..AlertInput { reply: true, ..dm }
            }),
            Some(KIND_DM)
        );
    }

    #[test]
    fn levels_threads_and_keywords_queue() {
        use crate::prefs::{put_prefs, set_level, Prefs};
        let fx = Fx::new();
        for (i, who) in ["alice", "bob", "carol", "dave"].iter().enumerate() {
            fx.feed(rec(&format!("j{i}"), "JOIN", who, "#lab", "", json!({})));
        }
        // A group DM is a `#gdm-` channel.
        for (i, who) in ["alice", "bob", "carol"].iter().enumerate() {
            fx.feed(rec(
                &format!("g{i}"),
                "JOIN",
                who,
                "#gdm-trio",
                "",
                json!({}),
            ));
        }
        let a1 = sub(&fx, "alice", 1);
        let b1 = sub(&fx, "bob", 1);
        let c1 = sub(&fx, "carol", 1);
        {
            let conn = fx.state.db.lock().unwrap();
            // alice: everything in #lab by override; carol: keywords, no
            // thread alerts; bob: all channels by default.
            set_level(&conn, "alice", &Conv::channel("#lab"), "all").unwrap();
            put_prefs(
                &conn,
                "carol",
                &Prefs {
                    keywords: vec!["release train".into()],
                    notify_threads: false,
                    ..Prefs::default()
                },
            )
            .unwrap();
            put_prefs(
                &conn,
                "bob",
                &Prefs {
                    notify_level: "all".into(),
                    ..Prefs::default()
                },
            )
            .unwrap();
            // bob turns the group DM down to mentions.
            set_level(&conn, "bob", &Conv::channel("#gdm-trio"), "mentions").unwrap();
        }
        // dave (no subscription) posts in #lab: alice (override) and bob
        // (notify_level all) get `message`; carol's keyword matches.
        fx.feed(fresh(rec(
            "m1",
            "PRIVMSG",
            "dave",
            "#lab",
            "The Release Train leaves",
            json!({}),
        )));
        // A reply in m1's thread: dave follows (author, no subscription);
        // nobody else does, so level `all` does not reach them and carol's
        // keyword needs a followed thread.
        fx.feed(fresh(rec(
            "m2",
            "PRIVMSG",
            "bob",
            "#lab",
            "release train?",
            json!({"+draft/reply": "m1"}),
        )));
        // carol follows m1 explicitly, but has notify_threads off: her
        // keyword still counts as a mention in a followed thread.
        {
            let conn = fx.state.db.lock().unwrap();
            crate::threads::set_follow(&conn, "carol", "m1", true)
                .unwrap()
                .unwrap();
        }
        fx.feed(fresh(rec(
            "m3",
            "PRIVMSG",
            "dave",
            "#lab",
            "release train now",
            json!({"+draft/reply": "m1"}),
        )));
        // bob replied (m2), so he follows and gets `reply`; alice does not.
        // A group DM top-level message: carol (group DMs default to all),
        // not bob (override mentions), never the sender.
        fx.feed(fresh(rec(
            "m5",
            "PRIVMSG",
            "alice",
            "#gdm-trio",
            "lunch?",
            json!({}),
        )));
        // A reply in the group DM thread from carol: alice follows (root
        // author) and gets `reply`; bob does not follow and stays quiet.
        fx.feed(fresh(rec(
            "m6",
            "PRIVMSG",
            "carol",
            "#gdm-trio",
            "sure",
            json!({"+draft/reply": "m5"}),
        )));
        // A mention in the group DM reaches bob despite his override.
        fx.feed(fresh(rec(
            "m7",
            "PRIVMSG",
            "carol",
            "#gdm-trio",
            "@bob you too",
            json!({}),
        )));
        assert_eq!(
            queued(&fx),
            [
                q(&a1, KIND_MESSAGE, "m1"),
                q(&b1, KIND_MESSAGE, "m1"),
                q(&c1, KIND_MENTION, "m1"),
                q(&b1, KIND_REPLY, "m3"),
                q(&c1, KIND_MENTION, "m3"),
                q(&c1, KIND_MESSAGE, "m5"),
                q(&a1, KIND_REPLY, "m6"),
                q(&a1, KIND_MESSAGE, "m7"),
                q(&b1, KIND_MENTION, "m7"),
            ]
        );
    }

    #[test]
    fn unfollowed_dm_threads_are_quiet() {
        let fx = Fx::new();
        let a1 = sub(&fx, "alice", 1);
        fx.feed(fresh(rec(
            "d1",
            "PRIVMSG",
            "alice",
            "bob",
            "plan",
            json!({}),
        )));
        fx.feed(fresh(rec(
            "d2",
            "PRIVMSG",
            "bob",
            "alice",
            "re",
            json!({"+draft/reply": "d1"}),
        )));
        {
            let conn = fx.state.db.lock().unwrap();
            crate::threads::set_follow(&conn, "alice", "d1", false)
                .unwrap()
                .unwrap();
        }
        fx.feed(fresh(rec(
            "d3",
            "PRIVMSG",
            "bob",
            "alice",
            "re 2",
            json!({"+draft/reply": "d1"}),
        )));
        fx.feed(fresh(rec(
            "d4",
            "PRIVMSG",
            "bob",
            "alice",
            "@alice ping",
            json!({"+draft/reply": "d1"}),
        )));
        fx.feed(fresh(rec(
            "d5",
            "PRIVMSG",
            "bob",
            "alice",
            "new topic",
            json!({}),
        )));
        // Replying again re-follows.
        fx.feed(fresh(rec(
            "d6",
            "PRIVMSG",
            "alice",
            "bob",
            "ok",
            json!({"+draft/reply": "d1"}),
        )));
        fx.feed(fresh(rec(
            "d7",
            "PRIVMSG",
            "bob",
            "alice",
            "great",
            json!({"+draft/reply": "d1"}),
        )));
        assert_eq!(
            queued(&fx),
            [
                q(&a1, KIND_REPLY, "d2"),
                q(&a1, KIND_MENTION, "d4"),
                q(&a1, KIND_DM, "d5"),
                q(&a1, KIND_REPLY, "d7"),
            ]
        );
    }

    #[test]
    fn broadcasts_and_here_queue_like_mentions() {
        let fx = Fx::new();
        for (i, who) in ["alice", "bob", "carol"].iter().enumerate() {
            fx.feed(rec(&format!("j{i}"), "JOIN", who, "#lab", "", json!({})));
        }
        let a1 = sub(&fx, "alice", 1);
        let b1 = sub(&fx, "bob", 1);
        // carol is subscribed but not in #side.
        let c1 = sub(&fx, "carol", 1);
        fx.feed(rec("j9", "JOIN", "bob", "#side", "", json!({})));
        fx.feed(fresh(rec(
            "m1",
            "PRIVMSG",
            "bob",
            "#lab",
            "@channel deploy",
            json!({}),
        )));
        fx.feed(fresh(rec(
            "m2",
            "PRIVMSG",
            "alice",
            "#lab",
            "@here standup",
            json!({}),
        )));
        fx.feed(fresh(rec(
            "m3",
            "PRIVMSG",
            "bob",
            "#side",
            "@everyone hi",
            json!({}),
        )));
        // A NOTICE never broadcasts.
        fx.feed(fresh(rec(
            "m4",
            "NOTICE",
            "bob",
            "#lab",
            "@channel",
            json!({}),
        )));
        assert_eq!(
            queued(&fx),
            [
                q(&a1, KIND_MENTION, "m1"),
                q(&c1, KIND_MENTION, "m1"),
                q(&b1, KIND_MENTION, "m2"),
                q(&c1, KIND_MENTION, "m2"),
            ]
        );
    }

    #[test]
    fn suppressed_honors_mutes_and_dnd() {
        use crate::prefs::{put_prefs, set_mute, Prefs};
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        let now = parse_ts("2026-12-29T12:00:00Z").unwrap();
        let lab = Conv::channel("#lab");
        let dm = Conv::dm("alice", "bob");
        let s = |who: &str, conv: &Conv, mention: bool, at: i64| {
            suppressed_at(&conn, who, conv, mention, at).unwrap()
        };
        assert!(!s("alice", &lab, false, now));
        assert!(!s("alice", &lab, true, now));

        // A plain mute holds back everything in that conversation only.
        set_mute(&conn, "alice", &lab, false).unwrap();
        assert!(s("alice", &lab, false, now));
        assert!(s("alice", &lab, true, now), "mentions too by default");
        assert!(!s("alice", &dm, false, now));
        assert!(!s("bob", &lab, true, now), "bob is unaffected");
        // mute_mentions lets mention-like kinds through.
        set_mute(&conn, "alice", &lab, true).unwrap();
        assert!(s("alice", &lab, false, now));
        assert!(!s("alice", &lab, true, now));

        // Do-not-disturb holds back everything while it lasts, mentions included.
        let mut p = Prefs {
            dnd_until: Some(clock::format_ts(now + 60_000)),
            ..Prefs::default()
        };
        put_prefs(&conn, "Alice", &p).unwrap();
        assert!(s("alice", &dm, true, now));
        assert!(s("alice", &dm, false, now));
        assert!(!s("alice", &dm, true, now + 60_000), "over at dnd_until");
        assert!(!s("bob", &dm, true, now));
        // Quiet hours 11:00..13:00 UTC.
        p.dnd_until = None;
        p.quiet_start = Some("11:00".into());
        p.quiet_end = Some("13:00".into());
        put_prefs(&conn, "alice", &p).unwrap();
        assert!(s("alice", &dm, true, now));
        assert!(!s("alice", &dm, true, now + 2 * 3_600_000));
        // desktop_mode = none.
        let p = Prefs {
            desktop_mode: "none".into(),
            ..Prefs::default()
        };
        put_prefs(&conn, "alice", &p).unwrap();
        assert!(s("alice", &dm, true, now));
    }

    #[test]
    fn mutes_and_dnd_hold_back_queued_pushes() {
        let fx = Fx::new();
        for (i, who) in ["alice", "bob", "carol"].iter().enumerate() {
            fx.feed(rec(&format!("j{i}"), "JOIN", who, "#lab", "", json!({})));
        }
        let a1 = sub(&fx, "alice", 1);
        let c1 = sub(&fx, "carol", 1);
        {
            let conn = fx.state.db.lock().unwrap();
            crate::prefs::set_mute(&conn, "alice", &Conv::channel("#lab"), false).unwrap();
        }
        // Muted: neither a mention nor a broadcast reaches alice; carol still gets both.
        fx.feed(fresh(rec(
            "m1",
            "PRIVMSG",
            "bob",
            "#lab",
            "@alice @carol look",
            json!({}),
        )));
        fx.feed(fresh(rec(
            "m2",
            "PRIVMSG",
            "bob",
            "#lab",
            "@here standup",
            json!({}),
        )));
        // A DM is another conversation: it still pushes.
        fx.feed(fresh(rec(
            "m3",
            "PRIVMSG",
            "bob",
            "alice",
            "psst",
            json!({}),
        )));
        {
            let conn = fx.state.db.lock().unwrap();
            crate::prefs::set_mute(&conn, "alice", &Conv::channel("#lab"), true).unwrap();
        }
        // mute_mentions: mentions and broadcasts get through.
        fx.feed(fresh(rec(
            "m4",
            "PRIVMSG",
            "bob",
            "#lab",
            "@alice again",
            json!({}),
        )));
        fx.feed(fresh(rec(
            "m5",
            "PRIVMSG",
            "bob",
            "#lab",
            "@channel deploy",
            json!({}),
        )));
        {
            let conn = fx.state.db.lock().unwrap();
            let p = crate::prefs::Prefs {
                dnd_until: Some(clock::format_ts(now_ms() + 3_600_000)),
                ..Default::default()
            };
            crate::prefs::put_prefs(&conn, "alice", &p).unwrap();
        }
        // Do-not-disturb: nothing for alice, not even a DM.
        fx.feed(fresh(rec(
            "m6",
            "PRIVMSG",
            "bob",
            "alice",
            "urgent?",
            json!({}),
        )));
        fx.feed(fresh(rec(
            "m7",
            "PRIVMSG",
            "bob",
            "#lab",
            "@alice @carol hello",
            json!({}),
        )));
        assert_eq!(
            queued(&fx),
            [
                q(&c1, KIND_MENTION, "m1"),
                q(&c1, KIND_MENTION, "m2"),
                q(&a1, KIND_DM, "m3"),
                q(&a1, KIND_MENTION, "m4"),
                q(&a1, KIND_MENTION, "m5"),
                q(&c1, KIND_MENTION, "m5"),
                q(&c1, KIND_MENTION, "m7"),
            ]
        );
    }

    #[test]
    fn jobs_carry_payloads_and_previews_are_opt_in() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        let a1 = sub(&fx, "alice", 1);
        fx.feed(fresh(rec(
            "m1",
            "PRIVMSG",
            "bob",
            "alice",
            "secret launch codes",
            json!({}),
        )));
        fx.feed(fresh(rec(
            "m2",
            "PRIVMSG",
            "bob",
            "#lab",
            "@alice \u{2}look\u{2}",
            json!({}),
        )));
        fx.feed(fresh(rec(
            "m3",
            "PRIVMSG",
            "bob",
            "#lab",
            "@alice oops",
            json!({}),
        )));
        fx.feed(rec(
            "x3",
            "TAGMSG",
            "bob",
            "#lab",
            "",
            json!({"+dsc/delete": "m3"}),
        ));

        let conn = fx.state.db.lock().unwrap();
        let now = now_ms();
        let jobs = due_jobs(&conn, now, BATCH, false).unwrap();
        assert_eq!(jobs.len(), 3);
        assert!(jobs.iter().all(|j| j.sub_id == a1 && j.attempts == 0));
        assert!(jobs[0]
            .endpoint
            .starts_with("https://push.example.com/alice/"));
        let p = jobs[0].payload.clone().unwrap();
        assert_eq!(p["v"], 1);
        assert_eq!(p["kind"], "dm");
        assert_eq!(
            p["conv"], "@bob",
            "the conversation as the recipient names it"
        );
        assert_eq!(p["from"], "bob");
        assert_eq!(p["msgid"], "m1");
        assert!(
            p.get("body").is_none(),
            "no message text without push_preview"
        );
        assert!(!p.to_string().contains("secret"));
        let p = jobs[1].payload.clone().unwrap();
        assert_eq!(
            (p["kind"].as_str(), p["conv"].as_str()),
            (Some("mention"), Some("#lab"))
        );
        assert!(
            jobs[2].payload.is_none(),
            "deleted before delivery: nothing to send"
        );

        let jobs = due_jobs(&conn, now, 1, true).unwrap();
        assert_eq!(jobs.len(), 1);
        assert_eq!(
            jobs[0].payload.as_ref().unwrap()["body"],
            "secret launch codes"
        );
        let jobs = due_jobs(&conn, now, BATCH, true).unwrap();
        assert_eq!(jobs[1].payload.as_ref().unwrap()["body"], "@alice look");

        // Too old to be worth sending: pruned.
        assert!(due_jobs(&conn, now + MAX_QUEUE_MS + 1, BATCH, false)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn encrypted_messages_never_carry_push_text() {
        let fx = Fx::new();
        let a1 = sub(&fx, "alice", 1);
        let envelope = format!("{}AAAAsecret", crate::e2ee::ENVELOPE_PREFIX);
        fx.feed(fresh(rec(
            "e1",
            "PRIVMSG",
            "bob",
            "alice",
            &envelope,
            json!({"+dsc/e2e": "1"}),
        )));
        fx.feed(fresh(rec(
            "p1",
            "PRIVMSG",
            "bob",
            "alice",
            "plain hello",
            json!({}),
        )));
        let conn = fx.state.db.lock().unwrap();
        // push_preview = true: still no text for the encrypted one.
        let jobs = due_jobs(&conn, now_ms(), BATCH, true).unwrap();
        assert_eq!(jobs.len(), 2, "a DM is still notified");
        assert!(jobs.iter().all(|j| j.sub_id == a1));
        let p = jobs[0].payload.clone().unwrap();
        assert_eq!(
            (p["kind"].as_str(), p["from"].as_str(), p["msgid"].as_str()),
            (Some("dm"), Some("bob"), Some("e1"))
        );
        assert!(p.get("body").is_none(), "{p}");
        assert_eq!(p["encrypted"], true);
        assert!(!p.to_string().contains("secret") && !p.to_string().contains("dsce1"));
        let p = jobs[1].payload.clone().unwrap();
        assert_eq!(p["body"], "plain hello");
        assert!(p.get("encrypted").is_none());
    }

    #[test]
    fn outcomes_update_the_outbox() {
        let fx = Fx::new();
        let a1 = sub(&fx, "alice", 1);
        let a2 = sub(&fx, "alice", 2);
        for i in 0..3 {
            fx.feed(fresh(rec(
                &format!("m{i}"),
                "PRIVMSG",
                "bob",
                "alice",
                "hi",
                json!({}),
            )));
        }
        let conn = fx.state.db.lock().unwrap();
        let now = now_ms();
        let jobs = due_jobs(&conn, now, BATCH, false).unwrap();
        assert_eq!(jobs.len(), 6);
        let (a1_job, a2_job) = (&jobs[0], &jobs[1]);
        assert_eq!(
            (a1_job.sub_id.as_str(), a2_job.sub_id.as_str()),
            (a1.as_str(), a2.as_str())
        );

        // Sent: that push is done.
        finish(&conn, a1_job.id, &a1, 0, Outcome::Sent, now).unwrap();
        assert_eq!(due_jobs(&conn, now, BATCH, false).unwrap().len(), 5);

        // Retry: backs off, then gives up after MAX_ATTEMPTS.
        let retry = &jobs[2];
        finish(&conn, retry.id, &retry.sub_id, 0, Outcome::Retry, now).unwrap();
        let due = due_jobs(&conn, now, BATCH, false).unwrap();
        assert!(
            due.iter().all(|j| j.id != retry.id),
            "not due during the backoff"
        );
        let later = due_jobs(&conn, now + RETRY_BASE_MS, BATCH, false).unwrap();
        let j = later.iter().find(|j| j.id == retry.id).unwrap();
        assert_eq!(j.attempts, 1);
        finish(
            &conn,
            retry.id,
            &retry.sub_id,
            MAX_ATTEMPTS - 1,
            Outcome::Retry,
            now,
        )
        .unwrap();
        let far = due_jobs(&conn, now + 10 * RETRY_BASE_MS, BATCH, false).unwrap();
        assert!(
            far.iter().all(|j| j.id != retry.id),
            "dropped after the last attempt"
        );

        // Gone (404/410): the subscription and everything queued for it go.
        finish(&conn, a2_job.id, &a2, 0, Outcome::Gone, now).unwrap();
        assert_eq!(list(&conn, "alice").unwrap().len(), 1);
        let left = due_jobs(&conn, now, BATCH, false).unwrap();
        assert_eq!(left.len(), 1, "only a1's push for m2 is left");
        assert_eq!(left[0].sub_id, a1);
    }

    #[tokio::test]
    async fn deliver_without_network() {
        let dir = tempfile::tempdir().unwrap();
        let push = test_push(dir.path(), false, false);
        let (_, public, auth) = ua_keys();
        let job = Job {
            id: 1,
            sub_id: "s".into(),
            attempts: 0,
            endpoint: "https://push.example.com/x".into(),
            p256dh: b64url(&public),
            auth: b64url(&auth),
            payload: None,
        };
        assert_eq!(push.deliver(&job).await, Outcome::Drop, "nothing to send");
        let with = |f: &dyn Fn(&mut Job)| {
            let mut j = job.clone();
            j.payload = Some(json!({"v": 1}));
            f(&mut j);
            j
        };
        let local = with(&|j| j.endpoint = "https://127.0.0.1/x".into());
        assert_eq!(
            push.deliver(&local).await,
            Outcome::Gone,
            "endpoint no longer allowed"
        );
        let bad_key = with(&|j| j.p256dh = "AAAA".into());
        assert_eq!(push.deliver(&bad_key).await, Outcome::Gone);
        let bad_b64 = with(&|j| j.auth = "!!".into());
        assert_eq!(push.deliver(&bad_b64).await, Outcome::Gone);
    }

    #[tokio::test]
    async fn routes_need_push_configured() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        for (method, uri) in [
            ("GET", "/v1/push/vapid-public-key"),
            ("POST", "/v1/push/subscribe"),
            (
                "DELETE",
                "/v1/push/subscribe/0123456789abcdef0123456789abcdef",
            ),
            ("GET", "/v1/push/subscriptions"),
        ] {
            let (s, b) = fx.send(method, uri, Some(&alice), None).await;
            assert_eq!(s, StatusCode::NOT_FOUND, "{method} {uri}");
            assert_eq!(b["error"], "push is not configured");
            assert_eq!(
                fx.send(method, uri, None, None).await.0,
                StatusCode::UNAUTHORIZED
            );
        }
    }

    #[tokio::test]
    async fn subscription_routes() {
        let dir = tempfile::tempdir().unwrap();
        let push = test_push(dir.path(), false, false);
        let fx = Fx::with_push(Arc::clone(&push));
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;

        let (s, b) = fx.get("/v1/push/vapid-public-key", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["public_key"], push.key.public_key_b64());
        assert_eq!(d(b["public_key"].as_str().unwrap()).len(), 65);
        assert_eq!(
            fx.get("/v1/push/vapid-public-key", None).await.0,
            StatusCode::UNAUTHORIZED
        );

        let (_, public, auth) = ua_keys();
        let body = |endpoint: &str| json!({"endpoint": endpoint, "p256dh": b64url(&public), "auth": b64url(&auth), "label": " Firefox on Android "});
        let (s, b) = fx
            .send(
                "POST",
                "/v1/push/subscribe",
                Some(&alice),
                Some(body("https://push.example.com/a")),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED, "{b}");
        let id = b["id"].as_str().unwrap().to_string();
        assert!(is_sub_id(&id));
        assert_eq!(b["label"], "Firefox on Android");
        assert_eq!(b["endpoint"], "https://push.example.com/a");
        assert!(
            b.get("p256dh").is_none() && b.get("auth").is_none(),
            "keys are not echoed"
        );

        // Bad input.
        let mut bad = vec![
            json!({}),
            body("http://push.example.com/a"),
            body("https://127.0.0.1/a"),
        ];
        let mut b2 = body("https://push.example.com/b");
        b2["p256dh"] = Value::from(b64url(&public[..33]));
        bad.push(b2);
        let mut b3 = body("https://push.example.com/b");
        b3["auth"] = Value::from("short");
        bad.push(b3);
        let mut b4 = body("https://push.example.com/b");
        b4["label"] = Value::from("x".repeat(MAX_LABEL_CHARS + 1));
        bad.push(b4);
        let mut b5 = body("https://push.example.com/b");
        b5["label"] = Value::from("tab\there");
        bad.push(b5);
        for v in bad {
            let (s, _) = fx
                .send("POST", "/v1/push/subscribe", Some(&alice), Some(v.clone()))
                .await;
            assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
        }
        let (s, _) = fx
            .request(
                "POST",
                "/v1/push/subscribe",
                Some(&alice),
                "{not json".into(),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);

        // Subscribing the same browser again updates it in place.
        let (s, b) = fx
            .send(
                "POST",
                "/v1/push/subscribe",
                Some(&alice),
                Some(body("https://push.example.com/a")),
            )
            .await;
        assert_eq!(
            (s, b["id"].as_str()),
            (StatusCode::CREATED, Some(id.as_str()))
        );
        let (_, l) = fx.get("/v1/push/subscriptions", Some(&alice)).await;
        assert_eq!(l["subscriptions"].as_array().unwrap().len(), 1);

        // Bob cannot delete it; a malformed id is a 400.
        let path = format!("/v1/push/subscribe/{id}");
        assert_eq!(
            fx.send("DELETE", &path, Some(&bob), None).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.send("DELETE", "/v1/push/subscribe/nope", Some(&alice), None)
                .await
                .0,
            StatusCode::BAD_REQUEST
        );

        // Bob signs in on the same browser: it moves to him.
        let (s, b) = fx
            .send(
                "POST",
                "/v1/push/subscribe",
                Some(&bob),
                Some(body("https://push.example.com/a")),
            )
            .await;
        assert_eq!(
            (s, b["id"].as_str()),
            (StatusCode::CREATED, Some(id.as_str()))
        );
        let (_, l) = fx.get("/v1/push/subscriptions", Some(&alice)).await;
        assert!(l["subscriptions"].as_array().unwrap().is_empty());
        assert_eq!(
            fx.send("DELETE", &path, Some(&alice), None).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.send("DELETE", &path, Some(&bob), None).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            fx.send("DELETE", &path, Some(&bob), None).await.0,
            StatusCode::NOT_FOUND
        );

        // The per-account cap.
        for i in 0..MAX_SUBSCRIPTIONS {
            let (s, _) = fx
                .send(
                    "POST",
                    "/v1/push/subscribe",
                    Some(&alice),
                    Some(body(&format!("https://push.example.com/c{i}"))),
                )
                .await;
            assert_eq!(s, StatusCode::CREATED);
        }
        let (s, b) = fx
            .send(
                "POST",
                "/v1/push/subscribe",
                Some(&alice),
                Some(body("https://push.example.com/full")),
            )
            .await;
        assert_eq!(s, StatusCode::CONFLICT);
        assert_eq!(b["error"], "too many push subscriptions");
        // Re-subscribing a browser alice already has still works when full.
        let (s, _) = fx
            .send(
                "POST",
                "/v1/push/subscribe",
                Some(&alice),
                Some(body("https://push.example.com/c0")),
            )
            .await;
        assert_eq!(s, StatusCode::CREATED);
        // Moving one of hers to a full account is refused too.
        for i in 0..MAX_SUBSCRIPTIONS {
            fx.send(
                "POST",
                "/v1/push/subscribe",
                Some(&bob),
                Some(body(&format!("https://push.example.com/b{i}"))),
            )
            .await;
        }
        let (s, _) = fx
            .send(
                "POST",
                "/v1/push/subscribe",
                Some(&bob),
                Some(body("https://push.example.com/c0")),
            )
            .await;
        assert_eq!(s, StatusCode::CONFLICT);
        let (_, l) = fx.get("/v1/push/subscriptions", Some(&alice)).await;
        assert_eq!(
            l["subscriptions"].as_array().unwrap().len() as i64,
            MAX_SUBSCRIPTIONS
        );
    }
}
