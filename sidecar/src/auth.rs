//! Accounts, password checks, bearer sessions, and login rate limiting.
//!
//! Tokens live only in memory with a TTL, so a restart signs everyone out.
//! Passwords and tokens are never logged.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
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
    pub fn from_toml(text: &str) -> Result<Self> {
        let file: AccountsFile = toml::from_str(text).context("parse accounts file")?;
        let entries = file
            .accounts
            .into_iter()
            .filter(|a| !a.name.is_empty() && !a.password.is_empty())
            .collect();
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
    /// dsc-ircd SASL. Every entry's password is compared in constant time so the
    /// work done does not depend on which account matched. Returns the account
    /// name as configured.
    pub fn verify(&self, name: &str, password: &str) -> Option<String> {
        let mut found = None;
        for entry in &self.entries {
            let name_ok = entry.name.eq_ignore_ascii_case(name);
            let pw_ok = ct_eq_bytes(entry.password.as_bytes(), password.as_bytes());
            if name_ok && pw_ok && found.is_none() {
                found = Some(entry.name.clone());
            }
        }
        found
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

pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 0x0f) as usize] as char);
    }
    out
}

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
}

#[derive(Debug, Clone, Copy)]
struct Failures {
    since: Instant,
    count: u32,
}

impl Failures {
    fn new(now: Instant) -> Self {
        Self {
            since: now,
            count: 0,
        }
    }

    fn current(&mut self, now: Instant) -> u32 {
        if now.duration_since(self.since) >= FAIL_WINDOW {
            self.since = now;
            self.count = 0;
        }
        self.count
    }
}

struct Session {
    account: String,
    expires: Instant,
}

struct Inner {
    tokens: HashMap<String, Session>,
    failures: HashMap<String, Failures>,
    global: Failures,
}

/// In-memory bearer sessions with TTL plus failed-login rate limiting.
/// No `Debug`: holds tokens.
pub struct Sessions {
    ttl: Duration,
    inner: Mutex<Inner>,
}

impl Sessions {
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            inner: Mutex::new(Inner {
                tokens: HashMap::new(),
                failures: HashMap::new(),
                global: Failures::new(Instant::now()),
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Check credentials and issue a token.
    pub fn login(
        &self,
        accounts: &Accounts,
        name: &str,
        password: &str,
        now: Instant,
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
                inner
                    .failures
                    .retain(|_, f| now.duration_since(f.since) < FAIL_WINDOW);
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
        let mut inner = self.lock();
        inner.failures.remove(&key);
        if inner.tokens.len() >= MAX_SESSIONS {
            inner.tokens.retain(|_, s| s.expires > now);
            if inner.tokens.len() >= MAX_SESSIONS {
                return Err(LoginError::Full);
            }
        }
        inner.tokens.insert(
            token.clone(),
            Session {
                account: account.clone(),
                expires: now + self.ttl,
            },
        );
        Ok(Issued {
            token,
            account,
            expires_in: self.ttl.as_secs(),
        })
    }

    /// Account for a live token. Expired tokens are removed.
    pub fn check(&self, token: &str, now: Instant) -> Option<String> {
        let mut inner = self.lock();
        let session = inner.tokens.get(token)?;
        if session.expires > now {
            return Some(session.account.clone());
        }
        inner.tokens.remove(token);
        None
    }

    /// Revoke a token. Returns whether it existed.
    pub fn revoke(&self, token: &str) -> bool {
        self.lock().tokens.remove(token).is_some()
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

    fn accounts() -> Accounts {
        Accounts::from_toml(FILE).unwrap()
    }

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
    fn login_check_revoke_and_expiry() {
        let s = Sessions::new(Duration::from_secs(10));
        let now = Instant::now();
        let issued = s.login(&accounts(), "alice", "alice-pass", now).unwrap();
        assert_eq!(issued.account, "Alice");
        assert_eq!(issued.expires_in, 10);
        assert_eq!(s.check(&issued.token, now).as_deref(), Some("Alice"));
        assert_eq!(s.check("nope", now), None);
        assert_eq!(s.len(), 1);
        assert_eq!(s.check(&issued.token, now + Duration::from_secs(11)), None);
        assert!(s.is_empty(), "expired token pruned on check");

        let again = s.login(&accounts(), "bob", "bob-pass", now).unwrap();
        assert!(s.revoke(&again.token));
        assert!(!s.revoke(&again.token));
        assert_eq!(s.check(&again.token, now), None);
    }

    #[test]
    fn failed_logins_are_rate_limited_per_name() {
        let s = Sessions::new(Duration::from_secs(10));
        let a = accounts();
        let now = Instant::now();
        for _ in 0..MAX_FAILURES_PER_NAME {
            assert_eq!(
                s.login(&a, "alice", "wrong", now).unwrap_err(),
                LoginError::Invalid
            );
        }
        assert_eq!(
            s.login(&a, "ALICE", "alice-pass", now).unwrap_err(),
            LoginError::RateLimited
        );
        // Other names are unaffected.
        assert!(s.login(&a, "bob", "bob-pass", now).is_ok());
        // The window passes.
        let later = now + FAIL_WINDOW + Duration::from_secs(1);
        assert!(s.login(&a, "alice", "alice-pass", later).is_ok());
    }

    #[test]
    fn failed_logins_are_rate_limited_globally() {
        let s = Sessions::new(Duration::from_secs(10));
        let a = accounts();
        let now = Instant::now();
        for i in 0..MAX_FAILURES_GLOBAL {
            let _ = s.login(&a, &format!("user{i}"), "x", now);
        }
        assert_eq!(
            s.login(&a, "bob", "bob-pass", now).unwrap_err(),
            LoginError::RateLimited
        );
    }

    #[test]
    fn success_clears_name_failures() {
        let s = Sessions::new(Duration::from_secs(10));
        let a = accounts();
        let now = Instant::now();
        for _ in 0..MAX_FAILURES_PER_NAME - 1 {
            let _ = s.login(&a, "bob", "nope", now);
        }
        assert!(s.login(&a, "bob", "bob-pass", now).is_ok());
        for _ in 0..MAX_FAILURES_PER_NAME - 1 {
            let _ = s.login(&a, "bob", "nope", now);
        }
        assert!(s.login(&a, "bob", "bob-pass", now).is_ok());
    }

    #[test]
    fn session_table_is_bounded() {
        let s = Sessions::new(Duration::from_secs(10));
        let now = Instant::now();
        {
            let mut inner = s.lock();
            for i in 0..MAX_SESSIONS {
                inner.tokens.insert(
                    format!("t{i}"),
                    Session {
                        account: "x".into(),
                        expires: now + Duration::from_secs(5),
                    },
                );
            }
        }
        assert_eq!(
            s.login(&accounts(), "bob", "bob-pass", now).unwrap_err(),
            LoginError::Full
        );
        // Once they expire, room is made.
        let later = now + Duration::from_secs(6);
        assert!(s.login(&accounts(), "bob", "bob-pass", later).is_ok());
        assert_eq!(s.len(), 1);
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
