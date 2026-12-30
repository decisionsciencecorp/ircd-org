//! JSON query API (see `docs/API.md`).

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::{Path, Query, Request, State};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_EXPOSE_HEADERS, ACCESS_CONTROL_MAX_AGE, ACCESS_CONTROL_REQUEST_METHOD,
    AUTHORIZATION, ORIGIN, VARY, WWW_AUTHENTICATE,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use rusqlite::Connection;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::{unix_now, Accounts, LoginError, Sessions, TicketKey};
use crate::store::{self, Conv};

/// Default page size for message lists.
pub const DEFAULT_LIMIT: u32 = 50;
/// Largest page size a caller may ask for.
pub const MAX_LIMIT: u32 = 200;
/// Most msgids accepted by one channel tags request.
pub const MAX_TAG_IDS: usize = 100;
/// Longest account, channel, or msgid accepted in a path or query.
pub const MAX_NAME_LEN: usize = 256;

/// Shared state behind every handler.
pub struct AppState {
    pub db: Mutex<Connection>,
    pub sessions: Sessions,
    pub accounts: Accounts,
    pub cors_origin: Option<String>,
    /// Directory holding uploaded files (`0700`).
    pub files_dir: PathBuf,
    /// Directory holding custom emoji images (`0700`).
    pub emoji_dir: PathBuf,
    /// Directory holding profile avatar images (`0700`).
    pub avatars_dir: PathBuf,
    /// Largest accepted upload body.
    pub max_upload_bytes: u64,
    /// Web Push key and settings; `None` when `[push]` is not configured.
    pub push: Option<Arc<crate::push::Push>>,
    /// IRC session ticket key (`session_secret_file`); `None` means
    /// password-only sign-in and `/v1/session/irc-ticket` answers 404.
    pub tickets: Option<TicketKey>,
    /// Lifetime of a minted IRC ticket, in seconds.
    pub irc_ticket_ttl_secs: u64,
    /// Scheduled send (`irc_upstream`); `None` means `/v1/scheduled`
    /// answers 404. Wakes the delivery worker.
    pub scheduled: Option<Arc<crate::scheduled::Scheduler>>,
    /// User group admins and the broadcast confirm threshold.
    pub groups: crate::groups::Settings,
    /// The change feed (`GET /v1/changes`); also handed to ingest and the
    /// scheduled-send worker.
    pub changes: Arc<crate::changes::Hub>,
    /// `[link_previews] enabled`: reported as `available` by
    /// `GET /v1/preferences/link-previews`.
    pub link_previews: bool,
    /// Incoming webhooks (`[[integrations]]`): `POST /v1/hooks/{name}`,
    /// the integration flag on people and profiles. Empty when none.
    pub hooks: Arc<crate::hooks::Hooks>,
}

/// A JSON error response: `{"error": "..."}`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ApiError {
    pub status: StatusCode,
    pub message: &'static str,
}

impl ApiError {
    pub const fn new(status: StatusCode, message: &'static str) -> Self {
        Self { status, message }
    }

    pub(crate) fn unauthorized() -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "missing or invalid bearer token")
    }

    pub(crate) fn bad_request(message: &'static str) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }

    pub(crate) fn not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "not found")
    }

    pub(crate) fn internal() -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal error")
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut resp = (self.status, Json(json!({ "error": self.message }))).into_response();
        if self.status == StatusCode::UNAUTHORIZED {
            resp.headers_mut()
                .insert(WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        }
        resp
    }
}

pub type Shared = Arc<AppState>;
pub type ApiResult<T> = Result<T, ApiError>;

/// Build the router with CORS applied to every route.
pub fn router(state: Shared) -> Router {
    Router::new()
        .route("/health", get(health))
        .route(
            "/v1/session",
            axum::routing::post(login)
                .delete(logout)
                .layer(axum::extract::DefaultBodyLimit::max(4096)),
        )
        .route(
            "/v1/session/irc-ticket",
            axum::routing::post(irc_ticket).layer(axum::extract::DefaultBodyLimit::max(4096)),
        )
        .route("/v1/dms", get(list_dms))
        .route("/v1/dms/{peer}/messages", get(dm_messages))
        .route("/v1/channels/{channel}/tags", get(channel_tags))
        .route("/v1/threads/{msgid}", get(thread))
        .merge(crate::messages::routes())
        .merge(crate::unread::routes())
        .merge(crate::threads::routes())
        .merge(crate::activity::routes())
        .merge(crate::search::routes())
        .merge(crate::files::routes())
        .merge(crate::pins::routes())
        .merge(crate::saves::routes())
        .merge(crate::push::routes())
        .merge(crate::group_dms::routes())
        .merge(crate::emoji::routes())
        .merge(crate::drafts::routes())
        .merge(crate::scheduled::routes())
        .merge(crate::reminders::routes())
        .merge(crate::groups::routes())
        .merge(crate::prefs::routes())
        .merge(crate::sections::routes())
        .merge(crate::quotes::routes())
        .merge(crate::bookmarks::routes())
        .merge(crate::channel_meta::routes())
        .merge(crate::profiles::routes())
        .merge(crate::previews::routes())
        .merge(crate::renames::routes())
        .merge(crate::hooks::routes())
        .merge(crate::changes::routes())
        // After a successful mutating route: publish its change hint.
        .route_layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            crate::changes::hook,
        ))
        .fallback(fallback)
        .layer(middleware::from_fn_with_state(Arc::clone(&state), cors))
        .with_state(state)
}

