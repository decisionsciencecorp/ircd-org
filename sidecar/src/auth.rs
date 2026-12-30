//! Accounts, password checks, bearer sessions, login rate limiting, and IRC
//! session tickets.
//!
//! Sessions are keyed by the SHA-256 of the bearer token, so the raw token
//! exists only in the login response and in the client. With persistence on
//! (`persist_sessions`), each session is also written to the `sessions`
//! table (hash, account, expiry) and reloaded at startup, so a restart does
//! not sign anyone out. Without it, sessions live only in memory.
//!
//! Stored account passwords are either Argon2id PHC strings (`$argon2id$...`,
//! the format dsc-ircd writes) or legacy plaintext.
//!
//! Passwords, tokens, tickets, and the ticket secret are never logged.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use argon2::password_hash::{PasswordHash, PasswordVerifier};
use argon2::Argon2;
use rusqlite::Connection;
use serde::Deserialize;
use subtle::ConstantTimeEq;

/// Failed logins allowed per account name inside [`FAIL_WINDOW`].
pub const MAX_FAILURES_PER_NAME: u32 = 5;
/// Failed logins allowed across all names inside [`FAIL_WINDOW`].
pub const MAX_FAILURES_GLOBAL: u32 = 100;
/// Rate-limit window for failed logins.
pub const FAIL_WINDOW: Duration = Duration::from_secs(60);
/// Upper bound on live sessions held in memory.
pub const MAX_SESSIONS: usize = 10_000;
/// Upper bound on per-name failure counters before pruning.
const MAX_FAILURE_KEYS: usize = 10_000;

/// Session ticket format version (ircd `docs/protocol.md`, "Session tickets").
pub const TICKET_PREFIX: &str = "dsc-t1";
/// Shortest secret the daemon accepts, in bytes.
pub const MIN_SECRET_LEN: usize = 32;

/// Seconds since the Unix epoch, from the system clock.
pub fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// No `Debug`: holds a password.
#[derive(Clone, Deserialize)]
struct AccountEntry {
    name: String,
    password: String,
}

#[derive(Default, Deserialize)]
struct AccountsFile {
    #[serde(default)]
    accounts: Vec<AccountEntry>,
}

/// Login accounts, read from a TOML file shaped like dsc-ircd's `[[accounts]]`.
#[derive(Clone, Default)]
pub struct Accounts {
    entries: Vec<AccountEntry>,
}

impl Accounts {
    /// Parse `[[accounts]]` entries. Every other key in the file is ignored,
    /// so the dsc-ircd config itself is a valid accounts file.
    ///
    /// A `password` starting with `$argon2id$` is an Argon2id PHC string and
    /// must parse as one, or loading fails (naming the account, never the
    /// value). Anything else is a legacy plaintext password.
    pub fn from_toml(text: &str) -> Result<Self> {
        let file: AccountsFile = toml::from_str(text).context("parse accounts file")?;
        let entries: Vec<AccountEntry> = file
            .accounts
            .into_iter()
            .filter(|a| !a.name.is_empty() && !a.password.is_empty())
            .collect();
        for entry in &entries {
            if is_argon2id(&entry.password) {
                if parse_argon2id(&entry.password).is_none() {
                    bail!(
                        "account {:?}: password looks like an Argon2id hash but is not a valid Argon2id PHC string",
                        entry.name
                    );
                }
            } else if entry.password.starts_with("$argon2") {
                tracing::warn!(
                    account = %entry.name,
                    "password looks like a non-Argon2id hash; only $argon2id$ is hashed, so it is compared as plaintext"
                );
            }
        }
        Ok(Self { entries })
    }

    /// Read an accounts file. Warns when it is readable by group or others.
    pub fn load(path: &Path) -> Result<Self> {
        use std::os::unix::fs::PermissionsExt;
        let text = std::fs::read_to_string(path)
            .with_context(|| format!("read accounts file {}", path.display()))?;
        if let Ok(meta) = std::fs::metadata(path) {
            if meta.permissions().mode() & 0o077 != 0 {
                tracing::warn!(
                    path = %path.display(),
                    "accounts file is group/world accessible; chmod 600 it"
                );
            }
        }
        Self::from_toml(&text)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Configured account names, sorted case-insensitively, without repeats.
    pub fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = self.entries.iter().map(|e| e.name.clone()).collect();
        names.sort_by_key(|n| n.to_ascii_lowercase());
        names.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
        names
    }

