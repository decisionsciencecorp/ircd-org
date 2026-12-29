//! ircd-history: a history sidecar for dsc-ircd.
//!
//! It tails dsc-ircd's local NDJSON event log (`docs/EVENT-LOG.md` in the
//! ircd repository), keeps DMs, thread replies, reactions, and channel
//! membership in its own SQLite database, and serves them over a small
//! authenticated JSON API. On top of that it keeps read markers, an
//! activity feed, a full-text index, uploaded files, edits and deletes,
//! pins, saved messages, per-conversation drafts, group-DM metadata, custom
//! emoji, user groups for `@handle` mentions, per-conversation mutes and
//! do-not-disturb preferences, custom sidebar sections, conversation
//! bookmarks (with channel operator status from org-mode `JOIN` / `OP` /
//! `DEOP` records), channel descriptions and archive state (from `ARCHIVE` /
//! `UNARCHIVE` records; archived channels are read-only), user profiles
//! (display name, title, bio, time zone, avatar, custom status), and Web Push notifications for DMs, mentions,
//! and `@channel` / `@here` broadcasts (held back by mutes and DND). With the daemon's
//! session secret it also mints IRC session tickets, so a reloaded browser
//! signs back in without a password,
//! and (with `irc_upstream`) posts scheduled messages as an ordinary IRC
//! client signed in with such a ticket.
//! It never writes to the event log and never reads dsc-ircd's own history
//! database.

pub mod activity;
pub mod api;
pub mod auth;
pub mod bookmarks;
pub mod channel_meta;
pub mod clock;
pub mod config;
pub mod drafts;
pub mod edits;
pub mod emoji;
pub mod files;
pub mod group_dms;
pub mod groups;
pub mod ingest;
pub mod messages;
pub mod ops;
pub mod pins;
pub mod prefs;
pub mod profiles;
pub mod push;
pub mod quotes;
pub mod saves;
pub mod scheduled;
pub mod search;
pub mod sections;
pub mod store;
pub mod threads;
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

/// A running sidecar: HTTP server, ingest thread, (with `[push]`) the push
/// delivery task, and (with `irc_upstream`) the scheduled-send worker.
pub struct Running {
    addr: SocketAddr,
    shutdown: oneshot::Sender<()>,
    server: JoinHandle<std::io::Result<()>>,
    ingest: ingest::IngestHandle,
    push: Option<push::Worker>,
    scheduled: Option<scheduled::Worker>,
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
        if let Some(worker) = self.scheduled {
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
    groups::sync_config(&api_conn, &cfg.groups)?;
    let ingest_conn = store::open(&cfg.db)?;
    let files_dir = cfg.files_dir();
    files::prepare_dir(&files_dir)?;
    let emoji_dir = cfg.emoji_dir();
    emoji::prepare_dir(&emoji_dir)?;
    let avatars_dir = cfg.avatars_dir();
    profiles::prepare_dir(&avatars_dir)?;
    let push = match &cfg.push {
        Some(p) => Some(Arc::new(push::Push::from_config(p)?)),
        None => {
            // Nothing would ever send what an earlier [push] setup queued.
            push::clear_outbox(&api_conn)?;
            None
        }
    };
    let tickets = match &cfg.session_secret_file {
        Some(path) => Some(auth::TicketKey::load(path)?),
        None => None,
    };
    let mut sessions = auth::Sessions::new(Duration::from_secs(cfg.session_ttl_secs))
        .with_remember_ttl(Duration::from_secs(cfg.remember_ttl_secs));
    if cfg.persist_sessions {
        sessions = sessions.with_store(store::open(&cfg.db)?, auth::unix_now())?;
    } else {
        // Memory-only: forget rows from an earlier persist_sessions setup.
        store::sessions_clear(&api_conn)?;
    }
    // Scheduled send: its own connection and its own copy of the ticket key.
    // Rows a crashed worker left half-sent are marked failed, never resent.
    let scheduled_parts = match scheduled::Upstream::from_config(cfg)? {
        Some(upstream) => {
            let secret = cfg
                .session_secret_file
                .as_ref()
                .context("irc_upstream needs session_secret_file")?;
            let key = auth::TicketKey::load(secret)?;
            let conn = store::open(&cfg.db)?;
            let interrupted = scheduled::recover(&conn)?;
            if interrupted > 0 {
                tracing::warn!(interrupted, "scheduled messages interrupted by a restart");
            }
            let ctx = scheduled::Ctx::new(conn, upstream, key, cfg.irc_ticket_ttl_secs);
            Some((Arc::new(scheduled::Scheduler::new()), ctx))
        }
        None => None,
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
    let (scheduler, scheduled_worker) = match scheduled_parts {
        Some((sched, ctx)) => {
            let worker = scheduled::spawn_worker(ctx, Arc::clone(&sched));
            (Some(sched), Some(worker))
        }
        None => (None, None),
    };
    let state = Arc::new(api::AppState {
        db: Mutex::new(api_conn),
        sessions,
        accounts,
        cors_origin: cfg.cors_origin.clone(),
        files_dir,
        emoji_dir,
        avatars_dir,
        max_upload_bytes: cfg.max_upload_bytes,
        push,
        tickets,
        irc_ticket_ttl_secs: cfg.irc_ticket_ttl_secs,
        scheduled: scheduler,
        groups: groups::Settings::from_config(cfg),
    });
    let state_tickets = state.tickets.is_some();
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
        tickets = state_tickets,
        scheduled = scheduled_worker.is_some(),
        persist_sessions = cfg.persist_sessions,
        "ircd-history listening"
    );
    Ok(Running {
        addr,
        shutdown: tx,
        server,
        ingest,
        push: push_worker,
        scheduled: scheduled_worker,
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
        let avatars = dir.path().join("db").join("avatars");
        let mode = std::fs::metadata(avatars).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700, "avatar directory is private");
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
    async fn start_checks_the_session_secret() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = cfg(dir.path());
        let key = dir.path().join("session.key");
        cfg.session_secret_file = Some(key.clone());
        assert!(start(&cfg).await.is_err(), "missing secret file");
        // Test-only bytes; never a real secret.
        std::fs::write(&key, b"test-only-session-secret-0123456789abcdef").unwrap();
        std::fs::set_permissions(&key, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(start(&cfg).await.is_err(), "group/world readable secret");
        std::fs::set_permissions(&key, std::fs::Permissions::from_mode(0o600)).unwrap();
        cfg.persist_sessions = true;
        start(&cfg).await.unwrap().stop().await.unwrap();
        assert_eq!(
            std::fs::metadata(&key).unwrap().permissions().mode() & 0o777,
            0o600,
            "never chmodded"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn start_with_scheduled_send() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = cfg(dir.path());
        cfg.irc_upstream = Some("irc://127.0.0.1:9".into());
        cfg.irc_upstream_insecure = true;
        // Without the ticket key, the worker cannot sign in: refused.
        assert!(start(&cfg).await.is_err());
        let key = dir.path().join("session.key");
        // Test-only bytes; never a real secret.
        std::fs::write(&key, b"test-only-session-secret-0123456789abcdef").unwrap();
        std::fs::set_permissions(&key, std::fs::Permissions::from_mode(0o600)).unwrap();
        cfg.session_secret_file = Some(key);
        let running = start(&cfg).await.unwrap();
        running.stop().await.unwrap();
        // A CA file that does not exist is refused at startup.
        cfg.irc_upstream = Some("ircs://127.0.0.1:9".into());
        cfg.irc_ca_file = Some(dir.path().join("missing.pem"));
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