async fn fallback() -> ApiError {
    ApiError::not_found()
}

/// Adds CORS headers only for the one configured origin and answers
/// preflight requests. With no origin configured, nothing is added.
async fn cors(State(st): State<Shared>, req: Request, next: Next) -> Response {
    let Some(allowed) = st.cors_origin.as_deref() else {
        return next.run(req).await;
    };
    let origin_ok = req
        .headers()
        .get(ORIGIN)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|o| o == allowed);
    let allow = HeaderValue::from_str(allowed).ok();
    let preflight = req.method() == Method::OPTIONS
        && req.headers().contains_key(ACCESS_CONTROL_REQUEST_METHOD);
    let mut resp = if preflight {
        let mut r = StatusCode::NO_CONTENT.into_response();
        if origin_ok {
            let h = r.headers_mut();
            h.insert(
                ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE"),
            );
            h.insert(
                ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("authorization, content-type, x-dsc-client"),
            );
            h.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
        }
        r
    } else {
        next.run(req).await
    };
    if let (true, Some(allow)) = (origin_ok, allow) {
        let h = resp.headers_mut();
        h.insert(ACCESS_CONTROL_ALLOW_ORIGIN, allow);
        h.insert(
            ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("content-disposition"),
        );
    }
    resp.headers_mut()
        .append(VARY, HeaderValue::from_static("origin"));
    resp
}

/// Bearer token from the `Authorization` header, if well formed.
pub(crate) fn bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    (!token.is_empty()).then_some(token)
}

/// The authenticated account, or 401.
pub(crate) fn caller(st: &AppState, headers: &HeaderMap) -> ApiResult<String> {
    let token = bearer(headers).ok_or_else(ApiError::unauthorized)?;
    st.sessions
        .check(token, unix_now())
        .ok_or_else(ApiError::unauthorized)
}

/// Run a query on the blocking pool with the API connection.
pub(crate) async fn with_db<T, F>(st: &Shared, f: F) -> ApiResult<T>
where
    F: FnOnce(&Connection) -> anyhow::Result<T> + Send + 'static,
    T: Send + 'static,
{
    let st = Arc::clone(st);
    tokio::task::spawn_blocking(move || {
        let conn = st.db.lock().unwrap_or_else(|e| e.into_inner());
        f(&conn)
    })
    .await
    .map_err(|_| ApiError::internal())?
    .map_err(|e| {
        tracing::error!(error = %e, "query failed");
        ApiError::internal()
    })
}

/// Parse and clamp an optional `limit` query value.
pub fn clamp_limit(raw: Option<&str>) -> ApiResult<u32> {
    parse_limit(raw, DEFAULT_LIMIT, MAX_LIMIT)
}

/// Parse an optional `limit`, clamped to `1..=max`, `default` when absent.
pub fn parse_limit(raw: Option<&str>, default: u32, max: u32) -> ApiResult<u32> {
    let Some(raw) = raw.filter(|s| !s.is_empty()) else {
        return Ok(default);
    };
    let n: i64 = raw
        .parse()
        .map_err(|_| ApiError::bad_request("limit must be an integer"))?;
    Ok(n.clamp(1, i64::from(max)) as u32)
}

/// Parse a required `conv` value (`#channel` or `@peer`) for `me`.
pub(crate) fn parse_conv(raw: Option<&str>, me: &str) -> ApiResult<Conv> {
    let raw = raw
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("missing conv (use #channel or @peer)"))?;
    Conv::parse(raw, me).ok_or_else(|| ApiError::bad_request("bad conv (use #channel or @peer)"))
}

/// Parse a JSON request body. An empty body reads as `{}`.
pub(crate) fn json_body<T: DeserializeOwned>(body: &[u8]) -> ApiResult<T> {
    let body = if body.iter().all(u8::is_ascii_whitespace) {
        &b"{}"[..]
    } else {
        body
    };
    serde_json::from_slice(body).map_err(|_| ApiError::bad_request("bad JSON body"))
}

/// A msgid from a path or query: non-empty, bounded, no control characters.
pub(crate) fn check_msgid(s: &str) -> ApiResult<()> {
    check_name(s, "bad msgid")
}

pub(crate) fn check_name(s: &str, what: &'static str) -> ApiResult<()> {
    if s.is_empty() || s.len() > MAX_NAME_LEN || s.chars().any(char::is_control) {
        return Err(ApiError::bad_request(what));
    }
    Ok(())
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true }))
}

#[derive(Deserialize)]
struct LoginBody {
    account: String,
    password: String,
    /// "Stay signed in": the longer `remember_ttl_secs` lifetime.
    #[serde(default)]
    remember: bool,
}

