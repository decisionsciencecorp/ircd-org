//! Sidecar configuration (TOML). See `config.example.toml`.

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::Deserialize;

/// Smallest accepted poll interval. Lower values just burn CPU.
pub const MIN_POLL_MS: u64 = 10;

#[derive(Debug, Clone, Deserialize)]
pub struct Config {
    /// HTTP listen address. Loopback by default; TLS is the reverse proxy's job.
    #[serde(default = "default_bind")]
    pub bind: String,
    /// dsc-ircd event log (NDJSON). Opened read-only.
    pub event_log: PathBuf,
    /// Sidecar SQLite database. Created `0600` in a `0700` directory.
    pub db: PathBuf,
    /// TOML file with `[[accounts]]` `name` / `password` entries.
    pub accounts_file: PathBuf,
    /// How often to check the event log for new lines.
    #[serde(default = "default_poll_ms")]
    pub poll_ms: u64,
    /// Bearer token lifetime. Active sessions slide (see `auth::Sessions`).
    #[serde(default = "default_session_ttl")]
    pub session_ttl_secs: u64,
    /// Bearer token lifetime for "Stay signed in" logins (`remember: true`).
    /// Never shorter than `session_ttl_secs`.
    #[serde(default = "default_remember_ttl")]
    pub remember_ttl_secs: u64,
    /// Keep sessions (token hashes only) in the database so a restart does
    /// not sign anyone out. Off: sessions are memory-only and any stored
    /// rows are deleted at startup.
    #[serde(default)]
    pub persist_sessions: bool,
    /// The dsc-ircd `[org] session_secret_file` (0600, at least 32 bytes).
    /// When set, logins also return a short-lived IRC session ticket and
    /// `POST /v1/session/irc-ticket` mints fresh ones. Unset: password-only.
    #[serde(default)]
    pub session_secret_file: Option<PathBuf>,
    /// Lifetime of a minted IRC ticket. It is only needed until SASL
    /// completes, so keep it short.
    #[serde(default = "default_irc_ticket_ttl")]
    pub irc_ticket_ttl_secs: u64,
    /// Exact browser origin allowed by CORS. Unset means no CORS headers.
    #[serde(default)]
    pub cors_origin: Option<String>,
    /// Upload directory. Default: `files` beside the database.
    #[serde(default)]
    pub files_dir: Option<PathBuf>,
    /// Custom emoji directory. Default: `emoji` beside the database.
    #[serde(default)]
    pub emoji_dir: Option<PathBuf>,
    /// Profile avatar directory. Default: `avatars` beside the database.
    #[serde(default)]
    pub avatars_dir: Option<PathBuf>,
    /// Largest accepted upload, in bytes.
    #[serde(default = "default_max_upload")]
    pub max_upload_bytes: u64,
    /// Scheduled send: the dsc-ircd listener the delivery worker connects
    /// to, `ircs://host:port` (IRC over TLS) or `wss://host:port/path`
    /// (IRC over WebSocket). Needs `session_secret_file`: the worker signs
    /// in as the author with a freshly minted session ticket, never a
    /// password. Unset: scheduled send is off and `/v1/scheduled` is 404.
    #[serde(default)]
    pub irc_upstream: Option<String>,
    /// Extra PEM certificate(s) to trust for `irc_upstream`, on top of the
    /// public web roots (a lab self-signed daemon certificate).
    #[serde(default)]
    pub irc_ca_file: Option<PathBuf>,
    /// Name to verify the upstream certificate against, when it differs
    /// from the `irc_upstream` host (for example `localhost`).
    #[serde(default)]
    pub irc_tls_name: Option<String>,
    /// Testing only: allow plaintext `irc://` and `ws://` upstreams on a
    /// loopback address.
    #[serde(default)]
    pub irc_upstream_insecure: bool,
    /// Optional Web Push (`[push]`). Unset means push is off and its routes 404.
    #[serde(default)]
    pub push: Option<PushConfig>,
    /// Accounts that may create, change, and delete user groups over the API
    /// (`PUT` / `DELETE /v1/groups/{handle}`). Empty: groups come only from
    /// `[[groups]]`.
    #[serde(default)]
    pub group_admins: Vec<String>,
    /// The web client asks before sending `@channel` / `@everyone` to a
    /// channel with at least this many members. 0 turns the prompt off.
    #[serde(default = "default_broadcast_confirm_threshold")]
    pub broadcast_confirm_threshold: u32,
    /// User groups defined in the config file (`[[groups]]`). Read-only over
    /// the API; synced into the database at startup.
    #[serde(default)]
    pub groups: Vec<GroupConfig>,
    /// Link previews (`[link_previews]`). On by default.
    #[serde(default)]
    pub link_previews: LinkPreviewsConfig,
    /// Incoming webhooks (`[[integrations]]`): an outside tool posts text
    /// as a bot account. Needs `session_secret_file` and `irc_upstream`.
    #[serde(default)]
    pub integrations: Vec<IntegrationConfig>,
}

