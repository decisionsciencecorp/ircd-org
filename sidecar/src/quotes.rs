//! Forwarded messages: a PRIVMSG tagged `+dsc/quote=<msgid>` quotes another
//! message. The wire carries only the source msgid; its text, author, and
//! conversation are never in the forwarding message's body or tags.
//!
//! - Ingest keeps a well-formed source msgid in `messages.quote_msgid`
//!   (anything else is ignored and the tag dropped). Edits keep it; deleting
//!   the forwarding message clears it (`edits::delete`).
//! - Every message object is decorated per caller at response time
//!   (`store::decorate`): `quoted` holds the source only when the caller can
//!   see the source conversation right now (the rule of
//!   `GET /v1/messages/{msgid}/context`). Otherwise, and for an unknown
//!   source, it is `{"msgid", "unavailable": true}`, the same in both cases.
//!   Nothing is cached.
//! - Search, mentions, Activity, and Web Push read only the forwarding
//!   message's own text (the note or a fixed placeholder), so quoted text is
//!   never indexed or notified.
//! - An end-to-end encrypted source (`+dsc/e2e`) is always unavailable.
//! - `GET /v1/quotes?msgids=a,b` resolves the quotes of a few live messages
//!   (the web client's echo and incoming lines).

use anyhow::Result;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::routing::get;
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{caller, check_msgid, with_db, ApiError, ApiResult, Shared, MAX_TAG_IDS};
use crate::store::{self, Conv};

/// Client tag naming the quoted (forwarded) message.
pub const QUOTE_TAG: &str = "+dsc/quote";
/// Longest accepted source msgid, in bytes.
pub const MAX_QUOTE_ID_LEN: usize = 128;

pub fn migrate(conn: &Connection) -> Result<()> {
    store::add_column(conn, "messages", "quote_msgid", "TEXT")
}

/// A msgid as the daemon writes them: 1 to 128 bytes of ASCII letters,
/// digits, and `-_.:+/=~`.
pub fn valid_msgid(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_QUOTE_ID_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:+/=~".contains(&b))
}

/// The source msgid a new message with id `msgid` quotes, if its tag value
/// is well formed and not the message itself.
pub fn source_of<'a>(msgid: &str, tag: Option<&'a str>) -> Option<&'a str> {
    tag.filter(|q| valid_msgid(q) && *q != msgid)
}

/// Ingest: record that the message at `seq` quotes `source`.
pub fn attach(conn: &Connection, seq: i64, source: &str) -> Result<()> {
    conn.execute(
        "UPDATE messages SET quote_msgid = ?2 WHERE seq = ?1",
        params![seq, source],
    )?;
    Ok(())
}

/// The quoted message as one caller may see it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum Quoted {
    /// The caller can see the source conversation.
    Visible {
        msgid: String,
        /// The source conversation, labelled for the caller.
        conv: String,
        account: Option<String>,
        ts: String,
        /// Current text; empty when `deleted`.
        text: String,
        deleted: bool,
    },
    /// Not visible to the caller, or no such message: indistinguishable.
    Unavailable { msgid: String, unavailable: bool },
}

impl Quoted {
    fn unavailable(msgid: &str) -> Self {
        Quoted::Unavailable {
            msgid: msgid.to_string(),
            unavailable: true,
        }
    }
}

/// Resolve `source` for `viewer`, checking visibility now.
pub fn resolve(conn: &Connection, source: &str, viewer: &str) -> Result<Quoted> {
    let row: Option<(String, Option<String>, String, String, bool, String)> = conn
        .query_row(
            "SELECT conv, account, ts, text, deleted, tags FROM messages WHERE msgid = ?1",
            params![source],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            },
        )
        .optional()?;
    let Some((conv_key, account, ts, text, deleted, tags)) = row else {
        return Ok(Quoted::unavailable(source));
    };
    // An encrypted source is never quoted: neither its envelope nor any text.
    if crate::e2ee::tags_encrypted(&tags) {
        return Ok(Quoted::unavailable(source));
    }
    let Some(conv) = Conv::from_key(&conv_key) else {
        return Ok(Quoted::unavailable(source));
    };
    if viewer.is_empty() || !conv.visible_to(conn, viewer)? {
        return Ok(Quoted::unavailable(source));
    }
    Ok(Quoted::Visible {
        msgid: source.to_string(),
        conv: conv.label(viewer),
        account,
        ts,
        text: if deleted { String::new() } else { text },
        deleted,
    })
}