    /// Check a name and password. Names compare ASCII case-insensitively, as in
    /// dsc-ircd SASL. Returns the account name as configured.
    ///
    /// Stored passwords come in two forms:
    /// - an Argon2id PHC string (`$argon2id$...`), checked with Argon2id using
    ///   the parameters and salt in the string;
    /// - anything else, a legacy plaintext password, compared in constant time.
    ///
    /// Every plaintext entry is compared so that work does not depend on which
    /// account matched. Argon2id is slow on purpose, so it runs only for
    /// entries whose name matches; when no hashed entry matches the name but
    /// the file has hashed entries, one throwaway Argon2id check runs against
    /// a configured hash so an unknown name costs about the same as a known one.
    pub fn verify(&self, name: &str, password: &str) -> Option<String> {
        let mut found = None;
        let mut ran_argon2 = false;
        let mut any_hash: Option<&str> = None;
        for entry in &self.entries {
            let name_ok = entry.name.eq_ignore_ascii_case(name);
            let pw_ok = if is_argon2id(&entry.password) {
                any_hash.get_or_insert(entry.password.as_str());
                if name_ok {
                    ran_argon2 = true;
                    argon2id_matches(&entry.password, password)
                } else {
                    false
                }
            } else {
                ct_eq_bytes(entry.password.as_bytes(), password.as_bytes())
            };
            if name_ok && pw_ok && found.is_none() {
                found = Some(entry.name.clone());
            }
        }
        if !ran_argon2 {
            if let Some(hash) = any_hash {
                // Result discarded: this only evens out the timing.
                let _ = argon2id_matches(hash, password);
            }
        }
        found
    }
}

/// Prefix of an Argon2id PHC string, the hashed form dsc-ircd stores.
pub const ARGON2ID_PREFIX: &str = "$argon2id$";

/// Whether a stored password is an Argon2id PHC string.
fn is_argon2id(stored: &str) -> bool {
    stored.starts_with(ARGON2ID_PREFIX)
}

/// Parse an Argon2id PHC string, checking the algorithm and parameters.
fn parse_argon2id(phc: &str) -> Option<PasswordHash<'_>> {
    let parsed = PasswordHash::new(phc).ok()?;
    if parsed.algorithm.as_str() != "argon2id" || parsed.hash.is_none() {
        return None;
    }
    argon2::Params::try_from(&parsed).ok()?;
    Some(parsed)
}

/// Check `password` against an Argon2id PHC string. A string that does not
/// parse never matches (the loader already refuses those). The final compare
/// inside the argon2 crate is constant time.
fn argon2id_matches(phc: &str, password: &str) -> bool {
    match parse_argon2id(phc) {
        Some(parsed) => Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok(),
        None => false,
    }
}

/// Constant-time equality that does not short-circuit on a length mismatch.
pub fn ct_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    let n = a.len().max(b.len());
    let mut pa = vec![0u8; n];
    let mut pb = vec![0u8; n];
    pa[..a.len()].copy_from_slice(a);
    pb[..b.len()].copy_from_slice(b);
    let len_eq = (a.len() as u64).ct_eq(&(b.len() as u64));
    bool::from(pa.as_slice().ct_eq(pb.as_slice()) & len_eq)
}

/// A fresh random 32-byte token, hex encoded.
pub fn new_token() -> Result<String> {
    let mut buf = [0u8; 32];
    getrandom::fill(&mut buf).map_err(|e| anyhow::anyhow!("random token: {e}"))?;
    Ok(hex(&buf))
}

/// The stored form of a bearer token: hex SHA-256 of its text. Tokens are
/// 256 random bits, so a plain hash is enough; the raw token is never kept.
pub fn token_hash(token: &str) -> String {
    hex(ring::digest::digest(&ring::digest::SHA256, token.as_bytes()).as_ref())
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 0x0f) as usize] as char);
    }
    out
}

// ------------------------------------------------------------------ tickets

/// The HMAC key shared with dsc-ircd (`[org] session_secret_file`) and the
/// optional revocation nonce next to it. Mints `dsc-t1` tickets; checking
/// them is the daemon's job. No `Debug`: holds the secret.
pub struct TicketKey {
    key: ring::hmac::Key,
    nonce: Option<String>,
}

/// `<secret>.nonce`, the daemon's revocation nonce file.
pub fn nonce_path(secret: &Path) -> PathBuf {
    let mut p = secret.as_os_str().to_owned();
    p.push(".nonce");
    PathBuf::from(p)
}

/// Refuse anything but a regular file with no group or other bits, like the
/// daemon does. Never chmods.
fn check_private_file(path: &Path, what: &str) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let meta =
        std::fs::metadata(path).with_context(|| format!("{what} {}", path.display()))?;
    if !meta.is_file() {
        bail!("{what} {} is not a regular file", path.display());
    }
    if meta.permissions().mode() & 0o077 != 0 {
        bail!(
            "{what} {} is group/world accessible; chmod 600 it",
            path.display()
        );
    }
    Ok(())
}