/// A fresh IRC ticket for `account`, expiring after the configured ticket
/// lifetime or with the session, whichever is first. `None` without a key
/// or for an account name a ticket cannot carry.
fn mint_ticket(
    st: &AppState,
    account: &str,
    session_expires: u64,
    now: u64,
) -> Option<(String, u64)> {
    let key = st.tickets.as_ref()?;
    let exp = now
        .saturating_add(st.irc_ticket_ttl_secs)
        .min(session_expires);
    if exp <= now {
        return None;
    }
    key.mint(account, exp).map(|t| (t, exp - now))
}

async fn login(State(st): State<Shared>, body: Bytes) -> ApiResult<Json<Value>> {
    let req: LoginBody = serde_json::from_slice(&body)
        .map_err(|_| ApiError::bad_request("expected {\"account\", \"password\"}"))?;
    let st2 = Arc::clone(&st);
    let now = unix_now();
    // Blocking pool: the password check is constant-time over every account
    // and a persistent session is written to SQLite.
    let result = tokio::task::spawn_blocking(move || {
        st2.sessions.login(
            &st2.accounts,
            &req.account,
            &req.password,
            req.remember,
            now,
        )
    })
    .await
    .map_err(|_| ApiError::internal())?;
    match result {
        Ok(issued) => {
            tracing::info!(account = %issued.account, "session issued");
            let mut out = json!({
                "token": issued.token,
                "account": issued.account,
                "expires_in": issued.expires_in,
            });
            if let Some((ticket, ttl)) = mint_ticket(&st, &issued.account, issued.expires_at, now) {
                out["irc_ticket"] = Value::from(ticket);
                out["irc_ticket_expires_in"] = Value::from(ttl);
            }
            Ok(Json(out))
        }
        Err(LoginError::Invalid) => {
            tracing::warn!("login failed");
            Err(ApiError::new(
                StatusCode::UNAUTHORIZED,
                "invalid credentials",
            ))
        }
        Err(LoginError::RateLimited) => {
            tracing::warn!("login rate limited");
            Err(ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "too many failed logins; try later",
            ))
        }
        Err(LoginError::Full) => Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "too many sessions",
        )),
        Err(LoginError::Random) => Err(ApiError::internal()),
    }
}

/// `POST /v1/session/irc-ticket`: a fresh IRC ticket for the bearer's
/// account, so a reloaded page can sign in to IRC without the password.
async fn irc_ticket(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let token = bearer(&headers).ok_or_else(ApiError::unauthorized)?;
    let now = unix_now();
    let live = st
        .sessions
        .lookup(token, now)
        .ok_or_else(ApiError::unauthorized)?;
    if st.tickets.is_none() {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "session tickets are not configured",
        ));
    }
    let (ticket, ttl) = mint_ticket(&st, &live.account, live.expires_at, now).ok_or_else(|| {
        ApiError::new(
            StatusCode::CONFLICT,
            "this account cannot use session tickets",
        )
    })?;
    Ok(Json(json!({
        "ticket": ticket,
        "account": live.account,
        "expires_in": ttl,
    })))
}

