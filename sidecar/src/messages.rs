//! Directory and conversation reads: people, the caller's channels, pages
//! of any conversation, and the context around one message.

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::api::{
    caller, check_msgid, clamp_limit, parse_conv, parse_limit, with_db, ApiError, ApiResult, Shared,
};
use crate::store::{self, Conv};

/// Default messages on each side of a context target.
pub const DEFAULT_CONTEXT: u32 = 10;
/// Most messages on each side of a context target.
pub const MAX_CONTEXT: u32 = 100;

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/people", get(people))
        .route("/v1/channels", get(channels))
        .route("/v1/messages", get(page))
        .route("/v1/messages/{msgid}/context", get(context))
}

/// Account names, plus `dnd_active` for the caller (do-not-disturb or
/// quiet hours right now; see `prefs`) and `paused`: the people currently
/// in do-not-disturb or quiet hours. Nothing else about anyone's
/// preferences is exposed. With `[[integrations]]`, `integrations` lists
/// the bot accounts and their display names.
async fn people(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let (dnd, paused) = with_db(&st, move |c| {
        let now = crate::push::now_ms();
        Ok((
            crate::prefs::dnd_active(c, &me, now)?,
            crate::prefs::paused_accounts(c, now)?,
        ))
    })
    .await?;
    let people = st.accounts.names();
    let paused: Vec<&String> = people
        .iter()
        .filter(|n| paused.contains(&n.to_ascii_lowercase()))
        .collect();
    let mut body = json!({ "people": people, "dnd_active": dnd, "paused": paused });
    // Accounts that post for an outside tool, only when any are configured.
    if !st.hooks.is_empty() {
        let list: Vec<Value> = st
            .hooks
            .list()
            .iter()
            .map(|i| json!({ "account": i.account, "display_name": i.display_name }))
            .collect();
        body["integrations"] = Value::from(list);
    }
    Ok(Json(body))
}

/// The caller's channels as a plain string list. Group-DM channels
/// (`#gdm-*`) are left out; they are listed by `GET /v1/group-dms`.
async fn channels(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let mut list = with_db(&st, move |c| store::channels_of(c, &me)).await?;
    list.retain(|ch| !crate::group_dms::is_group_dm_name(ch));
    Ok(Json(json!({ "channels": list })))
}

#[derive(Deserialize)]
struct PageQuery {
    conv: Option<String>,
    before: Option<String>,
    limit: Option<String>,
    top_level: Option<String>,
}

/// `true`, `1`, or `yes` (any case).
pub(crate) fn truthy(raw: Option<&str>) -> bool {
    raw.is_some_and(|v| {
        ["1", "true", "yes"]
            .iter()
            .any(|t| t.eq_ignore_ascii_case(v))
    })
}

async fn page(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<PageQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let conv = parse_conv(q.conv.as_deref(), &me)?;
    let limit = clamp_limit(q.limit.as_deref())?;
    let before = q.before.filter(|b| !b.is_empty());
    if let Some(b) = &before {
        check_msgid(b)?;
    }
    let top_level = truthy(q.top_level.as_deref());
    let (label, page) = with_db(&st, move |c| {
        // An earlier name of a renamed channel (an old link) means the channel.
        let conv = crate::renames::resolve(c, conv)?;
        if !conv.visible_to(c, &me)? {
            return Ok(None);
        }
        let label = conv.label(&me);
        Ok(
            store::conv_page(c, &conv, &me, before.as_deref(), limit, top_level)?
                .map(|p| (label, p)),
        )
    })
    .await?
    .ok_or_else(ApiError::not_found)?;
    Ok(Json(json!({
        "conv": label,
        "messages": page.messages,
        "has_more": page.has_more,
    })))
}

#[derive(Deserialize)]
struct ContextQuery {
    limit: Option<String>,
}