impl TicketKey {
    /// A key from the secret's exact bytes and an optional nonce (already
    /// trimmed). The secret must hold at least [`MIN_SECRET_LEN`] bytes.
    pub fn new(secret: &[u8], nonce: Option<&str>) -> Result<Self> {
        if secret.len() < MIN_SECRET_LEN {
            bail!("session secret must hold at least {MIN_SECRET_LEN} bytes");
        }
        if nonce.is_some_and(str::is_empty) {
            bail!("session secret nonce is empty");
        }
        Ok(Self {
            key: ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret),
            nonce: nonce.map(String::from),
        })
    }

    /// Read the secret file (exact bytes, no trimming) and, when it exists,
    /// `<secret>.nonce` (trimmed). Both must be `0600` regular files, read
    /// the same way the daemon reads them at its startup.
    pub fn load(path: &Path) -> Result<Self> {
        check_private_file(path, "session secret")?;
        let secret = std::fs::read(path)
            .with_context(|| format!("read session secret {}", path.display()))?;
        let npath = nonce_path(path);
        let nonce = match std::fs::symlink_metadata(&npath) {
            Ok(_) => {
                check_private_file(&npath, "session secret nonce")?;
                let text = std::fs::read_to_string(&npath)
                    .with_context(|| format!("read nonce {}", npath.display()))?;
                let trimmed = text.trim().to_string();
                if trimmed.is_empty() {
                    bail!("session secret nonce {} is empty", npath.display());
                }
                Some(trimmed)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => {
                return Err(e).with_context(|| format!("stat nonce {}", npath.display()))
            }
        };
        Self::new(&secret, nonce.as_deref())
    }

    /// Hex HMAC-SHA256 over `account 0x00 exp` (plus `0x00 nonce` when a
    /// nonce is set).
    pub fn sign(&self, account: &str, exp_unix: u64) -> String {
        let exp = exp_unix.to_string();
        let mut msg = Vec::with_capacity(account.len() + exp.len() + 2);
        msg.extend_from_slice(account.as_bytes());
        msg.push(0);
        msg.extend_from_slice(exp.as_bytes());
        if let Some(n) = &self.nonce {
            msg.push(0);
            msg.extend_from_slice(n.as_bytes());
        }
        hex(ring::hmac::sign(&self.key, &msg).as_ref())
    }

    /// `dsc-t1.<account>.<exp_unix>.<sig>`, or `None` when the account
    /// cannot appear in a ticket (empty, or holds `.`, whitespace, or
    /// control characters).
    pub fn mint(&self, account: &str, exp_unix: u64) -> Option<String> {
        if account.is_empty()
            || account
                .chars()
                .any(|c| c == '.' || c.is_whitespace() || c.is_control())
        {
            return None;
        }
        Some(format!(
            "{TICKET_PREFIX}.{account}.{exp_unix}.{}",
            self.sign(account, exp_unix)
        ))
    }
}

// ------------------------------------------------------------------ sessions

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoginError {
    /// Too many recent failures for this name or overall.
    RateLimited,
    /// Wrong name or password.
    Invalid,
    /// Session table is full of live sessions.
    Full,
    /// The OS random source failed.
    Random,
}

#[derive(Debug, Clone)]
pub struct Issued {
    pub token: String,
    pub account: String,
    pub expires_in: u64,
    /// Expiry, Unix seconds.
    pub expires_at: u64,
}

/// A live session found by [`Sessions::lookup`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Live {
    pub account: String,
    /// Expiry, Unix seconds (after any renewal by this lookup).
    pub expires_at: u64,
}

#[derive(Debug, Clone, Copy)]
struct Failures {
    since: u64,
    count: u32,
}

impl Failures {
    fn new(now: u64) -> Self {
        Self {
            since: now,
            count: 0,
        }
    }

    fn current(&mut self, now: u64) -> u32 {
        if now.saturating_sub(self.since) >= FAIL_WINDOW.as_secs() {
            self.since = now;
            self.count = 0;
        }
        self.count
    }
}

#[derive(Debug, Clone)]
struct Session {
    account: String,
    /// Unix seconds.
    expires: u64,
    /// Lifetime granted at login; also the renewal step.
    ttl: u64,
}

struct Inner {
    /// Keyed by [`token_hash`].
    tokens: HashMap<String, Session>,
    failures: HashMap<String, Failures>,
    global: Failures,
}

/// Bearer sessions with TTL plus failed-login rate limiting. Active sessions
/// slide: once less than half the lifetime is left, a successful lookup
/// extends it by a full lifetime. No `Debug`.
pub struct Sessions {
    ttl: Duration,
    remember_ttl: Duration,
    inner: Mutex<Inner>,
    /// Persistence (`persist_sessions`): the `sessions` table.
    db: Option<Mutex<Connection>>,
}

