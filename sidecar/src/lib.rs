//! ircd-history: a history sidecar for dsc-ircd.
//!
//! It tails dsc-ircd's local NDJSON event log (`docs/EVENT-LOG.md` in the
//! ircd repository), keeps DMs, thread replies, reactions, and channel
//! membership in its own SQLite database, and serves them over a small
//! authenticated JSON API. On top of that it keeps read markers, an
//! activity feed, a full-text index, uploaded files, edits and deletes,
//! pins, saved messages, group-DM metadata, custom emoji, and Web Push notifications for
//! DMs and mentions.
//! It never writes to the event log and never reads dsc-ircd's own history
//! database.

pub mod activity;
pub mod api;
pub mod auth;
pub mod clock;
pub mod config;
pub mod edits;
pub mod emoji;
pub mod files;
pub mod group_dms;
pub mod ingest;
pub mod messages;
pub mod pins;
pub mod push;
pub mod saves;
pub mod search;
pub mod store;
pub mod unread;

#[cfg(test)]
pub(crate) mod testutil;

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

pub use config::Config;

/// A running sidecar: HTTP server, ingest thread, and (with `[push]`) the
/// push delivery task.
pub struct Running {
    addr: SocketAddr,
    shutdown: oneshot::Sender<()>,
    server: JoinHandle<std::io::Result<()>>,
    ingest: ingest::IngestHandle,
    push: Option<push::Worker>,
}

impl Running {
    /// The bound HTTP address (useful with port 0).
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// Stop accepting requests, finish in-flight ones, and stop ingest and
    /// push delivery.
    pub async fn stop(self) -> Result<()> {
        let _ = self.shutdown.send(());
        let served = self.server.await.context("join http server")?;
        if let Some(worker) = self.push {
            worker.stop().await;
        }
        let ingest = self.ingest;
        tokio::task::spawn_blocking(move || ingest.stop())
            .await
            .context("join ingest thread")?;
        served.context("http server")?;
        Ok(())
    }
}

/// Open the database, load accounts, bind, and start serving and ingesting.
pub async fn start(cfg: &Config) -> Result<Running> {
    let accounts = auth::Accounts::load(&cfg.accounts_file)?;
    if accounts.is_empty() {
        tracing::warn!("no accounts configured; nobody can log in");
    }
    let api_conn = store::open(&cfg.db)?;
    let ingest_conn = store::open(&cfg.db)?;
    let files_dir = cfg.files_dir();
    files::prepare_dir(&files_dir)?;
    let emoji_dir = cfg.emoji_dir();
    emoji::prepare_dir(&emoji_dir)?;
    let push = match &cfg.push {
        Some(p) => Some(Arc::new(push::Push::from_config(p)?)),
        None => {
            // Nothing would ever send what an earlier [push] setup queued.
            push::clear_outbox(&api_conn)?;
            None
        }
    };
    let push_conn = if push.is_some() {
        Some(store::open(&cfg.db)?)
    } else {
        None
    };
    let listener = TcpListener::bind(cfg.bind.as_str())
        .await
        .with_context(|| format!("bind {}", cfg.bind))?;
    let addr = listener.local_addr()?;
    let ingest = ingest::spawn(
        cfg.event_log.clone(),
        ingest_conn,
        Duration::from_millis(cfg.poll_ms),
    )?;
    let push_worker = match (&push, push_conn) {
        (Some(p), Some(conn)) => Some(push::spawn_worker(
            Arc::clone(p),
            conn,
            push::poll_interval(cfg.poll_ms),
        )),
        _ => None,
    };
    let state = Arc::new(api::AppState {
        db: Mutex::new(api_conn),
        sessions: auth::Sessions::new(Duration::from_secs(cfg.session_ttl_secs)),
        accounts,
        cors_origin: cfg.cors_origin.clone(),
        files_dir,
        emoji_dir,
        max_upload_bytes: cfg.max_upload_bytes,
        push,
    });
    let app = api::router(state);
    let (tx, rx) = oneshot::channel::<()>();
    let server = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = rx.await;
            })
            .await
    });
    tracing::info!(
        %addr,
        log = %cfg.event_log.display(),
        push = push_worker.is_some(),
        "ircd-history listening"
    );
    Ok(Running {
        addr,
        shutdown: tx,
        server,
        ingest,
        push: push_worker,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(dir: &std::path::Path) -> Config {
        std::fs::write(
            dir.join("accounts.toml"),
            "[[accounts]]\nname = \"alice\"\npassword = \"pw\"\n",
        )
        .unwrap();
        Config::from_toml(&format!(
            "bind = \"127.0.0.1:0\"\nevent_log = \"{0}/events.ndjson\"\n\
             db = \"{0}/db/h.sqlite3\"\naccounts_file = \"{0}/accounts.toml\"\npoll_ms = 10\n",
            dir.display()
        ))
        .unwrap()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn start_and_stop() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = cfg(dir.path());
        let running = start(&cfg).await.unwrap();
        assert_ne!(running.addr().port(), 0);
        running.stop().await.unwrap();
        use std::os::unix::fs::PermissionsExt;
        let files = dir.path().join("db").join("files");
        let mode = std::fs::metadata(files).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700, "files directory is private");
        let emoji = dir.path().join("db").join("emoji");
        let mode = std::fs::metadata(emoji).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700, "emoji directory is private");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn start_with_push_creates_a_private_key() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = cfg(dir.path());
        let key = dir.path().join("push").join("vapid.pem");
        cfg.push = Some(config::PushConfig {
            vapid_key_file: key.clone(),
            subject: "mailto:ops@example.test".into(),
            push_preview: false,
            allow_insecure_endpoints: false,
        });
        let running = start(&cfg).await.unwrap();
        running.stop().await.unwrap();
        let mode = std::fs::metadata(&key).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "VAPID key is private");
        // The same key is used again on the next start.
        let pem = std::fs::read(&key).unwrap();
        start(&cfg).await.unwrap().stop().await.unwrap();
        assert_eq!(std::fs::read(&key).unwrap(), pem);

        // A key file others can read is refused at startup.
        std::fs::set_permissions(&key, std::fs::Permissions::from_mode(0o640)).unwrap();
        assert!(start(&cfg).await.is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn start_fails_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let mut bad = cfg(dir.path());
        bad.accounts_file = dir.path().join("missing.toml");
        assert!(start(&bad).await.is_err());

        let mut bad = cfg(dir.path());
        bad.bind = "not an address".into();
        assert!(start(&bad).await.is_err());

        let mut empty = cfg(dir.path());
        std::fs::write(dir.path().join("none.toml"), "").unwrap();
        empty.accounts_file = dir.path().join("none.toml");
        let running = start(&empty).await.unwrap();
        running.stop().await.unwrap();
    }
}