/// `quoted` for a message with `quote_msgid`, or `None` for an ordinary or
/// deleted message.
pub fn decorate(
    conn: &Connection,
    quote_msgid: Option<&str>,
    deleted: bool,
    viewer: &str,
) -> Result<Option<Quoted>> {
    match quote_msgid {
        Some(q) if !deleted => Ok(Some(resolve(conn, q, viewer)?)),
        _ => Ok(None),
    }
}

/// One entry of `GET /v1/quotes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct QuoteInfo {
    pub msgid: String,
    /// `null` when the message quotes nothing (or was deleted).
    pub quoted: Option<Quoted>,
}

/// Quotes of the messages in `msgids` that `me` can see. Unknown and
/// invisible msgids are omitted.
pub fn lookup(conn: &Connection, me: &str, msgids: &[String]) -> Result<Vec<QuoteInfo>> {
    let mut out = Vec::new();
    for id in msgids {
        let row: Option<(String, Option<String>, bool)> = conn
            .query_row(
                "SELECT conv, quote_msgid, deleted FROM messages WHERE msgid = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((conv_key, quote, deleted)) = row else {
            continue;
        };
        let Some(conv) = Conv::from_key(&conv_key) else {
            continue;
        };
        if !conv.visible_to(conn, me)? {
            continue;
        }
        out.push(QuoteInfo {
            msgid: id.clone(),
            quoted: decorate(conn, quote.as_deref(), deleted, me)?,
        });
    }
    Ok(out)
}

pub fn routes() -> Router<Shared> {
    Router::new().route("/v1/quotes", get(list))
}

#[derive(Deserialize)]
struct QuotesQuery {
    msgids: Option<String>,
}

