//! toight-sidecar: the Toight service that runs beside dsc-ircd.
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
//! client signed in with such a ticket. A long-poll change feed tells
//! signed-in clients which shared data to refetch. Personal reminders fire
//! from a background worker (held back by do-not-disturb and quiet hours).
//! Channel renames (org-mode `RENAME` records) move every channel-keyed row
//! to the new name and keep the old names as aliases.
//! Link previews are fetched by another background worker behind an SSRF
//! guard and served from the sidecar, so browsers never contact linked sites.
//! With `[retention] messages_days`, messages older than the window are
//! removed at startup (before the API serves) and hourly, and never stored
//! by ingest; the event log itself is not rewritten.
//! It never writes to the event log and never reads dsc-ircd's own history
//! database.

pub mod activity;
pub mod api;
pub mod auth;
pub mod bookmarks;
pub mod changes;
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
pub mod previews;
pub mod profiles;
pub mod push;
pub mod quotes;
pub mod reminders;
pub mod renames;
pub mod retention;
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
    reminders: reminders::Worker,
    previews: Option<previews::Worker>,
    retention: Option<retention::Worker>,
    changes: Arc<changes::Hub>,
}

impl Running {
    /// The bound HTTP address (useful with port 0).
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// Stop accepting requests, finish in-flight ones, and stop ingest and
    /// push delivery.
    pub async fn stop(self) -> Result<()> {
        // Answer every waiting change poll now so graceful shutdown is not
        // held up by long polls.
        self.changes.close();
        let _ = self.shutdown.send(());
        let served = self.server.await.context("join http server")?;
        if let Some(worker) = self.push {
            worker.stop().await;
        }
        if let Some(worker) = self.scheduled {
            worker.stop().await;
        }
        self.reminders.stop().await;
        if let Some(worker) = self.previews {
            worker.stop().await;
        }
        if let Some(worker) = self.retention {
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
    // Retention: store the window before ingest starts (ingest applies the
    // cutoff too), and sweep before anything is bound or served, so a
    // restored or older database is trimmed before the first request.
    let messages_days = cfg.retention.messages_days;
    retention::configure(&api_conn, messages_days)?;
    retention::warn_on_mismatch(&cfg.accounts_file, messages_days);
    let retention_conn = if messages_days > 0 {
        let conn = retention::startup_sweep(store::open(&cfg.db)?, cfg.event_log.clone())
            .await
            .context("retention startup sweep")?;
        Some(conn)
    } else {
        None
    };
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
    // Reminders fire whether or not push is configured (in-app first).
    let reminders_conn = store::open(&cfg.db)?;
    let push_conn = if push.is_some() {
        Some(store::open(&cfg.db)?)
    } else {
        None
    };
    // Link previews: a worker with its own connection, woken by ingest.
    let previews_on = cfg.link_previews.enabled;
    let previews_conn = if previews_on {
        Some(store::open(&cfg.db)?)
    } else {
        // Nothing would ever run what an earlier setup queued.
        previews::clear_jobs(&api_conn)?;
        None
    };
    if cfg.link_previews.allow_private {
        tracing::warn!("link_previews.allow_private is on: previews may fetch private addresses (testing only)");
    }
    let previews_wake = previews_on.then(|| Arc::new(tokio::sync::Notify::new()));
    let listener = TcpListener::bind(cfg.bind.as_str())
        .await
        .with_context(|| format!("bind {}", cfg.bind))?;
    let addr = listener.local_addr()?;
    let changes = Arc::new(changes::Hub::new());
    let previews_worker = match (&previews_wake, previews_conn) {
        (Some(wake), Some(conn)) => Some(previews::spawn_worker(
            conn,
            previews::Settings {
                allow_private: cfg.link_previews.allow_private,
                own_origin: cfg.cors_origin.clone(),
            },
            Arc::clone(&changes),
            Arc::clone(wake),
        )?),
        _ => None,
    };
    let ingest = ingest::spawn_with(
        cfg.event_log.clone(),
        ingest_conn,
        Duration::from_millis(cfg.poll_ms),
        Some(Arc::clone(&changes)),
        previews_wake,
    )?;
    let push_worker = match (&push, push_conn) {
        (Some(p), Some(conn)) => Some(push::spawn_worker(
            Arc::clone(p),
            conn,
            push::poll_interval(cfg.poll_ms),
        )),
        _ => None,
    };
    let reminders_worker =
        reminders::spawn_worker(reminders_conn, Arc::clone(&changes), push.is_some());
    let retention_worker =
        retention_conn.map(|conn| retention::spawn_worker(conn, cfg.event_log.clone()));
    let (scheduler, scheduled_worker) = match scheduled_parts {
        Some((sched, ctx)) => {
            let ctx = ctx.with_changes(Arc::clone(&changes));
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
        changes: Arc::clone(&changes),
        link_previews: previews_on,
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
        link_previews = previews_worker.is_some(),
        retention_messages_days = messages_days,
        "toight-sidecar listening"
    );
    Ok(Running {
        addr,
        shutdown: tx,
        server,
        ingest,
        push: push_worker,
        scheduled: scheduled_worker,
        reminders: reminders_worker,
        previews: previews_worker,
        retention: retention_worker,
        changes,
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
    async fn stop_answers_waiting_change_polls() {
        use serde_json::Value;
        let dir = tempfile::tempdir().unwrap();
        let running = start(&cfg(dir.path())).await.unwrap();
        let base = format!("http://{}", running.addr());
        let http = reqwest::Client::new();
        let text = http
            .post(format!("{base}/v1/session"))
            .header("content-type", "application/json")
            .body(r#"{"account":"alice","password":"pw"}"#)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let login: Value = serde_json::from_str(&text).unwrap();
        let auth = format!("Bearer {}", login["token"].as_str().unwrap());
        let text = http
            .get(format!("{base}/v1/changes"))
            .header("authorization", auth.clone())
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let first: Value = serde_json::from_str(&text).unwrap();
        let url = format!(
            "{base}/v1/changes?since={}&wait=25",
            first["cursor"].as_str().unwrap()
        );
        let poll = tokio::spawn({
            let http = http.clone();
            async move {
                http.get(url)
                    .header("authorization", auth)
                    .send()
                    .await
                    .unwrap()
                    .text()
                    .await
                    .unwrap()
            }
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        let started = std::time::Instant::now();
        running.stop().await.unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "a waiting long poll does not hold up shutdown"
        );
        let body: Value = serde_json::from_str(&poll.await.unwrap()).unwrap();
        assert_eq!(body["changes"], serde_json::json!([]));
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
    async fn retention_sweeps_before_the_api_serves() {
        use serde_json::Value;
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = cfg(dir.path());
        // A database restored with an old message and a fresh one; the event
        // log holds nothing yet.
        let old = clock::format_ts(push::now_ms() - 100 * retention::DAY_MS);
        let new = clock::format_ts(push::now_ms());
        {
            let conn = store::open(&cfg.db).unwrap();
            for (id, ts) in [("j1", &old), ("c1", &old), ("c2", &new)] {
                let command = if id == "j1" { "JOIN" } else { "PRIVMSG" };
                let line = serde_json::json!({
                    "v": 1, "ts": ts, "msgid": id, "command": command,
                    "prefix": "alice!u@h", "account": "alice", "target": "#lab",
                    "text": "hello", "tags": {},
                });
                ingest::apply_line(&conn, line.to_string().as_bytes()).unwrap();
            }
            assert!(store::get_message(&conn, "c1").unwrap().is_some());
        }
        cfg.retention.messages_days = 30;
        let running = start(&cfg).await.unwrap();
        // start() returns after the startup sweep and before any request.
        {
            let conn = store::open(&cfg.db).unwrap();
            assert!(store::get_message(&conn, "c1").unwrap().is_none());
            assert!(store::get_message(&conn, "c2").unwrap().is_some());
            assert!(
                store::is_member(&conn, "#lab", "alice").unwrap(),
                "state kept"
            );
        }
        let base = format!("http://{}", running.addr());
        let http = reqwest::Client::new();
        let text = http
            .post(format!("{base}/v1/session"))
            .header("content-type", "application/json")
            .body(r#"{"account":"alice","password":"pw"}"#)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        let login: Value = serde_json::from_str(&text).unwrap();
        let auth = format!("Bearer {}", login["token"].as_str().unwrap());
        let status = http
            .get(format!("{base}/v1/messages/c1/context"))
            .header("authorization", auth.clone())
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(status, reqwest::StatusCode::NOT_FOUND);
        let status = http
            .get(format!("{base}/v1/messages/c2/context"))
            .header("authorization", auth)
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(status, reqwest::StatusCode::OK);
        running.stop().await.unwrap();

        // Turning retention off keeps everything that is left.
        cfg.retention.messages_days = 0;
        start(&cfg).await.unwrap().stop().await.unwrap();
        let conn = store::open(&cfg.db).unwrap();
        assert!(store::get_message(&conn, "c2").unwrap().is_some());
        assert_eq!(retention::messages_days(&conn).unwrap(), 0);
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