/// `[[integrations]]`: one incoming webhook, posting as one bot account.
/// See `config.example.toml` and `crate::hooks`.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IntegrationConfig {
    /// The URL segment: `POST /v1/hooks/<name>`. Account-name alphabet.
    pub name: String,
    /// The bot account in `accounts_file`. Never a person's account.
    pub account: String,
    /// Shown instead of the account name. Empty: the account name.
    #[serde(default)]
    pub display_name: String,
    /// Hex SHA-256 of the webhook token. The token itself is never stored.
    pub token_sha256: String,
    /// Where it may post: `#channel` or `@account`.
    #[serde(default)]
    pub destinations: Vec<String>,
    /// Used when a request names no destination; must be in `destinations`.
    #[serde(default)]
    pub default_destination: Option<String>,
    /// Allow `@channel`, `@here`, and `@everyone` in the text.
    #[serde(default)]
    pub allow_broadcast: bool,
    /// `false` refuses every request with the same `401` as a wrong token.
    #[serde(default = "default_true")]
    pub enabled: bool,
}

/// No token hash in debug output: errors and logs name keys, never values.
impl std::fmt::Debug for IntegrationConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IntegrationConfig")
            .field("name", &self.name)
            .field("account", &self.account)
            .field("display_name", &self.display_name)
            .field("destinations", &self.destinations)
            .field("default_destination", &self.default_destination)
            .field("allow_broadcast", &self.allow_broadcast)
            .field("enabled", &self.enabled)
            .finish_non_exhaustive()
    }
}

/// `[link_previews]`: server-side link previews. See `config.example.toml`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LinkPreviewsConfig {
    /// Fetch previews for links in new messages. Off: nothing is fetched,
    /// messages carry no new previews, and the per-account setting reports
    /// `available: false`.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Testing only: allow links to loopback, private, and other non-public
    /// addresses, on any port. Never turn this on in production.
    #[serde(default)]
    pub allow_private: bool,
}

impl Default for LinkPreviewsConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            allow_private: false,
        }
    }
}

fn default_true() -> bool {
    true
}

/// `[[groups]]`: a user group mentioned as `@handle`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GroupConfig {
    /// `[A-Za-z0-9_-]{1,32}`, not `channel`, `everyone`, or `here`.
    pub handle: String,
    /// Member account names.
    #[serde(default)]
    pub members: Vec<String>,
    #[serde(default)]
    pub description: String,
}

/// `[push]`: Web Push with VAPID. See `config.example.toml`.
#[derive(Debug, Clone, Deserialize)]
pub struct PushConfig {
    /// PEM PKCS#8 P-256 private key. Created `0600` on first start when
    /// missing; an existing file readable by group or others is refused.
    pub vapid_key_file: PathBuf,
    /// VAPID contact: a `mailto:` or `https:` URL for push service operators.
    pub subject: String,
    /// Put the message text in the notification. Off by default so message
    /// bodies never pass through the browser vendors' push relays.
    #[serde(default)]
    pub push_preview: bool,
    /// Testing only: allow `http://` and loopback or private-address push
    /// endpoints, and ignore proxy environment variables.
    #[serde(default)]
    pub allow_insecure_endpoints: bool,
}

/// Default upload cap: 20 MiB.
pub const DEFAULT_MAX_UPLOAD: u64 = 20 * 1024 * 1024;