async fn logout(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<StatusCode> {
    caller(&st, &headers)?;
    if let Some(token) = bearer(&headers) {
        st.sessions.revoke(token);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn list_dms(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let rows = with_db(&st, move |c| store::list_dms(c, &me)).await?;
    Ok(Json(json!({ "conversations": rows })))
}

#[derive(Deserialize)]
struct PageQuery {
    before: Option<String>,
    limit: Option<String>,
}

async fn dm_messages(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(peer): Path<String>,
    Query(q): Query<PageQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    check_name(&peer, "bad peer account")?;
    let limit = clamp_limit(q.limit.as_deref())?;
    let before = q.before.filter(|b| !b.is_empty());
    if let Some(b) = &before {
        check_name(b, "bad before cursor")?;
    }
    let peer_for_query = peer.clone();
    let page = with_db(&st, move |c| {
        store::dm_page(c, &me, &peer_for_query, before.as_deref(), limit)
    })
    .await?
    .ok_or_else(ApiError::not_found)?;
    Ok(Json(json!({
        "peer": peer,
        "messages": page.messages,
        "has_more": page.has_more,
    })))
}

#[derive(Deserialize)]
struct TagsQuery {
    msgids: Option<String>,
}

async fn channel_tags(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(channel): Path<String>,
    Query(q): Query<TagsQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    check_name(&channel, "bad channel")?;
    if !channel.starts_with('#') {
        return Err(ApiError::bad_request("channel must start with #"));
    }
    let mut ids: Vec<String> = Vec::new();
    for id in q.msgids.as_deref().unwrap_or("").split(',') {
        let id = id.trim();
        if id.is_empty() || ids.iter().any(|x| x == id) {
            continue;
        }
        check_name(id, "bad msgid")?;
        ids.push(id.to_string());
    }
    if ids.len() > MAX_TAG_IDS {
        return Err(ApiError::bad_request("too many msgids"));
    }
    let chan = channel.clone();
    let result = with_db(&st, move |c| {
        // An earlier name of a renamed channel means the channel.
        let chan = crate::renames::current(c, &chan)?.unwrap_or(chan);
        if !store::is_member(c, &chan, &me)? {
            return Ok(None);
        }
        store::channel_tags(c, &chan, &ids, &me).map(Some)
    })
    .await?;
    let Some(items) = result else {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "not a member of this channel",
        ));
    };
    Ok(Json(json!({ "channel": channel, "messages": items })))
}

#[derive(Deserialize)]
struct ThreadQuery {
    limit: Option<String>,
}

async fn thread(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(msgid): Path<String>,
    Query(q): Query<ThreadQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    check_name(&msgid, "bad msgid")?;
    let limit = clamp_limit(q.limit.as_deref())?;
    let (t, following) = with_db(&st, move |c| {
        let Some(t) = store::thread(c, &me, &msgid, limit)? else {
            return Ok(None);
        };
        // The follow state of the thread this message belongs to.
        let root = t.parent.reply_to.as_deref().unwrap_or(&t.parent.msgid);
        let following = crate::threads::is_following(c, &me, root)?;
        Ok(Some((t, following)))
    })
    .await?
    .ok_or_else(ApiError::not_found)?;
    let mut body = json!(t);
    body["following"] = Value::from(following);
    Ok(Json(body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request as HttpRequest;
    use std::time::Duration;
    use tower::ServiceExt;

    const ACCOUNTS: &str = "[[accounts]]\nname = \"alice\"\npassword = \"a-pass\"\n\
                            [[accounts]]\nname = \"bob\"\npassword = \"b-pass\"\n\
                            [[accounts]]\nname = \"carol\"\npassword = \"c-pass\"\n";

    struct Fx {
        _dir: tempfile::TempDir,
        app: Router,
        state: Shared,
    }

    fn line(conn: &Connection, v: Value) {
        crate::ingest::apply_line(conn, v.to_string().as_bytes()).unwrap();
    }

    fn rec(msgid: &str, command: &str, account: &str, target: &str, extra: Value) -> Value {
        let mut v = json!({
            "v": 1, "ts": "2026-12-28T15:04:05.123Z", "msgid": msgid, "command": command,
            "prefix": format!("{account}!u@h"), "account": account, "target": target,
            "text": format!("text of {msgid}"), "tags": {},
        });
        if !target.starts_with('#') {
            v["target_account"] = Value::from(target);
        }
        if let Value::Object(extra) = extra {
            for (k, x) in extra {
                v[k] = x;
            }
        }
        v
    }

    fn fixture(cors_origin: Option<&str>) -> Fx {
        fixture_with(cors_origin, None)
    }

    /// A made-up secret for tests only. Not used anywhere else.
    const TEST_SECRET: &[u8] = b"test-only-session-secret-0123456789abcdef";

    fn fixture_with(cors_origin: Option<&str>, tickets: Option<TicketKey>) -> Fx {
        let dir = tempfile::tempdir().unwrap();
        let conn = store::open(&dir.path().join("db").join("h.sqlite3")).unwrap();
        line(
            &conn,
            rec("j1", "JOIN", "alice", "#lab", json!({"text": ""})),
        );
        line(&conn, rec("j2", "JOIN", "bob", "#lab", json!({})));
        line(&conn, rec("c1", "PRIVMSG", "alice", "#lab", json!({})));
        line(
            &conn,
            rec(
                "c2",
                "PRIVMSG",
                "bob",
                "#lab",
                json!({"tags": {"+draft/reply": "c1"}}),
            ),
        );
        line(
            &conn,
            rec(
                "t1",
                "TAGMSG",
                "bob",
                "#lab",
                json!({"tags": {"+draft/react": "👍", "+draft/reply": "c1"}}),
            ),
        );
        for i in 1..=5 {
            let (from, to) = if i % 2 == 1 {
                ("alice", "bob")
            } else {
                ("bob", "alice")
            };
            line(&conn, rec(&format!("d{i}"), "PRIVMSG", from, to, json!({})));
        }
        line(
            &conn,
            rec(
                "d6",
                "PRIVMSG",
                "bob",
                "alice",
                json!({"tags": {"+draft/reply": "d1"}}),
            ),
        );
        line(
            &conn,
            rec(
                "t2",
                "TAGMSG",
                "alice",
                "bob",
                json!({"tags": {"+draft/react": "🎉", "+draft/reply": "d6"}}),
            ),
        );
        line(&conn, rec("x1", "PRIVMSG", "carol", "alice", json!({})));
        let state = Arc::new(AppState {
            db: Mutex::new(conn),
            sessions: Sessions::new(Duration::from_secs(60)),
            accounts: Accounts::from_toml(ACCOUNTS).unwrap(),
            cors_origin: cors_origin.map(String::from),
            files_dir: dir.path().join("files"),
            emoji_dir: dir.path().join("emoji"),
            avatars_dir: dir.path().join("avatars"),
            max_upload_bytes: 1024,
            push: None,
            tickets,
            irc_ticket_ttl_secs: 300,
            scheduled: None,
            groups: Default::default(),
            changes: Arc::new(crate::changes::Hub::new()),
            link_previews: true,
            hooks: Arc::new(crate::hooks::Hooks::none()),
        });
        Fx {
            _dir: dir,
            app: router(Arc::clone(&state)),
            state,
        }
    }

    async fn call(app: &Router, req: HttpRequest<Body>) -> (StatusCode, HeaderMap, Value) {
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let headers = resp.headers().clone();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        };
        (status, headers, body)
    }

    fn get_req(uri: &str, token: Option<&str>) -> HttpRequest<Body> {
        let mut b = HttpRequest::builder().uri(uri);
        if let Some(t) = token {
            b = b.header(AUTHORIZATION, format!("Bearer {t}"));
        }
        b.body(Body::empty()).unwrap()
    }

    async fn login_as(app: &Router, account: &str, password: &str) -> String {
        let req = HttpRequest::builder()
            .method("POST")
            .uri("/v1/session")
            .header("content-type", "application/json")
            .body(Body::from(
                json!({"account": account, "password": password}).to_string(),
            ))
            .unwrap();
        let (status, _, body) = call(app, req).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body["token"].as_str().unwrap().to_string()
    }

    #[tokio::test]
    async fn health_is_open() {
        let fx = fixture(None);
        let (s, _, b) = call(&fx.app, get_req("/health", None)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b, json!({"ok": true}));
        let (s, _, b) = call(&fx.app, get_req("/nope", None)).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        assert_eq!(b["error"], "not found");
    }

    #[tokio::test]
    async fn login_logout_and_401s() {
        let fx = fixture(None);
        for uri in [
            "/v1/dms",
            "/v1/dms/bob/messages",
            "/v1/channels/%23lab/tags?msgids=c1",
            "/v1/threads/c1",
        ] {
            let (s, h, _) = call(&fx.app, get_req(uri, None)).await;
            assert_eq!(s, StatusCode::UNAUTHORIZED, "{uri}");
            assert_eq!(h.get(WWW_AUTHENTICATE).unwrap(), "Bearer");
            let (s, _, _) = call(&fx.app, get_req(uri, Some("bogus"))).await;
            assert_eq!(s, StatusCode::UNAUTHORIZED, "{uri}");
        }
        let req = HttpRequest::builder()
            .uri("/v1/dms")
            .header(AUTHORIZATION, "Basic abc")
            .body(Body::empty())
            .unwrap();
        assert_eq!(call(&fx.app, req).await.0, StatusCode::UNAUTHORIZED);

        let token = login_as(&fx.app, "ALICE", "a-pass").await;
        assert_eq!(token.len(), 64);
        let (s, _, _) = call(&fx.app, get_req("/v1/dms", Some(&token))).await;
        assert_eq!(s, StatusCode::OK);

        let del = |t: Option<&str>| {
            let mut b = HttpRequest::builder().method("DELETE").uri("/v1/session");
            if let Some(t) = t {
                b = b.header(AUTHORIZATION, format!("bearer {t}"));
            }
            b.body(Body::empty()).unwrap()
        };
        assert_eq!(call(&fx.app, del(None)).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            call(&fx.app, del(Some(&token))).await.0,
            StatusCode::NO_CONTENT
        );
        let (s, _, _) = call(&fx.app, get_req("/v1/dms", Some(&token))).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "revoked");
    }

    fn post_json(uri: &str, token: Option<&str>, body: Value) -> HttpRequest<Body> {
        let mut b = HttpRequest::builder()
            .method("POST")
            .uri(uri)
            .header("content-type", "application/json");
        if let Some(t) = token {
            b = b.header(AUTHORIZATION, format!("Bearer {t}"));
        }
        b.body(Body::from(body.to_string())).unwrap()
    }

    /// Split `dsc-t1.<account>.<exp>.<sig>` and check its signature with an
    /// independent key built from the same test secret.
    fn check_ticket(ticket: &str, account: &str) -> u64 {
        let parts: Vec<&str> = ticket.split('.').collect();
        assert_eq!(parts.len(), 4, "{ticket}");
        assert_eq!(parts[0], "dsc-t1");
        assert_eq!(parts[1], account);
        let exp: u64 = parts[2].parse().unwrap();
        let key = TicketKey::new(TEST_SECRET, None).unwrap();
        assert_eq!(parts[3], key.sign(account, exp));
        exp
    }

    #[tokio::test]
    async fn login_returns_an_irc_ticket_when_a_secret_is_configured() {
        let fx = fixture_with(None, Some(TicketKey::new(TEST_SECRET, None).unwrap()));
        let before = unix_now();
        let (s, _, b) = call(
            &fx.app,
            post_json(
                "/v1/session",
                None,
                json!({"account": "ALICE", "password": "a-pass"}),
            ),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["account"], "alice");
        assert_eq!(b["expires_in"], 60);
        let exp = check_ticket(b["irc_ticket"].as_str().unwrap(), "alice");
        assert!(
            exp > before && exp <= unix_now() + 60,
            "short-lived, within the session"
        );
        assert!(b["irc_ticket_expires_in"].as_u64().unwrap() <= 60);
        let token = b["token"].as_str().unwrap().to_string();

        // A fresh ticket while the bearer token is valid.
        let (s, _, t) = call(
            &fx.app,
            post_json("/v1/session/irc-ticket", Some(&token), json!({})),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{t}");
        assert_eq!(t["account"], "alice");
        check_ticket(t["ticket"].as_str().unwrap(), "alice");
        assert!(t["expires_in"].as_u64().unwrap() <= 60);
        // An empty body is fine too.
        let req = HttpRequest::builder()
            .method("POST")
            .uri("/v1/session/irc-ticket")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap();
        assert_eq!(call(&fx.app, req).await.0, StatusCode::OK);

        // No token, a bad token: 401 and no ticket.
        for t in [None, Some("bogus")] {
            let (s, h, b) = call(&fx.app, post_json("/v1/session/irc-ticket", t, json!({}))).await;
            assert_eq!(s, StatusCode::UNAUTHORIZED);
            assert_eq!(h.get(WWW_AUTHENTICATE).unwrap(), "Bearer");
            assert!(b.get("ticket").is_none());
        }

        // Revoke: DELETE /v1/session ends ticket minting at once.
        let del = HttpRequest::builder()
            .method("DELETE")
            .uri("/v1/session")
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap();
        assert_eq!(call(&fx.app, del).await.0, StatusCode::NO_CONTENT);
        let (s, _, _) = call(
            &fx.app,
            post_json("/v1/session/irc-ticket", Some(&token), json!({})),
        )
        .await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "revoked");
        let (s, _, _) = call(&fx.app, get_req("/v1/dms", Some(&token))).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);

        // A wrong password never yields a ticket.
        let (s, _, b) = call(
            &fx.app,
            post_json(
                "/v1/session",
                None,
                json!({"account": "bob", "password": "nope"}),
            ),
        )
        .await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
        assert!(b.get("irc_ticket").is_none() && b.get("token").is_none());
    }

    #[tokio::test]
    async fn password_only_login_still_works_without_a_secret() {
        let fx = fixture(None);
        let (s, _, b) = call(
            &fx.app,
            post_json(
                "/v1/session",
                None,
                json!({"account": "bob", "password": "b-pass"}),
            ),
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        assert!(
            b.get("irc_ticket").is_none(),
            "no ticket without a secret: {b}"
        );
        assert!(b.get("irc_ticket_expires_in").is_none());
        let token = b["token"].as_str().unwrap().to_string();
        let (s, _, _) = call(&fx.app, get_req("/v1/dms", Some(&token))).await;
        assert_eq!(s, StatusCode::OK);
        let (s, _, b) = call(
            &fx.app,
            post_json("/v1/session/irc-ticket", Some(&token), json!({})),
        )
        .await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        assert_eq!(b["error"], "session tickets are not configured");
        // `remember` is accepted (and optional) either way.
        let (s, _, b) = call(
            &fx.app,
            post_json(
                "/v1/session",
                None,
                json!({"account": "bob", "password": "b-pass", "remember": true}),
            ),
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        assert!(b["expires_in"].as_u64().unwrap() >= 60);
    }

    #[tokio::test]
    async fn account_names_a_ticket_cannot_carry_get_no_ticket() {
        let dir = tempfile::tempdir().unwrap();
        let conn = store::open(&dir.path().join("h.sqlite3")).unwrap();
        let state = Arc::new(AppState {
            db: Mutex::new(conn),
            sessions: Sessions::new(Duration::from_secs(60)),
            accounts: Accounts::from_toml("[[accounts]]\nname = \"a.b\"\npassword = \"pw\"\n")
                .unwrap(),
            cors_origin: None,
            files_dir: dir.path().join("files"),
            emoji_dir: dir.path().join("emoji"),
            avatars_dir: dir.path().join("avatars"),
            max_upload_bytes: 1024,
            push: None,
            tickets: Some(TicketKey::new(TEST_SECRET, None).unwrap()),
            irc_ticket_ttl_secs: 300,
            scheduled: None,
            groups: Default::default(),
            changes: Arc::new(crate::changes::Hub::new()),
            link_previews: true,
            hooks: Arc::new(crate::hooks::Hooks::none()),
        });
        let app = router(state);
        let (s, _, b) = call(
            &app,
            post_json(
                "/v1/session",
                None,
                json!({"account": "a.b", "password": "pw"}),
            ),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "the sidecar session still works");
        assert!(b.get("irc_ticket").is_none());
        let token = b["token"].as_str().unwrap();
        let (s, _, _) = call(
            &app,
            post_json("/v1/session/irc-ticket", Some(token), json!({})),
        )
        .await;
        assert_eq!(s, StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn bad_logins() {
        let fx = fixture(None);
        let post = |body: &str| {
            HttpRequest::builder()
                .method("POST")
                .uri("/v1/session")
                .body(Body::from(body.to_string()))
                .unwrap()
        };
        let (s, _, b) = call(&fx.app, post("not json")).await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        assert!(b["error"].is_string());
        let wrong = json!({"account": "bob", "password": "nope"}).to_string();
        for _ in 0..crate::auth::MAX_FAILURES_PER_NAME {
            assert_eq!(
                call(&fx.app, post(&wrong)).await.0,
                StatusCode::UNAUTHORIZED
            );
        }
        assert_eq!(
            call(&fx.app, post(&wrong)).await.0,
            StatusCode::TOO_MANY_REQUESTS
        );
    }

    #[tokio::test]
    async fn dm_list_and_pages() {
        let fx = fixture(None);
        let alice = login_as(&fx.app, "alice", "a-pass").await;
        let (s, _, b) = call(&fx.app, get_req("/v1/dms", Some(&alice))).await;
        assert_eq!(s, StatusCode::OK);
        let convs = b["conversations"].as_array().unwrap();
        assert_eq!(convs.len(), 2);
        assert_eq!(convs[0]["peer"], "carol");
        assert_eq!(convs[1]["peer"], "bob");
        assert_eq!(convs[1]["latest"]["msgid"], "d6");

        let (s, _, b) = call(
            &fx.app,
            get_req("/v1/dms/BOB/messages?limit=2", Some(&alice)),
        )
        .await;
        assert_eq!(s, StatusCode::OK);
        let msgs = b["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0]["msgid"], "d5");
        assert_eq!(msgs[1]["msgid"], "d6");
        assert_eq!(msgs[1]["reply_to"], "d1");
        assert_eq!(msgs[1]["reactions"][0]["reaction"], "🎉");
        assert_eq!(b["has_more"], true);

        let (_, _, b) = call(
            &fx.app,
            get_req("/v1/dms/bob/messages?before=d5&limit=0", Some(&alice)),
        )
        .await;
        assert_eq!(b["messages"].as_array().unwrap().len(), 1);
        assert_eq!(b["messages"][0]["msgid"], "d4");

        let (_, _, b) = call(
            &fx.app,
            get_req("/v1/dms/bob/messages?limit=100000", Some(&alice)),
        )
        .await;
        let all = b["messages"].as_array().unwrap();
        assert_eq!(all.len(), 6);
        assert_eq!(all[0]["reply_count"], 1);
        assert_eq!(b["has_more"], false);

        let (s, _, _) = call(
            &fx.app,
            get_req("/v1/dms/bob/messages?limit=abc", Some(&alice)),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let (s, _, _) = call(
            &fx.app,
            get_req("/v1/dms/bob/messages?before=x1", Some(&alice)),
        )
        .await;
        assert_eq!(s, StatusCode::NOT_FOUND, "cursor from another conversation");
        let long = "a".repeat(MAX_NAME_LEN + 1);
        let (s, _, _) = call(
            &fx.app,
            get_req(&format!("/v1/dms/{long}/messages"), Some(&alice)),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let (s, _, _) = call(
            &fx.app,
            get_req(&format!("/v1/dms/bob/messages?before={long}"), Some(&alice)),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn third_party_sees_nothing() {
        let fx = fixture(None);
        let carol = login_as(&fx.app, "carol", "c-pass").await;
        let (_, _, b) = call(&fx.app, get_req("/v1/dms", Some(&carol))).await;
        let convs = b["conversations"].as_array().unwrap();
        assert_eq!(convs.len(), 1);
        assert_eq!(convs[0]["peer"], "alice");
        let (s, _, b) = call(&fx.app, get_req("/v1/dms/bob/messages", Some(&carol))).await;
        assert_eq!(s, StatusCode::OK);
        assert!(b["messages"].as_array().unwrap().is_empty());
        let (s, _, b) = call(
            &fx.app,
            get_req("/v1/dms/bob/messages?before=d3", Some(&carol)),
        )
        .await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        assert!(!b.to_string().contains("text of"));
        for id in ["d1", "d6", "c1"] {
            let uri = format!("/v1/threads/{id}");
            let (s, _, _) = call(&fx.app, get_req(&uri, Some(&carol))).await;
            assert_eq!(s, StatusCode::NOT_FOUND, "{id}");
        }
        let (s, _, _) = call(
            &fx.app,
            get_req("/v1/channels/%23lab/tags?msgids=c1", Some(&carol)),
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn channel_tags_for_members() {
        let fx = fixture(None);
        let bob = login_as(&fx.app, "bob", "b-pass").await;
        let (s, _, b) = call(
            &fx.app,
            get_req(
                "/v1/channels/%23LAB/tags?msgids=c1,c2,%20c1,,d1,zz",
                Some(&bob),
            ),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["channel"], "#LAB");
        let items = b["messages"].as_array().unwrap();
        assert_eq!(items.len(), 2, "DM and unknown ids are omitted: {b}");
        assert_eq!(items[0]["msgid"], "c1");
        assert_eq!(items[0]["reply_count"], 1);
        assert_eq!(items[0]["reactions"][0]["accounts"][0], "bob");
        assert_eq!(items[1]["reply_to"], "c1");

        let (s, _, b) = call(&fx.app, get_req("/v1/channels/%23lab/tags", Some(&bob))).await;
        assert_eq!(s, StatusCode::OK);
        assert!(b["messages"].as_array().unwrap().is_empty());
        let (s, _, _) = call(&fx.app, get_req("/v1/channels/lab/tags", Some(&bob))).await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let many: Vec<String> = (0..=MAX_TAG_IDS).map(|i| format!("m{i}")).collect();
        let (s, _, _) = call(
            &fx.app,
            get_req(
                &format!("/v1/channels/%23lab/tags?msgids={}", many.join(",")),
                Some(&bob),
            ),
        )
        .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);

        // PART revokes access.
        line(
            &fx.state.db.lock().unwrap(),
            rec("p1", "PART", "bob", "#lab", json!({})),
        );
        let (s, _, _) = call(
            &fx.app,
            get_req("/v1/channels/%23lab/tags?msgids=c1", Some(&bob)),
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN);
        let (s, _, _) = call(&fx.app, get_req("/v1/threads/c1", Some(&bob))).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn threads() {
        let fx = fixture(None);
        let alice = login_as(&fx.app, "alice", "a-pass").await;
        let (s, _, b) = call(&fx.app, get_req("/v1/threads/c1", Some(&alice))).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["parent"]["msgid"], "c1");
        assert_eq!(b["parent"]["reactions"][0]["reaction"], "👍");
        assert_eq!(b["replies"][0]["msgid"], "c2");
        assert_eq!(b["has_more"], false);
        assert!(b["following"].is_boolean(), "{b}");
        let (s, _, b) = call(&fx.app, get_req("/v1/threads/d1?limit=5", Some(&alice))).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["replies"][0]["msgid"], "d6");
        assert_eq!(
            b["following"], true,
            "a party of the DM follows its threads"
        );
        let (s, _, _) = call(&fx.app, get_req("/v1/threads/zz", Some(&alice))).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn cors_only_for_configured_origin() {
        let fx = fixture(Some("https://chat.example"));
        let req = |origin: &str, method: &str, preflight: bool| {
            let mut b = HttpRequest::builder()
                .method(method)
                .uri("/health")
                .header(ORIGIN, origin);
            if preflight {
                b = b.header(ACCESS_CONTROL_REQUEST_METHOD, "GET");
            }
            b.body(Body::empty()).unwrap()
        };
        let (s, h, _) = call(&fx.app, req("https://chat.example", "GET", false)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(h[ACCESS_CONTROL_ALLOW_ORIGIN], "https://chat.example");
        assert_eq!(h[ACCESS_CONTROL_EXPOSE_HEADERS], "content-disposition");
        let (_, h, _) = call(&fx.app, req("https://evil.example", "GET", false)).await;
        assert!(h.get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
        let (s, h, _) = call(&fx.app, req("https://chat.example", "OPTIONS", true)).await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        let methods = h[ACCESS_CONTROL_ALLOW_METHODS].to_str().unwrap();
        assert!(methods.contains("DELETE") && methods.contains("PUT"));
        assert!(methods.contains("PATCH"), "group-DM rename");
        assert_eq!(h[ACCESS_CONTROL_ALLOW_ORIGIN], "https://chat.example");
        let (s, h, _) = call(&fx.app, req("https://evil.example", "OPTIONS", true)).await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        assert!(h.get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
        assert!(h.get(ACCESS_CONTROL_ALLOW_METHODS).is_none());

        let plain = fixture(None);
        let (_, h, _) = call(&plain.app, req("https://chat.example", "GET", false)).await;
        assert!(h.get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
    }

    #[test]
    fn limit_clamping() {
        assert_eq!(clamp_limit(None).unwrap(), DEFAULT_LIMIT);
        assert_eq!(clamp_limit(Some("")).unwrap(), DEFAULT_LIMIT);
        assert_eq!(clamp_limit(Some("-5")).unwrap(), 1);
        assert_eq!(clamp_limit(Some("999999")).unwrap(), MAX_LIMIT);
        assert_eq!(clamp_limit(Some("7")).unwrap(), 7);
        assert!(clamp_limit(Some("x")).is_err());
        assert_eq!(parse_limit(None, 10, 100).unwrap(), 10);
        assert_eq!(parse_limit(Some("500"), 10, 100).unwrap(), 100);
    }

    #[test]
    fn conv_and_body_helpers() {
        assert_eq!(
            parse_conv(Some("#Lab"), "alice").unwrap(),
            Conv::channel("#lab")
        );
        assert_eq!(
            parse_conv(Some("@bob"), "alice").unwrap(),
            Conv::dm("alice", "bob")
        );
        for bad in [None, Some(""), Some("lab"), Some("@")] {
            let e = parse_conv(bad, "alice").unwrap_err();
            assert_eq!(e.status, StatusCode::BAD_REQUEST);
        }
        #[derive(Deserialize)]
        struct B {
            x: Option<i64>,
        }
        assert_eq!(json_body::<B>(b"").unwrap().x, None);
        assert_eq!(json_body::<B>(b" \n").unwrap().x, None);
        assert_eq!(json_body::<B>(br#"{"x": 3}"#).unwrap().x, Some(3));
        assert!(json_body::<B>(b"[").is_err());
        assert!(check_msgid("ok").is_ok());
        assert!(check_msgid("").is_err());
    }

    #[tokio::test]
    async fn database_errors_are_500() {
        let fx = fixture(None);
        let alice = login_as(&fx.app, "alice", "a-pass").await;
        fx.state
            .db
            .lock()
            .unwrap()
            .execute_batch("DROP TABLE messages")
            .unwrap();
        let (s, _, b) = call(&fx.app, get_req("/v1/dms", Some(&alice))).await;
        assert_eq!(s, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(b["error"], "internal error");
    }
}
