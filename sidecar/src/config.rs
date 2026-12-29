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
    /// Bearer token lifetime.
    #[serde(default = "default_session_ttl")]
    pub session_ttl_secs: u64,
    /// Exact browser origin allowed by CORS. Unset means no CORS headers.
    #[serde(default)]
    pub cors_origin: Option<String>,
    /// Upload directory. Default: `files` beside the database.
    #[serde(default)]
    pub files_dir: Option<PathBuf>,
    /// Custom emoji directory. Default: `emoji` beside the database.
    #[serde(default)]
    pub emoji_dir: Option<PathBuf>,
    /// Largest accepted upload, in bytes.
    #[serde(default = "default_max_upload")]
    pub max_upload_bytes: u64,
    /// Optional Web Push (`[push]`). Unset means push is off and its routes 404.
    #[serde(default)]
    pub push: Option<PushConfig>,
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

fn default_bind() -> String {
    "127.0.0.1:7680".to_string()
}

fn default_poll_ms() -> u64 {
    250
}

fn default_session_ttl() -> u64 {
    3600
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

    fn validate(&mut self) -> Result<()> {
        if self.max_upload_bytes == 0 {
            bail!("max_upload_bytes must be greater than 0");
        }
        if self.session_ttl_secs == 0 {
            bail!("session_ttl_secs must be greater than 0");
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
        assert!(cfg.push.is_none(), "push is off unless configured");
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
        let cfg = Config::from_toml(&format!(
            "{MIN}files_dir = \"/srv/up\"\nmax_upload_bytes = 10\n"
        ))
        .unwrap();
        assert_eq!(cfg.files_dir(), PathBuf::from("/srv/up"));
        assert_eq!(cfg.max_upload_bytes, 10);
        let cfg = Config::from_toml(&format!("{MIN}emoji_dir = \"/srv/emoji\"\n")).unwrap();
        assert_eq!(cfg.emoji_dir(), PathBuf::from("/srv/emoji"));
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