fn default_max_upload() -> u64 {
    DEFAULT_MAX_UPLOAD
}

fn default_broadcast_confirm_threshold() -> u32 {
    crate::groups::DEFAULT_CONFIRM_THRESHOLD
}

fn default_bind() -> String {
    "127.0.0.1:7680".to_string()
}

fn default_poll_ms() -> u64 {
    250
}

fn default_session_ttl() -> u64 {
    3600
}

/// Default "Stay signed in" lifetime: 30 days.
pub const DEFAULT_REMEMBER_TTL: u64 = 30 * 24 * 3600;

fn default_remember_ttl() -> u64 {
    DEFAULT_REMEMBER_TTL
}

/// Default IRC ticket lifetime: 5 minutes.
pub const DEFAULT_IRC_TICKET_TTL: u64 = 300;
/// Longest accepted IRC ticket lifetime: 1 hour.
pub const MAX_IRC_TICKET_TTL: u64 = 3600;

fn default_irc_ticket_ttl() -> u64 {
    DEFAULT_IRC_TICKET_TTL
}

impl Config {
    /// Parse and validate a config from TOML text.
    pub fn from_toml(text: &str) -> Result<Self> {
        let mut cfg: Config = toml::from_str(text).context("parse config")?;
        cfg.validate()?;
        Ok(cfg)
    }

    /// Read, parse, and validate a config file.
    pub fn load(path: &Path) -> Result<Self> {
        let text = std::fs::read_to_string(path)
            .with_context(|| format!("read config {}", path.display()))?;
        Self::from_toml(&text)
    }

    /// Where uploads live: `files_dir`, or `files` beside the database.
    pub fn files_dir(&self) -> PathBuf {
        if let Some(dir) = &self.files_dir {
            return dir.clone();
        }
        match self.db.parent() {
            Some(p) if !p.as_os_str().is_empty() => p.join("files"),
            _ => PathBuf::from("files"),
        }
    }

    /// Where custom emoji live: `emoji_dir`, or `emoji` beside the database.
    pub fn emoji_dir(&self) -> PathBuf {
        if let Some(dir) = &self.emoji_dir {
            return dir.clone();
        }
        match self.db.parent() {
            Some(p) if !p.as_os_str().is_empty() => p.join("emoji"),
            _ => PathBuf::from("emoji"),
        }
    }

    /// Where profile avatars live: `avatars_dir`, or `avatars` beside the
    /// database.
    pub fn avatars_dir(&self) -> PathBuf {
        if let Some(dir) = &self.avatars_dir {
            return dir.clone();
        }
        match self.db.parent() {
            Some(p) if !p.as_os_str().is_empty() => p.join("avatars"),
            _ => PathBuf::from("avatars"),
        }
    }

    fn validate(&mut self) -> Result<()> {
        if self.max_upload_bytes == 0 {
            bail!("max_upload_bytes must be greater than 0");
        }
        if self.session_ttl_secs == 0 {
            bail!("session_ttl_secs must be greater than 0");
        }
        if self.remember_ttl_secs == 0 {
            bail!("remember_ttl_secs must be greater than 0");
        }
        if self.irc_ticket_ttl_secs == 0 || self.irc_ticket_ttl_secs > MAX_IRC_TICKET_TTL {
            bail!("irc_ticket_ttl_secs must be between 1 and {MAX_IRC_TICKET_TTL}");
        }
        if self
            .session_secret_file
            .as_ref()
            .is_some_and(|p| p.as_os_str().is_empty())
        {
            bail!("session_secret_file must not be empty; omit it to turn tickets off");
        }
        if self.poll_ms < MIN_POLL_MS {
            self.poll_ms = MIN_POLL_MS;
        }
        if let Some(origin) = &self.cors_origin {
            if origin.trim().is_empty() || origin == "*" {
                bail!("cors_origin must be one exact origin, not empty or \"*\"");
            }
        }
        if let Some(push) = &self.push {
            push.validate()?;
        }
        if let Some(raw) = &self.irc_upstream {
            if self.session_secret_file.is_none() {
                bail!(
                    "irc_upstream needs session_secret_file: the scheduled-send worker signs \
                     in with session tickets"
                );
            }
            crate::scheduled::check_upstream(raw, self.irc_upstream_insecure)?;
        }
        if self.group_admins.iter().any(|a| a.trim().is_empty()) {
            bail!("group_admins entries must not be empty");
        }
        let mut handles: Vec<String> = Vec::with_capacity(self.groups.len());
        for g in &self.groups {
            let (handle, _) = crate::groups::check_config(g)
                .map_err(|e| anyhow::anyhow!("[[groups]] {:?}: {e}", g.handle))?;
            if handles.contains(&handle) {
                bail!("[[groups]] handle {handle:?} is defined twice");
            }
            handles.push(handle);
        }
        if self
            .irc_ca_file
            .as_ref()
            .is_some_and(|p| p.as_os_str().is_empty())
        {
            bail!("irc_ca_file must not be empty");
        }
        if self
            .irc_tls_name
            .as_deref()
            .is_some_and(|n| n.trim().is_empty())
        {
            bail!("irc_tls_name must not be empty");
        }
        crate::hooks::check_config(self)?;
        Ok(())
    }
}

