//! Shared fixtures for handler unit tests (test builds only).

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::header::AUTHORIZATION;
use axum::http::{HeaderMap, Request, StatusCode};
use axum::Router;
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::api::{router, AppState};
use crate::auth::{Accounts, Sessions};
use crate::ingest::{self, Applied};
use crate::store;

pub const ACCOUNTS: &str = "[[accounts]]\nname = \"alice\"\npassword = \"alice-pw\"\n\
                            [[accounts]]\nname = \"bob\"\npassword = \"bob-pw\"\n\
                            [[accounts]]\nname = \"carol\"\npassword = \"carol-pw\"\n";

/// Upload cap used by [`Fx::new`].
pub const TEST_MAX_UPLOAD: u64 = 1024;

/// An event-log record. DMs (target not starting with `#`) get
/// `target_account` set to the target.
pub fn rec(
    msgid: &str,
    command: &str,
    account: &str,
    target: &str,
    text: &str,
    tags: Value,
) -> Value {
    let mut v = json!({
        "v": 1,
        "ts": "2026-12-28T15:04:05.123Z",
        "msgid": msgid,
        "command": command,
        "prefix": format!("{account}!u@h"),
        "account": account,
        "target": target,
        "text": text,
        "tags": tags,
    });
    if !target.starts_with('#') {
        v["target_account"] = Value::from(target);
    }
    v
}

/// An app over an empty temp database with alice, bob, and carol.
pub struct Fx {
    pub _dir: tempfile::TempDir,
    pub app: Router,
    pub state: Arc<AppState>,
}

impl Fx {
    pub fn new() -> Self {
        Self::build(ACCOUNTS, None, false, Default::default())
    }

    /// Like [`Fx::new`], with `[e2ee]` on and `max_devices`.
    pub fn with_e2ee(max_devices: u32) -> Self {
        Self::build_with(
            ACCOUNTS,
            None,
            false,
            Default::default(),
            Some(Arc::new(crate::e2ee::Directory::new(max_devices))),
        )
    }

    /// Like [`Fx::new`], with Web Push configured.
    pub fn with_push(push: Arc<crate::push::Push>) -> Self {
        Self::build(ACCOUNTS, Some(push), false, Default::default())
    }

    /// Like [`Fx::new`], with a different accounts file (passwords must be
    /// `<name>-pw` for [`Fx::login`]).
    pub fn with_accounts(accounts: &str) -> Self {
        Self::build(accounts, None, false, Default::default())
    }

    /// Like [`Fx::new`], with scheduled send turned on (the routes answer;
    /// tests drive the worker themselves).
    pub fn with_scheduled() -> Self {
        Self::build(ACCOUNTS, None, true, Default::default())
    }

    /// Like [`Fx::new`], with user group settings (admins, threshold).
    pub fn with_groups(groups: crate::groups::Settings) -> Self {
        Self::build(ACCOUNTS, None, false, groups)
    }

    /// The database file, for a second connection (a worker's).
    pub fn db_path(&self) -> std::path::PathBuf {
        self._dir.path().join("db").join("h.sqlite3")
    }

    fn build(
        accounts: &str,
        push: Option<Arc<crate::push::Push>>,
        scheduled: bool,
        groups: crate::groups::Settings,
    ) -> Self {
        Self::build_with(accounts, push, scheduled, groups, None)
    }

    fn build_with(
        accounts: &str,
        push: Option<Arc<crate::push::Push>>,
        scheduled: bool,
        groups: crate::groups::Settings,
        e2ee: Option<Arc<crate::e2ee::Directory>>,
    ) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let conn = store::open(&dir.path().join("db").join("h.sqlite3")).unwrap();
        let files_dir = dir.path().join("db").join("files");
        crate::files::prepare_dir(&files_dir).unwrap();
        let emoji_dir = dir.path().join("db").join("emoji");
        crate::emoji::prepare_dir(&emoji_dir).unwrap();
        let avatars_dir = dir.path().join("db").join("avatars");
        crate::profiles::prepare_dir(&avatars_dir).unwrap();
        let state = Arc::new(AppState {
            db: Mutex::new(conn),
            sessions: Sessions::new(Duration::from_secs(60)),
            accounts: Accounts::from_toml(accounts).unwrap(),
            cors_origin: None,
            files_dir,
            emoji_dir,
            avatars_dir,
            max_upload_bytes: TEST_MAX_UPLOAD,
            push,
            tickets: None,
            irc_ticket_ttl_secs: 300,
            scheduled: scheduled.then(|| Arc::new(crate::scheduled::Scheduler::new())),
            groups,
            changes: Arc::new(crate::changes::Hub::new()),
            link_previews: true,
            e2ee,
        });
        Self {
            _dir: dir,
            app: router(Arc::clone(&state)),
            state,
        }
    }

    /// Apply one record as ingest would.
    pub fn feed(&self, v: Value) -> Applied {
        let conn = self.state.db.lock().unwrap();
        ingest::apply_line(&conn, v.to_string().as_bytes()).unwrap()
    }

    pub async fn login(&self, who: &str) -> String {
        let (s, b) = self
            .send(
                "POST",
                "/v1/session",
                None,
                Some(json!({"account": who, "password": format!("{who}-pw")})),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        b["token"].as_str().unwrap().to_string()
    }

    pub async fn raw(&self, req: Request<Body>) -> (StatusCode, HeaderMap, Vec<u8>) {
        let resp = self.app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let headers = resp.headers().clone();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, headers, bytes.to_vec())
    }

    pub async fn request(
        &self,
        method: &str,
        uri: &str,
        token: Option<&str>,
        body: Body,
    ) -> (StatusCode, Value) {
        let mut b = Request::builder().method(method).uri(uri);
        if let Some(t) = token {
            b = b.header(AUTHORIZATION, format!("Bearer {t}"));
        }
        let (status, _, bytes) = self.raw(b.body(body).unwrap()).await;
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        (status, value)
    }

    pub async fn send(
        &self,
        method: &str,
        uri: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let body = match body {
            Some(v) => Body::from(v.to_string()),
            None => Body::empty(),
        };
        self.request(method, uri, token, body).await
    }

    pub async fn get(&self, uri: &str, token: Option<&str>) -> (StatusCode, Value) {
        self.send("GET", uri, token, None).await
    }
}