async fn context(
    State(st): State<Shared>,
    headers: HeaderMap,
    Path(msgid): Path<String>,
    Query(q): Query<ContextQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    check_msgid(&msgid)?;
    let n = parse_limit(q.limit.as_deref(), DEFAULT_CONTEXT, MAX_CONTEXT)?;
    let id = msgid.clone();
    let found = with_db(&st, move |c| {
        let Some(conv_key) = store::message_conv(c, &id)? else {
            return Ok(None);
        };
        let Some(conv) = Conv::from_key(&conv_key) else {
            return Ok(None);
        };
        if !conv.visible_to(c, &me)? {
            return Ok(None);
        }
        Ok(store::context(c, &conv_key, &id, n, &me)?.map(|ctx| (conv.label(&me), ctx)))
    })
    .await?;
    let (label, ctx) = found.ok_or_else(ApiError::not_found)?;
    Ok(Json(json!({
        "conv": label,
        "msgid": msgid,
        "messages": ctx.messages,
        "has_older": ctx.has_older,
        "has_newer": ctx.has_newer,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};
    use axum::http::StatusCode;

    fn ids(v: &Value) -> Vec<String> {
        v.as_array()
            .unwrap()
            .iter()
            .map(|m| m["msgid"].as_str().unwrap().to_string())
            .collect()
    }

    fn seed(fx: &Fx) {
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec("j3", "JOIN", "bob", "#ops", "", json!({})));
        for i in 1..=6 {
            fx.feed(rec(
                &format!("c{i}"),
                "PRIVMSG",
                "alice",
                "#lab",
                "x",
                json!({}),
            ));
        }
        fx.feed(rec(
            "r1",
            "PRIVMSG",
            "bob",
            "#lab",
            "re",
            json!({"+draft/reply": "c2"}),
        ));
        fx.feed(rec("d1", "PRIVMSG", "alice", "bob", "dm", json!({})));
        fx.feed(rec("o1", "PRIVMSG", "bob", "#ops", "ops", json!({})));
    }

    #[test]
    fn truthy_values() {
        assert!(truthy(Some("1")));
        assert!(truthy(Some("TRUE")));
        assert!(truthy(Some("yes")));
        assert!(!truthy(Some("0")));
        assert!(!truthy(None));
    }

    #[tokio::test]
    async fn people_and_channels() {
        let fx = Fx::new();
        seed(&fx);
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;
        let (s, b) = fx.get("/v1/people", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(
            b,
            json!({"people": ["alice", "bob", "carol"], "dnd_active": false, "paused": []})
        );
        let (_, b) = fx.get("/v1/channels", Some(&bob)).await;
        assert_eq!(b, json!({"channels": ["#lab", "#ops"]}));
        let (_, b) = fx.get("/v1/channels", Some(&carol)).await;
        assert_eq!(b, json!({"channels": []}));
        assert_eq!(fx.get("/v1/people", None).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            fx.get("/v1/channels", None).await.0,
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    async fn pages_for_channels_and_dms() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;
        let (s, b) = fx
            .get("/v1/messages?conv=%23LAB&limit=3", Some(&alice))
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["conv"], "#lab");
        assert_eq!(ids(&b["messages"]), ["c5", "c6", "r1"]);
        assert_eq!(b["has_more"], true);
        let (_, b) = fx
            .get("/v1/messages?conv=%23lab&before=c5&limit=10", Some(&alice))
            .await;
        assert_eq!(ids(&b["messages"]), ["c1", "c2", "c3", "c4"]);
        assert_eq!(b["messages"][1]["reply_count"], 1);
        assert_eq!(b["has_more"], false);
        let (_, b) = fx
            .get("/v1/messages?conv=%23lab&limit=2&top_level=1", Some(&alice))
            .await;
        assert_eq!(ids(&b["messages"]), ["c5", "c6"]);

        let (_, b) = fx.get("/v1/messages?conv=%40alice", Some(&bob)).await;
        assert_eq!(b["conv"], "@alice");
        assert_eq!(ids(&b["messages"]), ["d1"]);
        let (_, b) = fx.get("/v1/messages?conv=%40bob", Some(&carol)).await;
        assert!(b["messages"].as_array().unwrap().is_empty());

        for (uri, want) in [
            ("/v1/messages?conv=%23lab", StatusCode::NOT_FOUND),
            ("/v1/messages?conv=%40bob&before=d1", StatusCode::NOT_FOUND),
            ("/v1/messages", StatusCode::BAD_REQUEST),
            ("/v1/messages?conv=lab", StatusCode::BAD_REQUEST),
            ("/v1/messages?conv=%40bob&limit=x", StatusCode::BAD_REQUEST),
        ] {
            assert_eq!(fx.get(uri, Some(&carol)).await.0, want, "{uri}");
        }
        let long = format!("/v1/messages?conv=%40bob&before={}", "a".repeat(300));
        assert_eq!(fx.get(&long, Some(&carol)).await.0, StatusCode::BAD_REQUEST);
        assert_eq!(
            fx.get("/v1/messages?conv=%23lab&before=o1", Some(&alice))
                .await
                .0,
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn context_around_a_message() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let carol = fx.login("carol").await;
        let (s, b) = fx
            .get("/v1/messages/c3/context?limit=1", Some(&alice))
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["conv"], "#lab");
        assert_eq!(b["msgid"], "c3");
        assert_eq!(ids(&b["messages"]), ["c2", "c3", "c4"]);
        assert_eq!(
            (b["has_older"].as_bool(), b["has_newer"].as_bool()),
            (Some(true), Some(true))
        );
        let (_, b) = fx.get("/v1/messages/c1/context", Some(&alice)).await;
        assert_eq!(
            ids(&b["messages"]),
            ["c1", "c2", "c3", "c4", "c5", "c6", "r1"]
        );
        assert_eq!(b["has_older"], false);
        assert_eq!(b["has_newer"], false);
        let (_, b) = fx.get("/v1/messages/d1/context", Some(&alice)).await;
        assert_eq!(b["conv"], "@bob");

        for id in ["c3", "d1", "zz"] {
            let uri = format!("/v1/messages/{id}/context");
            assert_eq!(
                fx.get(&uri, Some(&carol)).await.0,
                StatusCode::NOT_FOUND,
                "{id}"
            );
        }
        assert_eq!(
            fx.get("/v1/messages/c3/context?limit=no", Some(&alice))
                .await
                .0,
            StatusCode::BAD_REQUEST
        );
    }
}