impl PushConfig {
    fn validate(&self) -> Result<()> {
        if self.vapid_key_file.as_os_str().is_empty() {
            bail!("push.vapid_key_file must be set");
        }
        let subject = self.subject.trim();
        let rest = subject
            .strip_prefix("mailto:")
            .or_else(|| subject.strip_prefix("https://"))
            .unwrap_or("");
        if rest.is_empty() || subject.chars().any(|c| c.is_control() || c == '"') {
            bail!("push.subject must be a mailto: or https:// contact URL");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: &str = "event_log = \"e\"\ndb = \"d\"\naccounts_file = \"a\"\n";

    #[test]
    fn defaults_apply() {
        let cfg = Config::from_toml(MIN).unwrap();
        assert_eq!(cfg.bind, "127.0.0.1:7680");
        assert_eq!(cfg.poll_ms, 250);
        assert_eq!(cfg.session_ttl_secs, 3600);
        assert!(cfg.cors_origin.is_none());
        assert_eq!(cfg.event_log, PathBuf::from("e"));
        assert_eq!(cfg.max_upload_bytes, DEFAULT_MAX_UPLOAD);
        assert_eq!(cfg.files_dir(), PathBuf::from("files"));
        assert_eq!(cfg.emoji_dir(), PathBuf::from("emoji"));
        assert_eq!(cfg.avatars_dir(), PathBuf::from("avatars"));
        assert!(cfg.push.is_none(), "push is off unless configured");
        assert!(
            cfg.session_secret_file.is_none(),
            "tickets are off unless configured"
        );
        assert!(!cfg.persist_sessions, "sessions are memory-only by default");
        assert_eq!(cfg.remember_ttl_secs, DEFAULT_REMEMBER_TTL);
        assert_eq!(cfg.irc_ticket_ttl_secs, DEFAULT_IRC_TICKET_TTL);
        assert!(
            cfg.irc_upstream.is_none(),
            "scheduled send is off unless configured"
        );
        assert!(!cfg.irc_upstream_insecure);
        assert!(cfg.link_previews.enabled, "link previews are on by default");
        assert!(!cfg.link_previews.allow_private);
    }

    #[test]
    fn link_preview_settings() {
        let cfg = Config::from_toml(&format!("{MIN}[link_previews]\nenabled = false\n")).unwrap();
        assert!(!cfg.link_previews.enabled);
        let cfg =
            Config::from_toml(&format!("{MIN}[link_previews]\nallow_private = true\n")).unwrap();
        assert!(cfg.link_previews.enabled && cfg.link_previews.allow_private);
        assert!(Config::from_toml(&format!("{MIN}[link_previews]\nproxy = \"x\"\n")).is_err());
    }

    #[test]
    fn scheduled_send_settings() {
        let secret = "session_secret_file = \"/etc/dsc-ircd/session.key\"\n";
        let cfg = Config::from_toml(&format!(
            "{MIN}{secret}irc_upstream = \"wss://127.0.0.1:7668/\"\n\
             irc_ca_file = \"/etc/dsc-ircd/certs/cert.pem\"\nirc_tls_name = \"localhost\"\n"
        ))
        .unwrap();
        assert_eq!(cfg.irc_upstream.as_deref(), Some("wss://127.0.0.1:7668/"));
        assert_eq!(
            cfg.irc_ca_file.as_deref(),
            Some(Path::new("/etc/dsc-ircd/certs/cert.pem"))
        );
        assert_eq!(cfg.irc_tls_name.as_deref(), Some("localhost"));
        Config::from_toml(&format!(
            "{MIN}{secret}irc_upstream = \"ircs://irc.example.com:6697\"\n"
        ))
        .unwrap();
        Config::from_toml(&format!(
            "{MIN}{secret}irc_upstream = \"irc://127.0.0.1:6667\"\nirc_upstream_insecure = true\n"
        ))
        .unwrap();
        for bad in [
            // Tickets are required: the worker never holds a password.
            "irc_upstream = \"ircs://irc.example.com\"\n".to_string(),
            format!("{secret}irc_upstream = \"irc://127.0.0.1:6667\"\n"),
            format!(
                "{secret}irc_upstream = \"irc://irc.example.com\"\nirc_upstream_insecure = true\n"
            ),
            format!("{secret}irc_upstream = \"https://irc.example.com\"\n"),
            format!("{secret}irc_upstream = \"ircs://user:pw@irc.example.com\"\n"),
            format!("{secret}irc_upstream = \"\"\n"),
            format!("{secret}irc_upstream = \"ircs://irc.example.com\"\nirc_tls_name = \" \"\n"),
        ] {
            assert!(Config::from_toml(&format!("{MIN}{bad}")).is_err(), "{bad}");
        }
    }

    #[test]
    fn session_settings() {
        let cfg = Config::from_toml(&format!(
            "{MIN}session_secret_file = \"/etc/dsc-ircd/session.key\"\npersist_sessions = true\n\
             remember_ttl_secs = 86400\nirc_ticket_ttl_secs = 60\n"
        ))
        .unwrap();
        assert_eq!(
            cfg.session_secret_file.as_deref(),
            Some(Path::new("/etc/dsc-ircd/session.key"))
        );
        assert!(cfg.persist_sessions);
        assert_eq!(cfg.remember_ttl_secs, 86400);
        assert_eq!(cfg.irc_ticket_ttl_secs, 60);
        for bad in [
            "session_secret_file = \"\"\n",
            "remember_ttl_secs = 0\n",
            "irc_ticket_ttl_secs = 0\n",
            "irc_ticket_ttl_secs = 3601\n",
        ] {
            assert!(Config::from_toml(&format!("{MIN}{bad}")).is_err(), "{bad}");
        }
    }

    #[test]
    fn push_section() {
        let cfg = Config::from_toml(&format!(
            "{MIN}[push]\nvapid_key_file = \"/etc/h/vapid.pem\"\nsubject = \"mailto:ops@example.com\"\n"
        ))
        .unwrap();
        let push = cfg.push.unwrap();
        assert_eq!(push.vapid_key_file, PathBuf::from("/etc/h/vapid.pem"));
        assert_eq!(push.subject, "mailto:ops@example.com");
        assert!(!push.push_preview, "previews are opt-in");
        assert!(!push.allow_insecure_endpoints);

        let cfg = Config::from_toml(&format!(
            "{MIN}[push]\nvapid_key_file = \"k\"\nsubject = \"https://chat.example\"\npush_preview = true\n"
        ))
        .unwrap();
        assert!(cfg.push.unwrap().push_preview);

        for bad in [
            "[push]\nsubject = \"mailto:a@b\"\n",
            "[push]\nvapid_key_file = \"k\"\n",
            "[push]\nvapid_key_file = \"\"\nsubject = \"mailto:a@b\"\n",
            "[push]\nvapid_key_file = \"k\"\nsubject = \"ops@example.com\"\n",
            "[push]\nvapid_key_file = \"k\"\nsubject = \"mailto:\"\n",
            "[push]\nvapid_key_file = \"k\"\nsubject = \"http://chat.example\"\n",
        ] {
            assert!(Config::from_toml(&format!("{MIN}{bad}")).is_err(), "{bad}");
        }
    }

    #[test]
    fn files_settings() {
        let cfg = Config::from_toml(
            "event_log = \"e\"\ndb = \"/var/h/db.sqlite3\"\naccounts_file = \"a\"\n",
        )
        .unwrap();
        assert_eq!(cfg.files_dir(), PathBuf::from("/var/h/files"));
        assert_eq!(cfg.emoji_dir(), PathBuf::from("/var/h/emoji"));
        assert_eq!(cfg.avatars_dir(), PathBuf::from("/var/h/avatars"));
        let cfg = Config::from_toml(&format!(
            "{MIN}files_dir = \"/srv/up\"\nmax_upload_bytes = 10\n"
        ))
        .unwrap();
        assert_eq!(cfg.files_dir(), PathBuf::from("/srv/up"));
        assert_eq!(cfg.max_upload_bytes, 10);
        let cfg = Config::from_toml(&format!("{MIN}emoji_dir = \"/srv/emoji\"\n")).unwrap();
        assert_eq!(cfg.emoji_dir(), PathBuf::from("/srv/emoji"));
        let cfg = Config::from_toml(&format!("{MIN}avatars_dir = \"/srv/avatars\"\n")).unwrap();
        assert_eq!(cfg.avatars_dir(), PathBuf::from("/srv/avatars"));
        assert!(Config::from_toml(&format!("{MIN}max_upload_bytes = 0\n")).is_err());
    }

    #[test]
    fn poll_ms_is_clamped_and_ttl_checked() {
        let cfg = Config::from_toml(&format!("{MIN}poll_ms = 0\n")).unwrap();
        assert_eq!(cfg.poll_ms, MIN_POLL_MS);
        assert!(Config::from_toml(&format!("{MIN}session_ttl_secs = 0\n")).is_err());
    }

    #[test]
    fn cors_origin_must_be_exact() {
        assert!(Config::from_toml(&format!("{MIN}cors_origin = \"*\"\n")).is_err());
        assert!(Config::from_toml(&format!("{MIN}cors_origin = \" \"\n")).is_err());
        let cfg =
            Config::from_toml(&format!("{MIN}cors_origin = \"https://chat.example\"\n")).unwrap();
        assert_eq!(cfg.cors_origin.as_deref(), Some("https://chat.example"));
    }

    #[test]
    fn group_settings() {
        let cfg = Config::from_toml(MIN).unwrap();
        assert!(cfg.group_admins.is_empty());
        assert!(cfg.groups.is_empty());
        assert_eq!(
            cfg.broadcast_confirm_threshold,
            crate::groups::DEFAULT_CONFIRM_THRESHOLD
        );
        let cfg = Config::from_toml(&format!(
            "{MIN}group_admins = [\"alice\"]\nbroadcast_confirm_threshold = 0\n\
             [[groups]]\nhandle = \"oncall\"\nmembers = [\"bob\", \"carol\"]\n\
             description = \"Pager rota\"\n"
        ))
        .unwrap();
        assert_eq!(cfg.group_admins, ["alice"]);
        assert_eq!(cfg.broadcast_confirm_threshold, 0);
        assert_eq!(cfg.groups[0].handle, "oncall");
        assert_eq!(cfg.groups[0].members, ["bob", "carol"]);
        for bad in [
            "group_admins = [\"\"]\n",
            "[[groups]]\nhandle = \"channel\"\n",
            "[[groups]]\nhandle = \"Here\"\n",
            "[[groups]]\nhandle = \"a.b\"\n",
            "[[groups]]\nhandle = \"x\"\nmembers = [\"a b\"]\n",
            "[[groups]]\nhandle = \"x\"\n[[groups]]\nhandle = \"X\"\n",
            "[[groups]]\nhandle = \"x\"\nadmins = []\n",
        ] {
            assert!(Config::from_toml(&format!("{MIN}{bad}")).is_err(), "{bad}");
        }
    }

    #[test]
    fn missing_required_key_fails() {
        assert!(Config::from_toml("db = \"d\"\n").is_err());
    }

    #[test]
    fn load_reads_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.toml");
        std::fs::write(&path, MIN).unwrap();
        assert_eq!(Config::load(&path).unwrap().db, PathBuf::from("d"));
        assert!(Config::load(&dir.path().join("missing.toml")).is_err());
    }
}