async fn list(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<QuotesQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let mut ids: Vec<String> = Vec::new();
    for id in q.msgids.as_deref().unwrap_or("").split(',') {
        let id = id.trim();
        if id.is_empty() || ids.iter().any(|x| x == id) {
            continue;
        }
        check_msgid(id)?;
        ids.push(id.to_string());
    }
    if ids.len() > MAX_TAG_IDS {
        return Err(ApiError::bad_request("too many msgids"));
    }
    let items = with_db(&st, move |c| lookup(c, &me, &ids)).await?;
    Ok(Json(json!({ "messages": items })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingest::Applied;
    use crate::testutil::{rec, Fx};
    use axum::http::StatusCode;

    const GDM: &str = "#gdm-00000000000a";
    /// Words that appear only in private sources.
    const SECRETS: [&str; 4] = ["dmsecret", "opssecret", "gdmsecret", "leftsecret"];

    fn fwd(id: &str, who: &str, target: &str, source: &str, note: &str) -> Value {
        let text = if note.is_empty() {
            "Forwarded a message"
        } else {
            note
        };
        rec(
            id,
            "PRIVMSG",
            who,
            target,
            text,
            json!({ "+dsc/quote": source }),
        )
    }

    /// alice and bob in #lab; bob alone in #ops (+i); bob and carol in a
    /// group DM; carol in #old until she parts. bob forwards each private
    /// source into #lab, which alice and carol can read.
    fn seed(fx: &Fx) {
        for (id, who, ch) in [
            ("j1", "alice", "#lab"),
            ("j2", "bob", "#lab"),
            ("j3", "carol", "#lab"),
            ("j4", "bob", "#ops"),
            ("j5", "bob", GDM),
            ("j6", "carol", GDM),
            ("j7", "carol", "#old"),
            ("j8", "bob", "#old"),
        ] {
            fx.feed(rec(id, "JOIN", who, ch, "", json!({})));
        }
        fx.feed(rec(
            "s-pub",
            "PRIVMSG",
            "alice",
            "#lab",
            "public words",
            json!({}),
        ));
        fx.feed(rec(
            "s-dm",
            "PRIVMSG",
            "bob",
            "carol",
            "dmsecret",
            json!({}),
        ));
        fx.feed(rec(
            "s-ops",
            "PRIVMSG",
            "bob",
            "#ops",
            "opssecret",
            json!({}),
        ));
        fx.feed(rec(
            "s-gdm",
            "PRIVMSG",
            "carol",
            GDM,
            "gdmsecret",
            json!({}),
        ));
        fx.feed(rec(
            "s-old",
            "PRIVMSG",
            "bob",
            "#old",
            "leftsecret",
            json!({}),
        ));
        fx.feed(rec("p1", "PART", "carol", "#old", "", json!({})));
        fx.feed(fwd("f-pub", "bob", "#lab", "s-pub", "look"));
        fx.feed(fwd("f-dm", "bob", "#lab", "s-dm", ""));
        fx.feed(fwd("f-ops", "bob", "#lab", "s-ops", ""));
        fx.feed(fwd("f-gdm", "bob", "#lab", "s-gdm", ""));
        fx.feed(fwd("f-old", "bob", "#lab", "s-old", ""));
        fx.feed(fwd("f-none", "bob", "#lab", "s-unknown", ""));
    }

    fn by_id<'a>(list: &'a Value, id: &str) -> &'a Value {
        list.as_array()
            .unwrap()
            .iter()
            .find(|m| m["msgid"] == id)
            .unwrap_or_else(|| panic!("{id} not in {list}"))
    }

    fn unavailable(id: &str) -> Value {
        json!({"msgid": id, "unavailable": true})
    }

    fn assert_no_secret(body: &str) {
        for s in SECRETS {
            assert!(!body.contains(s), "{s} leaked: {body}");
        }
    }

    #[test]
    fn msgid_format() {
        let max = "x".repeat(128);
        let over = "x".repeat(129);
        for ok in [
            "dsc123",
            "dse-1798470000000-12",
            "a.b:c+d/e=f~g_h",
            max.as_str(),
        ] {
            assert!(valid_msgid(ok), "{ok}");
        }
        for bad in ["", "a b", "a,b", "a\u{1}", "é", "<x>", over.as_str()] {
            assert!(!valid_msgid(bad), "{bad:?}");
        }
        assert_eq!(source_of("m1", Some("s1")), Some("s1"));
        assert_eq!(source_of("m1", Some("m1")), None, "not itself");
        assert_eq!(source_of("m1", Some("bad id")), None);
        assert_eq!(source_of("m1", None), None);
    }

    #[test]
    fn ingest_stores_valid_quotes_only() {
        let fx = Fx::new();
        seed(&fx);
        let conn = fx.state.db.lock().unwrap();
        let q = |id: &str| -> Option<String> {
            conn.query_row(
                "SELECT quote_msgid FROM messages WHERE msgid = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(q("f-dm").as_deref(), Some("s-dm"));
        assert_eq!(q("f-none").as_deref(), Some("s-unknown"));
        assert_eq!(q("s-pub"), None);
        drop(conn);
        assert_eq!(
            fx.feed(fwd("f-bad", "bob", "#lab", "a b", "")),
            Applied::Message
        );
        assert_eq!(
            fx.feed(fwd("f-self", "bob", "#lab", "f-self", "")),
            Applied::Message
        );
        let mut notice = fwd("f-notice", "bob", "#lab", "s-pub", "");
        notice["command"] = Value::from("NOTICE");
        fx.feed(notice);
        let conn = fx.state.db.lock().unwrap();
        for id in ["f-bad", "f-self", "f-notice"] {
            let (quote, tags): (Option<String>, String) = conn
                .query_row(
                    "SELECT quote_msgid, tags FROM messages WHERE msgid = ?1",
                    params![id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(quote, None, "{id}");
            assert!(!tags.contains(QUOTE_TAG), "ignored tag dropped: {tags}");
        }
        assert!(store::has_column(&conn, "messages", "quote_msgid").unwrap());
        migrate(&conn).unwrap(); // idempotent
    }

    #[tokio::test]
    async fn history_resolves_per_caller() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;
        let uri = "/v1/messages?conv=%23lab";

        // alice sees only the public source; every private one is unavailable.
        let (s, b) = fx.get(uri, Some(&alice)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_no_secret(&b.to_string());
        let m = &b["messages"];
        assert_eq!(
            by_id(m, "f-pub")["quoted"],
            json!({"msgid": "s-pub", "conv": "#lab", "account": "alice",
                   "ts": "2026-12-28T15:04:05.123Z", "text": "public words", "deleted": false})
        );
        assert_eq!(by_id(m, "f-pub")["text"], "look");
        for (f, src) in [
            ("f-dm", "s-dm"),        // a third party's DM
            ("f-ops", "s-ops"),      // private channel, not a member
            ("f-gdm", "s-gdm"),      // group DM, not a member
            ("f-old", "s-old"),      // never a member
            ("f-none", "s-unknown"), // unknown id: same shape
        ] {
            assert_eq!(by_id(m, f)["quoted"], unavailable(src), "{f}");
        }
        // Ordinary messages keep their shape: no `quoted` key at all.
        assert!(by_id(m, "s-pub").get("quoted").is_none());

        // carol: party to the DM, in the group DM; she left #old.
        let (_, b) = fx.get(uri, Some(&carol)).await;
        let m = &b["messages"];
        assert_eq!(by_id(m, "f-dm")["quoted"]["text"], "dmsecret");
        assert_eq!(by_id(m, "f-dm")["quoted"]["conv"], "@bob");
        assert_eq!(by_id(m, "f-gdm")["quoted"]["conv"], GDM);
        assert_eq!(by_id(m, "f-ops")["quoted"], unavailable("s-ops"));
        assert_eq!(
            by_id(m, "f-old")["quoted"],
            unavailable("s-old"),
            "member who left"
        );
        let text = b.to_string();
        assert!(
            !text.contains("opssecret") && !text.contains("leftsecret"),
            "{text}"
        );

        // bob sees all of his own sources.
        let (_, b) = fx.get(uri, Some(&bob)).await;
        let m = &b["messages"];
        assert_eq!(by_id(m, "f-dm")["quoted"]["conv"], "@carol");
        assert_eq!(by_id(m, "f-ops")["quoted"]["text"], "opssecret");
        assert_eq!(by_id(m, "f-old")["quoted"]["text"], "leftsecret");

        // Visibility is checked at response time: bob leaves #ops.
        fx.feed(rec("p2", "PART", "bob", "#ops", "", json!({})));
        let (_, b) = fx.get(uri, Some(&bob)).await;
        assert_eq!(
            by_id(&b["messages"], "f-ops")["quoted"],
            unavailable("s-ops")
        );
    }

    #[tokio::test]
    async fn every_message_route_is_caller_scoped() {
        let fx = Fx::new();
        seed(&fx);
        // A thread reply that forwards, a pin, a save, a mention, an edit.
        fx.feed(rec("r1", "PRIVMSG", "alice", "#lab", "root", json!({})));
        fx.feed(rec(
            "f-reply",
            "PRIVMSG",
            "bob",
            "#lab",
            "@alice see this",
            json!({ "+dsc/quote": "s-dm", "+draft/reply": "r1" }),
        ));
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        assert_eq!(
            fx.send("PUT", "/v1/pins/f-dm", Some(&alice), None).await.0,
            StatusCode::OK
        );
        assert_eq!(
            fx.send("PUT", "/v1/saves/f-ops", Some(&alice), None)
                .await
                .0,
            StatusCode::OK
        );

        let routes = [
            "/v1/messages?conv=%23lab",
            "/v1/messages/f-dm/context",
            "/v1/threads/r1",
            "/v1/threads",
            "/v1/channels/%23lab/tags?msgids=f-dm,f-ops,f-gdm,f-old,f-reply,s-pub",
            "/v1/pins?conv=%23lab",
            "/v1/saves",
            "/v1/search?q=see",
            "/v1/search?q=forwarded",
            "/v1/activity",
            "/v1/unreads/feed",
            "/v1/quotes?msgids=f-dm,f-ops,f-gdm,f-old,f-reply",
        ];
        for uri in routes {
            let (s, b) = fx.get(uri, Some(&alice)).await;
            assert_eq!(s, StatusCode::OK, "{uri}: {b}");
            assert_no_secret(&b.to_string());
        }
        // Positive: bob, who can see every source, gets them resolved.
        let (_, b) = fx.get("/v1/threads/r1", Some(&bob)).await;
        assert_eq!(b["replies"][0]["quoted"]["text"], "dmsecret");
        let (_, b) = fx
            .get("/v1/channels/%23lab/tags?msgids=f-ops,s-pub", Some(&bob))
            .await;
        assert_eq!(
            by_id(&b["messages"], "f-ops")["quoted"]["text"],
            "opssecret"
        );
        assert!(by_id(&b["messages"], "s-pub").get("quoted").is_none());
        let (_, b) = fx
            .get("/v1/channels/%23lab/tags?msgids=f-ops", Some(&alice))
            .await;
        assert_eq!(b["messages"][0]["quoted"], unavailable("s-ops"));
        let (_, b) = fx.get("/v1/pins?conv=%23lab", Some(&bob)).await;
        assert_eq!(b["pins"][0]["message"]["quoted"]["text"], "dmsecret");
        let (_, b) = fx.get("/v1/saves", Some(&alice)).await;
        assert_eq!(b["saves"][0]["message"]["quoted"], unavailable("s-ops"));
        // Sent: bob's own forwards, resolved for bob.
        let (_, b) = fx.get("/v1/sent", Some(&bob)).await;
        let sent = b["sent"].as_array().unwrap();
        let row = sent
            .iter()
            .find(|r| r["message"]["msgid"] == "f-ops")
            .unwrap();
        assert_eq!(row["message"]["quoted"]["text"], "opssecret");
        let (_, b) = fx.get("/v1/sent", Some(&alice)).await;
        assert_no_secret(&b.to_string());
        // Search matches the note, never the quoted text.
        let (_, b) = fx.get("/v1/search?q=dmsecret", Some(&alice)).await;
        assert_eq!(b["results"].as_array().unwrap().len(), 0, "{b}");
        let (_, b) = fx.get("/v1/search?q=dmsecret", Some(&bob)).await;
        let hits: Vec<&str> = b["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["message"]["msgid"].as_str().unwrap())
            .collect();
        assert_eq!(hits, ["s-dm"], "only the source itself");
        // The mention item carries the note only.
        let (_, b) = fx.get("/v1/activity", Some(&alice)).await;
        let item = b["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["msgid"] == "f-reply")
            .unwrap();
        assert_eq!(item["text"], "@alice see this");
    }

    #[tokio::test]
    async fn dm_forward_and_quotes_route() {
        let fx = Fx::new();
        seed(&fx);
        // bob forwards the #ops secret into his DM with alice.
        fx.feed(fwd("f-dm2", "bob", "alice", "s-ops", "fyi"));
        let alice = fx.login("alice").await;
        let carol = fx.login("carol").await;
        let (_, b) = fx.get("/v1/dms/bob/messages", Some(&alice)).await;
        assert_eq!(
            by_id(&b["messages"], "f-dm2")["quoted"],
            unavailable("s-ops")
        );
        let (_, b) = fx.get("/v1/dms", Some(&alice)).await;
        assert_no_secret(&b.to_string());

        let (s, b) = fx
            .get(
                "/v1/quotes?msgids=f-pub,f-dm2,s-pub,f-dm,f-dm2,zz",
                Some(&alice),
            )
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        let list = b["messages"].as_array().unwrap();
        assert_eq!(list.len(), 4, "unknown ids omitted, duplicates once: {b}");
        assert_eq!(
            by_id(&b["messages"], "f-pub")["quoted"]["text"],
            "public words"
        );
        assert_eq!(
            by_id(&b["messages"], "f-dm2")["quoted"],
            unavailable("s-ops")
        );
        assert_eq!(by_id(&b["messages"], "s-pub")["quoted"], Value::Null);
        // carol cannot see the alice/bob DM at all: the forward is omitted.
        let (_, b) = fx.get("/v1/quotes?msgids=f-dm2", Some(&carol)).await;
        assert_eq!(b, json!({"messages": []}));

        let (s, _) = fx.get("/v1/quotes", None).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
        let (_, b) = fx.get("/v1/quotes", Some(&alice)).await;
        assert_eq!(b, json!({"messages": []}));
        let many: Vec<String> = (0..=MAX_TAG_IDS).map(|i| format!("m{i}")).collect();
        let (s, _) = fx
            .get(
                &format!("/v1/quotes?msgids={}", many.join(",")),
                Some(&alice),
            )
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let long = "a".repeat(300);
        let (s, _) = fx
            .get(&format!("/v1/quotes?msgids={long}"), Some(&alice))
            .await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn edits_keep_and_deletes_drop_the_quote() {
        let fx = Fx::new();
        seed(&fx);
        let bob = fx.login("bob").await;
        let alice = fx.login("alice").await;
        // Edit the note: the quote stays.
        let edit = rec(
            "e1",
            "PRIVMSG",
            "bob",
            "#lab",
            "new note",
            json!({"+dsc/edit": "f-pub"}),
        );
        assert_eq!(fx.feed(edit), Applied::Edited);
        let (_, b) = fx
            .get("/v1/messages/f-pub/context?limit=1", Some(&alice))
            .await;
        let m = by_id(&b["messages"], "f-pub");
        assert_eq!(
            (m["text"].as_str(), m["edited"].as_bool()),
            (Some("new note"), Some(true))
        );
        assert_eq!(m["quoted"]["msgid"], "s-pub");

        // The source is deleted: visible viewers get deleted + empty text.
        let del = rec(
            "x1",
            "TAGMSG",
            "alice",
            "#lab",
            "",
            json!({"+dsc/delete": "s-pub"}),
        );
        assert_eq!(fx.feed(del), Applied::Deleted);
        let (_, b) = fx.get("/v1/quotes?msgids=f-pub", Some(&bob)).await;
        assert_eq!(
            b["messages"][0]["quoted"],
            json!({"msgid": "s-pub", "conv": "#lab", "account": "alice",
                   "ts": "2026-12-28T15:04:05.123Z", "text": "", "deleted": true})
        );

        // Deleting the forwarding message drops the quote everywhere.
        let del = rec(
            "x2",
            "TAGMSG",
            "bob",
            "#lab",
            "",
            json!({"+dsc/delete": "f-ops"}),
        );
        assert_eq!(fx.feed(del), Applied::Deleted);
        let (_, b) = fx.get("/v1/messages?conv=%23lab", Some(&bob)).await;
        let m = by_id(&b["messages"], "f-ops");
        assert_eq!(m["deleted"], true);
        assert!(m.get("quoted").is_none(), "{m}");
        assert!(!b.to_string().contains("opssecret"), "{b}");
        let conn = fx.state.db.lock().unwrap();
        let q: Option<String> = conn
            .query_row(
                "SELECT quote_msgid FROM messages WHERE msgid = 'f-ops'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(q, None);
    }

    #[test]
    fn resolve_edge_cases() {
        let fx = Fx::new();
        seed(&fx);
        let conn = fx.state.db.lock().unwrap();
        assert_eq!(
            resolve(&conn, "s-pub", "").unwrap(),
            Quoted::unavailable("s-pub")
        );
        conn.execute(
            "UPDATE messages SET conv = 'x:bad' WHERE msgid = 's-pub'",
            [],
        )
        .unwrap();
        assert_eq!(
            resolve(&conn, "s-pub", "alice").unwrap(),
            Quoted::unavailable("s-pub")
        );
        assert_eq!(decorate(&conn, Some("s-dm"), true, "bob").unwrap(), None);
        assert_eq!(decorate(&conn, None, false, "bob").unwrap(), None);
        conn.execute(
            "UPDATE messages SET conv = 'x:bad' WHERE msgid = 'f-dm'",
            [],
        )
        .unwrap();
        assert!(lookup(&conn, "bob", &["f-dm".to_string()])
            .unwrap()
            .is_empty());
    }
}