impl Sessions {
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            remember_ttl: ttl,
            inner: Mutex::new(Inner {
                tokens: HashMap::new(),
                failures: HashMap::new(),
                global: Failures::new(0),
            }),
            db: None,
        }
    }

    /// Lifetime for "Stay signed in" logins (`remember: true`). Never
    /// shorter than the normal lifetime.
    pub fn with_remember_ttl(mut self, ttl: Duration) -> Self {
        self.remember_ttl = ttl.max(self.ttl);
        self
    }

    /// Keep sessions in the `sessions` table of `conn` (token hashes only),
    /// loading the live ones and dropping expired rows.
    pub fn with_store(mut self, conn: Connection, now: u64) -> Result<Self> {
        crate::store::sessions_prune(&conn, now)?;
        let rows = crate::store::sessions_load(&conn, now, MAX_SESSIONS)?;
        {
            let mut inner = self.lock();
            for row in rows {
                inner.tokens.insert(
                    row.token_hash,
                    Session {
                        account: row.account,
                        expires: row.expires_at,
                        ttl: row.ttl_secs.max(1),
                    },
                );
            }
        }
        self.db = Some(Mutex::new(conn));
        Ok(self)
    }

    /// Whether sessions are written to the database.
    pub fn persistent(&self) -> bool {
        self.db.is_some()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Run `f` on the session database, if any. Failures are logged and
    /// otherwise ignored: the in-memory table stays authoritative until the
    /// next restart.
    fn persist(&self, what: &'static str, f: impl FnOnce(&Connection) -> Result<()>) {
        let Some(db) = &self.db else { return };
        let conn = db.lock().unwrap_or_else(|e| e.into_inner());
        if let Err(e) = f(&conn) {
            tracing::error!(error = %e, what, "session store write failed");
        }
    }

    /// Check credentials and issue a token. `remember` asks for the longer
    /// "Stay signed in" lifetime. `now` is Unix seconds.
    pub fn login(
        &self,
        accounts: &Accounts,
        name: &str,
        password: &str,
        remember: bool,
        now: u64,
    ) -> Result<Issued, LoginError> {
        let key = name.to_ascii_lowercase();
        {
            let mut inner = self.lock();
            if inner.global.current(now) >= MAX_FAILURES_GLOBAL {
                return Err(LoginError::RateLimited);
            }
            if let Some(f) = inner.failures.get_mut(&key) {
                if f.current(now) >= MAX_FAILURES_PER_NAME {
                    return Err(LoginError::RateLimited);
                }
            }
        }
        let Some(account) = accounts.verify(name, password) else {
            let mut inner = self.lock();
            inner.global.current(now);
            inner.global.count += 1;
            if inner.failures.len() >= MAX_FAILURE_KEYS {
                let window = FAIL_WINDOW.as_secs();
                inner
                    .failures
                    .retain(|_, f| now.saturating_sub(f.since) < window);
            }
            if inner.failures.len() < MAX_FAILURE_KEYS || inner.failures.contains_key(&key) {
                let f = inner
                    .failures
                    .entry(key)
                    .or_insert_with(|| Failures::new(now));
                f.current(now);
                f.count += 1;
            }
            return Err(LoginError::Invalid);
        };
        let token = new_token().map_err(|_| LoginError::Random)?;
        let hash = token_hash(&token);
        let lifetime = if remember {
            self.remember_ttl
        } else {
            self.ttl
        };
        let ttl = lifetime.as_secs().max(1);
        let expires = now.saturating_add(ttl);
        {
            let mut inner = self.lock();
            inner.failures.remove(&key);
            if inner.tokens.len() >= MAX_SESSIONS {
                inner.tokens.retain(|_, s| s.expires > now);
                if inner.tokens.len() >= MAX_SESSIONS {
                    return Err(LoginError::Full);
                }
            }
            inner.tokens.insert(
                hash.clone(),
                Session {
                    account: account.clone(),
                    expires,
                    ttl,
                },
            );
        }
        self.persist("insert", |c| {
            crate::store::sessions_prune(c, now)?;
            crate::store::session_insert(c, &hash, &account, expires, ttl, now)
        });
        Ok(Issued {
            token,
            account,
            expires_in: ttl,
            expires_at: expires,
        })
    }

    /// The live session for a raw token, renewing it when past half its
    /// lifetime. Expired sessions are removed.
    pub fn lookup(&self, token: &str, now: u64) -> Option<Live> {
        let hash = token_hash(token);
        let mut renewed = None;
        let live = {
            let mut inner = self.lock();
            let session = inner.tokens.get_mut(&hash)?;
            if session.expires > now {
                if session.expires - now < session.ttl / 2 {
                    session.expires = now.saturating_add(session.ttl);
                    renewed = Some(session.expires);
                }
                Some(Live {
                    account: session.account.clone(),
                    expires_at: session.expires,
                })
            } else {
                inner.tokens.remove(&hash);
                None
            }
        };
        match (&live, renewed) {
            (Some(_), Some(exp)) => {
                self.persist("renew", |c| crate::store::session_touch(c, &hash, exp))
            }
            (None, _) => self.persist("expire", |c| crate::store::session_delete(c, &hash)),
            _ => {}
        }
        live
    }

    /// Account for a live token.
    pub fn check(&self, token: &str, now: u64) -> Option<String> {
        self.lookup(token, now).map(|l| l.account)
    }

    /// Revoke a token at once, in memory and in the store. Returns whether
    /// it existed.
    pub fn revoke(&self, token: &str) -> bool {
        let hash = token_hash(token);
        let existed = self.lock().tokens.remove(&hash).is_some();
        self.persist("revoke", |c| crate::store::session_delete(c, &hash));
        existed
    }

    /// Number of stored sessions, live or not yet pruned.
    pub fn len(&self) -> usize {
        self.lock().tokens.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILE: &str = r#"
[server]
name = "ircd.test"

[[listen]]
bind = "127.0.0.1:6667"

[[accounts]]
name = "Alice"
password = "alice-pass"

[[accounts]]
name = "bob"
password = "bob-pass"

[[accounts]]
name = ""
password = "x"
"#;

    /// A made-up secret for tests only (41 bytes). Not used anywhere else.
    const TEST_SECRET: &[u8] = b"test-only-session-secret-0123456789abcdef";

    fn accounts() -> Accounts {
        Accounts::from_toml(FILE).unwrap()
    }

    const T0: u64 = 1_800_000_000;

    #[test]
    fn parses_ircd_shaped_file_and_ignores_other_keys() {
        let a = accounts();
        assert_eq!(a.len(), 2);
        assert!(!a.is_empty());
        assert!(Accounts::from_toml("").unwrap().is_empty());
        assert!(Accounts::from_toml("[[accounts]]\nname = 1\n").is_err());
        assert_eq!(a.names(), ["Alice", "bob"]);
        let dup = Accounts::from_toml(
            "[[accounts]]\nname = \"zed\"\npassword = \"x\"\n\
             [[accounts]]\nname = \"ZED\"\npassword = \"y\"\n\
             [[accounts]]\nname = \"amy\"\npassword = \"z\"\n",
        )
        .unwrap();
        assert_eq!(dup.names(), ["amy", "zed"]);
    }

    #[test]
    fn verify_is_case_insensitive_on_name_only() {
        let a = accounts();
        assert_eq!(a.verify("alice", "alice-pass").as_deref(), Some("Alice"));
        assert_eq!(a.verify("ALICE", "alice-pass").as_deref(), Some("Alice"));
        assert_eq!(a.verify("alice", "ALICE-PASS"), None);
        assert_eq!(a.verify("alice", "bob-pass"), None);
        assert_eq!(a.verify("carol", "alice-pass"), None);
        assert_eq!(a.verify("alice", ""), None);
    }

    /// An Argon2id PHC string for a made-up test password, with a fixed salt
    /// and the smallest parameters so tests stay fast. Same format dsc-ircd
    /// stores (`$argon2id$v=19$m=...,t=...,p=...$salt$hash`).
    fn test_hash(password: &str) -> String {
        use argon2::password_hash::{PasswordHasher, SaltString};
        let salt = SaltString::encode_b64(b"test-only-salt-0").unwrap();
        let params = argon2::Params::new(8, 1, 1, None).unwrap();
        Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params)
            .hash_password(password.as_bytes(), &salt)
            .unwrap()
            .to_string()
    }

    /// A file mixing a hashed account (carol) with a legacy plaintext one (dave).
    fn mixed_accounts() -> Accounts {
        let hash = test_hash("carol-test-pass");
        assert!(hash.starts_with(ARGON2ID_PREFIX), "{hash}");
        Accounts::from_toml(&format!(
            "[[accounts]]\nname = \"carol\"\npassword = \"{hash}\"\n\
             [[accounts]]\nname = \"dave\"\npassword = \"dave-pass\"\n"
        ))
        .unwrap()
    }

    #[test]
    fn verify_accepts_argon2id_hash() {
        let a = mixed_accounts();
        assert_eq!(a.verify("carol", "carol-test-pass").as_deref(), Some("carol"));
        assert_eq!(a.verify("CAROL", "carol-test-pass").as_deref(), Some("carol"));
    }

    #[test]
    fn verify_rejects_wrong_password_for_argon2id_hash() {
        let a = mixed_accounts();
        let hash = test_hash("carol-test-pass");
        assert_eq!(a.verify("carol", "wrong-pass"), None);
        assert_eq!(a.verify("carol", "CAROL-TEST-PASS"), None);
        assert_eq!(a.verify("carol", ""), None);
        // The stored hash itself is not a password.
        assert_eq!(a.verify("carol", &hash), None);
        // Another account's password does not open the hashed one.
        assert_eq!(a.verify("carol", "dave-pass"), None);
        // Unknown names fail (and still run the throwaway check).
        assert_eq!(a.verify("erin", "carol-test-pass"), None);
    }

    #[test]
    fn verify_keeps_legacy_plaintext_beside_hashes() {
        let a = mixed_accounts();
        assert_eq!(a.verify("dave", "dave-pass").as_deref(), Some("dave"));
        assert_eq!(a.verify("dave", "carol-test-pass"), None);
        // A plaintext-only file works as before.
        assert_eq!(accounts().verify("bob", "bob-pass").as_deref(), Some("bob"));
    }

    #[test]
    fn hashed_login_issues_a_session() {
        let s = Sessions::new(Duration::from_secs(10));
        let a = mixed_accounts();
        assert_eq!(
            s.login(&a, "carol", "nope", false, T0).unwrap_err(),
            LoginError::Invalid
        );
        let issued = s.login(&a, "carol", "carol-test-pass", false, T0).unwrap();
        assert_eq!(issued.account, "carol");
        assert_eq!(s.check(&issued.token, T0).as_deref(), Some("carol"));
    }

    #[test]
    fn malformed_argon2id_string_is_refused_at_load() {
        for bad in [
            "$argon2id$",
            "$argon2id$v=19$m=8,t=1,p=1$not-valid",
            "$argon2id$v=19$m=1,t=1,p=1$dGVzdC1vbmx5LXNhbHQtMA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        ] {
            let text = format!("[[accounts]]\nname = \"x\"\npassword = \"{bad}\"\n");
            let err = match Accounts::from_toml(&text) {
                Ok(_) => panic!("accepted {bad:?}"),
                Err(e) => format!("{e:#}"),
            };
            assert!(!err.contains(bad), "error must not echo the stored value");
        }
        // Other `$argon2` variants are not hashes here: plaintext, as before.
        let a = Accounts::from_toml("[[accounts]]\nname = \"x\"\npassword = \"$argon2i$lit\"\n")
            .unwrap();
        assert_eq!(a.verify("x", "$argon2i$lit").as_deref(), Some("x"));
    }

    #[test]
    fn ct_eq_handles_lengths() {
        assert!(ct_eq_bytes(b"abc", b"abc"));
        assert!(!ct_eq_bytes(b"abc", b"abcd"));
        assert!(!ct_eq_bytes(b"abc\0", b"abc"));
        assert!(!ct_eq_bytes(b"abd", b"abc"));
        assert!(ct_eq_bytes(b"", b""));
    }

    #[test]
    fn tokens_are_random_hex() {
        let a = new_token().unwrap();
        let b = new_token().unwrap();
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn token_hash_is_sha256_hex() {
        assert_eq!(
            token_hash("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let t = new_token().unwrap();
        assert_eq!(token_hash(&t).len(), 64);
        assert_ne!(token_hash(&t), t);
    }

    #[test]
    fn login_check_revoke_and_expiry() {
        let s = Sessions::new(Duration::from_secs(10));
        let now = T0;
        let issued = s.login(&accounts(), "alice", "alice-pass", false, now).unwrap();
        assert_eq!(issued.account, "Alice");
        assert_eq!(issued.expires_in, 10);
        assert_eq!(issued.expires_at, now + 10);
        assert_eq!(s.check(&issued.token, now).as_deref(), Some("Alice"));
        assert_eq!(s.check("nope", now), None);
        assert_eq!(s.len(), 1);
        assert_eq!(s.check(&issued.token, now + 11), None);
        assert!(s.is_empty(), "expired token pruned on check");

        let again = s.login(&accounts(), "bob", "bob-pass", false, now).unwrap();
        assert!(s.revoke(&again.token));
        assert!(!s.revoke(&again.token));
        assert_eq!(s.check(&again.token, now), None);
    }

    #[test]
    fn memory_is_keyed_by_hash_not_token() {
        let s = Sessions::new(Duration::from_secs(10));
        let issued = s.login(&accounts(), "bob", "bob-pass", false, T0).unwrap();
        let inner = s.lock();
        assert!(!inner.tokens.contains_key(&issued.token));
        assert!(inner.tokens.contains_key(&token_hash(&issued.token)));
    }

    #[test]
    fn active_sessions_slide_and_remember_lasts_longer() {
        let s = Sessions::new(Duration::from_secs(100)).with_remember_ttl(Duration::from_secs(1000));
        let a = accounts();
        let short = s.login(&a, "bob", "bob-pass", false, T0).unwrap();
        let long = s.login(&a, "bob", "bob-pass", true, T0).unwrap();
        assert_eq!(short.expires_in, 100);
        assert_eq!(long.expires_in, 1000);
        // Before half the lifetime: no renewal.
        assert_eq!(s.lookup(&short.token, T0 + 40).unwrap().expires_at, T0 + 100);
        // Past half: renewed by a full lifetime from now.
        assert_eq!(s.lookup(&short.token, T0 + 60).unwrap().expires_at, T0 + 160);
        assert!(s.check(&short.token, T0 + 150).is_some(), "kept alive");
        assert!(s.check(&short.token, T0 + 400).is_none(), "idle too long");
        assert!(s.check(&long.token, T0 + 400).is_some());
        // A remember lifetime is never shorter than the normal one.
        let s = Sessions::new(Duration::from_secs(100)).with_remember_ttl(Duration::from_secs(5));
        assert_eq!(s.login(&a, "bob", "bob-pass", true, T0).unwrap().expires_in, 100);
    }

    #[test]
    fn failed_logins_are_rate_limited_per_name() {
        let s = Sessions::new(Duration::from_secs(10));
        let a = accounts();
        let now = T0;
        for _ in 0..MAX_FAILURES_PER_NAME {
            assert_eq!(
                s.login(&a, "alice", "wrong", false, now).unwrap_err(),
                LoginError::Invalid
            );
        }
        assert_eq!(
            s.login(&a, "ALICE", "alice-pass", false, now).unwrap_err(),
            LoginError::RateLimited
        );
        // Other names are unaffected.
        assert!(s.login(&a, "bob", "bob-pass", false, now).is_ok());
        // The window passes.
        let later = now + FAIL_WINDOW.as_secs() + 1;
        assert!(s.login(&a, "alice", "alice-pass", false, later).is_ok());
    }

    #[test]
    fn failed_logins_are_rate_limited_globally() {
        let s = Sessions::new(Duration::from_secs(10));
        let a = accounts();
        let now = T0;
        for i in 0..MAX_FAILURES_GLOBAL {
            let _ = s.login(&a, &format!("user{i}"), "x", false, now);
        }
        assert_eq!(
            s.login(&a, "bob", "bob-pass", false, now).unwrap_err(),
            LoginError::RateLimited
        );
    }

    #[test]
    fn success_clears_name_failures() {
        let s = Sessions::new(Duration::from_secs(10));
        let a = accounts();
        let now = T0;
        for _ in 0..MAX_FAILURES_PER_NAME - 1 {
            let _ = s.login(&a, "bob", "nope", false, now);
        }
        assert!(s.login(&a, "bob", "bob-pass", false, now).is_ok());
        for _ in 0..MAX_FAILURES_PER_NAME - 1 {
            let _ = s.login(&a, "bob", "nope", false, now);
        }
        assert!(s.login(&a, "bob", "bob-pass", false, now).is_ok());
    }

    #[test]
    fn session_table_is_bounded() {
        let s = Sessions::new(Duration::from_secs(10));
        let now = T0;
        {
            let mut inner = s.lock();
            for i in 0..MAX_SESSIONS {
                inner.tokens.insert(
                    format!("t{i}"),
                    Session {
                        account: "x".into(),
                        expires: now + 5,
                        ttl: 10,
                    },
                );
            }
        }
        assert_eq!(
            s.login(&accounts(), "bob", "bob-pass", false, now).unwrap_err(),
            LoginError::Full
        );
        // Once they expire, room is made.
        assert!(s.login(&accounts(), "bob", "bob-pass", false, now + 6).is_ok());
        assert_eq!(s.len(), 1);
    }

    fn store_conn(dir: &Path) -> Connection {
        crate::store::open(&dir.join("db").join("h.sqlite3")).unwrap()
    }

    #[test]
    fn persistent_sessions_store_hashes_and_survive_restart() {
        let dir = tempfile::tempdir().unwrap();
        let a = accounts();
        let s = Sessions::new(Duration::from_secs(100))
            .with_store(store_conn(dir.path()), T0)
            .unwrap();
        assert!(s.persistent());
        let kept = s.login(&a, "alice", "alice-pass", false, T0).unwrap();
        let gone = s.login(&a, "bob", "bob-pass", false, T0).unwrap();
        assert!(s.revoke(&gone.token));

        // Only the hash is stored; the raw token is nowhere in the table.
        let conn = store_conn(dir.path());
        let rows: Vec<(String, String, i64)> = conn
            .prepare("SELECT token_hash, account, expires_at FROM sessions")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(rows.len(), 1, "revoked session deleted at once");
        assert_eq!(rows[0].0, token_hash(&kept.token));
        assert_eq!(rows[0].1, "Alice");
        assert_eq!(rows[0].2, (T0 + 100) as i64);
        let dump: String = conn
            .query_row(
                "SELECT group_concat(token_hash || account || expires_at) FROM sessions",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!dump.contains(&kept.token));
        drop(s);

        // "Restart": a new table loads the live session; the revoked one stays dead.
        let s = Sessions::new(Duration::from_secs(100)).with_store(conn, T0 + 1).unwrap();
        assert_eq!(s.check(&kept.token, T0 + 1).as_deref(), Some("Alice"));
        assert_eq!(s.check(&gone.token, T0 + 1), None);

        // A renewal is written through.
        let renewed = s.lookup(&kept.token, T0 + 70).unwrap().expires_at;
        assert_eq!(renewed, T0 + 170);
        drop(s);
        let s = Sessions::new(Duration::from_secs(100))
            .with_store(store_conn(dir.path()), T0 + 150)
            .unwrap();
        assert!(s.check(&kept.token, T0 + 150).is_some());
        drop(s);

        // Expired rows are dropped on load.
        let conn = store_conn(dir.path());
        let s = Sessions::new(Duration::from_secs(100)).with_store(conn, T0 + 1000).unwrap();
        assert!(s.is_empty());
        let n: i64 = store_conn(dir.path())
            .query_row("SELECT count(*) FROM sessions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn ticket_signature_matches_daemon_reference() {
        // Reference values from Python: hmac.new(secret, b"alice\0" + exp, sha256).
        let k = TicketKey::new(TEST_SECRET, None).unwrap();
        assert_eq!(
            k.sign("alice", 1_800_000_000),
            "c74df920122d88d4af0f4927b9553ca531c6e7ef8f9e503b625a04d0702d3ba1"
        );
        assert_eq!(
            k.mint("alice", 1_800_000_000).unwrap(),
            "dsc-t1.alice.1800000000.c74df920122d88d4af0f4927b9553ca531c6e7ef8f9e503b625a04d0702d3ba1"
        );
        // With a revocation nonce: msg += b"\0" + nonce.
        let k = TicketKey::new(TEST_SECRET, Some("n1")).unwrap();
        assert_eq!(
            k.sign("alice", 1_800_000_000),
            "7868bcc4e03a6ec5a1f0272daee3e4031c688c09dfb8148c4ac0377881259b59"
        );
    }

    #[test]
    fn ticket_rules() {
        assert!(TicketKey::new(&TEST_SECRET[..31], None).is_err(), "short secret");
        assert!(TicketKey::new(TEST_SECRET, Some("")).is_err(), "empty nonce");
        let k = TicketKey::new(TEST_SECRET, None).unwrap();
        for bad in ["", "a.b", "a b", "a\0b", "a\nb"] {
            assert!(k.mint(bad, T0).is_none(), "{bad:?}");
        }
        let t = k.mint("bob", 7).unwrap();
        let parts: Vec<&str> = t.split('.').collect();
        assert_eq!(parts.len(), 4);
        assert_eq!(parts[0], "dsc-t1");
        assert_eq!(parts[1], "bob");
        assert_eq!(parts[2], "7", "plain decimal, no leading zeros");
        assert_eq!(parts[3].len(), 64);
        assert!(parts[3].bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')));
    }

    #[test]
    fn ticket_key_load_checks_files_like_the_daemon() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.key");
        let mode = |p: &Path, m: u32| {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(m)).unwrap()
        };
        assert!(TicketKey::load(&path).is_err(), "missing");

        // Exact bytes, including a trailing newline.
        let mut secret = TEST_SECRET.to_vec();
        secret.push(b'\n');
        std::fs::write(&path, &secret).unwrap();
        mode(&path, 0o644);
        assert!(TicketKey::load(&path).is_err(), "group/world readable");
        mode(&path, 0o600);
        let loaded = TicketKey::load(&path).unwrap();
        let direct = TicketKey::new(&secret, None).unwrap();
        assert_eq!(loaded.sign("alice", T0), direct.sign("alice", T0));
        assert_ne!(
            loaded.sign("alice", T0),
            TicketKey::new(TEST_SECRET, None).unwrap().sign("alice", T0),
            "no trimming of the secret"
        );
        mode(&path, 0o400);
        assert!(TicketKey::load(&path).is_ok(), "0400 is fine");

        // Nonce file: trimmed, private, not empty.
        let npath = nonce_path(&path);
        assert_eq!(npath, dir.path().join("session.key.nonce"));
        std::fs::write(&npath, "  n1\n").unwrap();
        mode(&npath, 0o600);
        let with_nonce = TicketKey::load(&path).unwrap();
        assert_eq!(
            with_nonce.sign("alice", T0),
            TicketKey::new(&secret, Some("n1")).unwrap().sign("alice", T0)
        );
        mode(&npath, 0o640);
        assert!(TicketKey::load(&path).is_err(), "loose nonce");
        std::fs::write(&npath, " \n").unwrap();
        mode(&npath, 0o600);
        assert!(TicketKey::load(&path).is_err(), "empty nonce");

        // Short secret and a directory are refused.
        std::fs::remove_file(&npath).unwrap();
        mode(&path, 0o600);
        std::fs::write(&path, b"short").unwrap();
        assert!(TicketKey::load(&path).is_err());
        assert!(TicketKey::load(dir.path()).is_err());
    }

    #[test]
    fn load_reads_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("accounts.toml");
        std::fs::write(&path, FILE).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(Accounts::load(&path).unwrap().len(), 2);
        assert!(Accounts::load(&dir.path().join("missing")).is_err());
    }
}
