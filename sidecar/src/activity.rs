//! Activity feed: mentions, thread replies, and reactions aimed at an
//! account, filled during ingest.
//!
//! - `mention`: `@account` in a message, for accounts that can see the
//!   conversation. `@` must start the text or follow a character that cannot
//!   be part of a nick, so `bob@example.com` is not a mention. `@handle` of a
//!   user group (`groups` module) is a mention of each group member who can
//!   see the conversation.
//! - `broadcast`: `@channel` or `@everyone` in a channel PRIVMSG notifies
//!   every current member of the channel.
//! - `here`: `@here` in a channel PRIVMSG. Presence is not tracked yet, so it
//!   also goes to every current member; only the kind differs.
//! - `keyword`: a message in a channel or group DM contains one of the
//!   account's `keywords` (`prefs`) as a whole word or phrase; for a thread
//!   reply only when the account follows the thread. Not in 1:1 DMs.
//! - `reply`: a thread reply notifies everyone who follows the thread
//!   (`threads::followers`) and can see it.
//! - `reaction`: notifies the author of the message.
//!
//! In a channel the broadcast words (`channel`, `everyone`, `here`) are
//! never mentions of accounts with those names; in a DM they are ordinary
//! `@account` mentions. Each account gets at most one item per message, the
//! most specific one: a direct or group `mention`, then `broadcast`, then
//! `here`, then `keyword`, then `reply`. Every kind but `reply` and
//! `reaction` is mention-like ([`is_mention_like`]).
//!
//! The actor is never notified. Items of deleted messages are removed, and
//! items in conversations the account can no longer see are hidden.

use anyhow::Result;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{caller, clamp_limit, with_db, ApiError, ApiResult, Shared};
use crate::store::{self, Conv};

pub const MENTION: &str = "mention";
pub const REPLY: &str = "reply";
pub const REACTION: &str = "reaction";
pub const BROADCAST: &str = "broadcast";
pub const HERE: &str = "here";
pub const KEYWORD: &str = "keyword";

/// Kinds that count as a mention: unread `mentions` badges (`mention`,
/// `keyword`), Web Push, and `mute_mentions` (all four).
pub const MENTION_LIKE: [&str; 4] = [MENTION, BROADCAST, HERE, KEYWORD];

/// Whether an Activity `kind` is mention-like.
pub fn is_mention_like(kind: &str) -> bool {
    MENTION_LIKE.contains(&kind)
}

/// Words that are broadcasts, not account mentions, in a channel. User group
/// handles may not use them.
pub const BROADCAST_WORDS: [&str; 3] = ["channel", "everyone", "here"];

/// Whether lowercased `name` is one of [`BROADCAST_WORDS`].
pub fn is_broadcast_word(name: &str) -> bool {
    BROADCAST_WORDS.contains(&name)
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account TEXT NOT NULL,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    conv TEXT NOT NULL,
    msgid TEXT NOT NULL,
    reaction TEXT NOT NULL DEFAULT '',
    ts TEXT NOT NULL,
    is_read INTEGER NOT NULL DEFAULT 0,
    UNIQUE (account, kind, msgid, actor, reaction)
);
CREATE INDEX IF NOT EXISTS activity_account ON activity (account, id);
CREATE INDEX IF NOT EXISTS activity_msgid ON activity (msgid);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    store::once(conn, "activity_backfill", backfill)?;
    Ok(())
}

/// Build the feed from rows stored before this table existed. Everything
/// it adds is already read.
fn backfill(conn: &Connection) -> Result<()> {
    let msgs = store::select_messages(
        conn,
        "WHERE account IS NOT NULL AND deleted = 0 ORDER BY seq",
        [],
    )?;
    for m in &msgs {
        let (Some(conv), Some(actor)) = (Conv::from_key(&m.conv), m.account.as_deref()) else {
            continue;
        };
        let event = Event {
            conv: &conv,
            msgid: &m.msgid,
            actor,
            ts: &m.ts,
            read: true,
        };
        let broadcasts = m.command == "PRIVMSG";
        on_message(conn, &event, &m.text, m.reply_to.as_deref(), broadcasts)?;
    }
    let mut stmt = conn.prepare(
        "SELECT r.msgid, r.account, r.reaction, m.conv, m.ts FROM reactions r
           JOIN messages m ON m.msgid = r.msgid
          WHERE m.deleted = 0 ORDER BY r.id",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (msgid, actor, reaction, conv, ts) in rows {
        let Some(conv) = Conv::from_key(&conv) else {
            continue;
        };
        let event = Event {
            conv: &conv,
            msgid: &msgid,
            actor: &actor,
            ts: &ts,
            read: true,
        };
        on_reaction(conn, &event, &reaction)?;
    }
    Ok(())
}

fn is_mention_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

/// Bytes that can be part of an IRC nick (or an email local part) right
/// before `@`, which make that `@` not a mention.
fn is_nick_byte(b: u8) -> bool {
    is_mention_byte(b) || b"[]\\`^{}|".contains(&b)
}

/// Lowercased account names mentioned in `text`, in order, without repeats.
pub fn mentions(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'@' || (i > 0 && is_nick_byte(bytes[i - 1])) {
            i += 1;
            continue;
        }
        let start = i + 1;
        let mut end = start;
        while end < bytes.len() && is_mention_byte(bytes[end]) {
            end += 1;
        }
        if end > start {
            let name = text[start..end].to_ascii_lowercase();
            if !out.contains(&name) {
                out.push(name);
            }
        }
        i = end.max(i + 1);
    }
    out
}

/// Who did what, where, and when.
pub struct Event<'a> {
    pub conv: &'a Conv,
    pub msgid: &'a str,
    pub actor: &'a str,
    pub ts: &'a str,
    /// Insert items as already read (backfill).
    pub read: bool,
}

fn insert(
    conn: &Connection,
    account: &str,
    kind: &str,
    e: &Event<'_>,
    reaction: &str,
) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO activity (account, kind, actor, conv, msgid, reaction, ts, is_read)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            account,
            kind,
            e.actor,
            e.conv.key(),
            e.msgid,
            reaction,
            e.ts,
            e.read
        ],
    )?;
    Ok(())
}

/// Ingest: mention, broadcast, keyword, and reply items for a new message.
/// `root` is the thread root when the message is a reply. `broadcasts` is
/// true for a PRIVMSG: in a channel, `@channel` / `@everyone` / `@here` then
/// notify the members (a channel NOTICE ignores them). Keywords are not
/// matched for backfilled (`e.read`) history.
pub fn on_message(
    conn: &Connection,
    e: &Event<'_>,
    text: &str,
    root: Option<&str>,
    broadcasts: bool,
) -> Result<()> {
    let actor = e.actor.to_ascii_lowercase();
    let mut notified: Vec<String> = vec![actor];
    let channel = match e.conv {
        Conv::Channel(c) => Some(c.as_str()),
        Conv::Dm(..) => None,
    };
    let mut broadcast: Option<&str> = None;
    let mut names: Vec<String> = Vec::new();
    for name in mentions(text) {
        if channel.is_some() && is_broadcast_word(&name) {
            if broadcasts && broadcast != Some(BROADCAST) {
                broadcast = Some(if name == "here" { HERE } else { BROADCAST });
            }
            continue;
        }
        names.push(name);
    }
    // Direct mentions first, then group members, so a person named directly
    // and through a group gets one item.
    let mut targets: Vec<String> = names.clone();
    for name in &names {
        for member in crate::groups::members_of(conn, name)?.unwrap_or_default() {
            if !targets.contains(&member) {
                targets.push(member);
            }
        }
    }
    for name in targets {
        if notified.contains(&name) || !e.conv.visible_to(conn, &name)? {
            continue;
        }
        insert(conn, &name, MENTION, e, "")?;
        notified.push(name);
    }
    if let (Some(kind), Some(channel)) = (broadcast, channel) {
        for member in store::members_of(conn, channel)? {
            if notified.contains(&member) {
                continue;
            }
            insert(conn, &member, kind, e, "")?;
            notified.push(member);
        }
    }
    let followers = match root {
        Some(r) => crate::threads::followers(conn, r)?,
        None => Vec::new(),
    };
    if let (Some(channel), false) = (channel, e.read) {
        // `keyword_watchers` joins current membership: channels and group
        // DMs the account is in.
        for (account, keywords) in crate::prefs::keyword_watchers(conn, channel)? {
            if notified.contains(&account)
                || (root.is_some() && !followers.contains(&account))
                || !crate::prefs::matches_keywords(text, &keywords)
            {
                continue;
            }
            insert(conn, &account, KEYWORD, e, "")?;
            notified.push(account);
        }
    }
    for p in followers {
        if notified.contains(&p) || !e.conv.visible_to(conn, &p)? {
            continue;
        }
        insert(conn, &p, REPLY, e, "")?;
        notified.push(p);
    }
    Ok(())
}

/// Ingest: a reaction item for the author of `e.msgid`.
pub fn on_reaction(conn: &Connection, e: &Event<'_>, reaction: &str) -> Result<()> {
    let Some(target) = store::message_ref(conn, e.msgid)? else {
        return Ok(());
    };
    let Some(author) = target.account.map(|a| a.to_ascii_lowercase()) else {
        return Ok(());
    };
    if author.eq_ignore_ascii_case(e.actor) || !e.conv.visible_to(conn, &author)? {
        return Ok(());
    }
    insert(conn, &author, REACTION, e, reaction)
}

/// Ingest: `actor` removed `reaction` (all of theirs when empty) from `msgid`.
pub fn on_unreaction(conn: &Connection, msgid: &str, actor: &str, reaction: &str) -> Result<()> {
    conn.execute(
        "DELETE FROM activity
          WHERE kind = 'reaction' AND msgid = ?1 AND lower(actor) = ?2
            AND (?3 = '' OR reaction = ?3)",
        params![msgid, actor.to_ascii_lowercase(), reaction],
    )?;
    Ok(())
}

/// Drop every item about `msgid` (the message was deleted).
pub fn remove_for_message(conn: &Connection, msgid: &str) -> Result<()> {
    conn.execute("DELETE FROM activity WHERE msgid = ?1", params![msgid])?;
    Ok(())
}

/// One feed item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Item {
    pub id: i64,
    pub kind: String,
    pub actor: String,
    pub conv: String,
    pub msgid: String,
    pub ts: String,
    pub text: String,
    pub reaction: Option<String>,
    pub read: bool,
}

/// A page of the feed, newest first.
#[derive(Debug, Clone, Serialize)]
pub struct Feed {
    pub items: Vec<Item>,
    pub unread: i64,
    pub has_more: bool,
}

/// `me`'s feed items older than item id `before`, newest first.
pub fn feed(conn: &Connection, me: &str, before: Option<i64>, limit: u32) -> Result<Feed> {
    let me = me.to_ascii_lowercase();
    let filter = format!(
        "FROM activity a JOIN messages m ON m.msgid = a.msgid
         WHERE a.account = ?1 AND m.deleted = 0 AND {}",
        store::visible_sql("?1")
    );
    let mut stmt = conn.prepare(&format!(
        "SELECT a.id, a.kind, a.actor, a.conv, a.msgid, a.ts, m.text, a.reaction, a.is_read
         {filter} AND a.id < ?2 ORDER BY a.id DESC LIMIT ?3"
    ))?;
    let mut items = stmt
        .query_map(
            params![me, before.unwrap_or(i64::MAX), i64::from(limit) + 1],
            |r| {
                let conv: String = r.get(3)?;
                let reaction: String = r.get(7)?;
                Ok(Item {
                    id: r.get(0)?,
                    kind: r.get(1)?,
                    actor: r.get(2)?,
                    conv: Conv::from_key(&conv)
                        .map(|c| c.label(&me))
                        .unwrap_or_default(),
                    msgid: r.get(4)?,
                    ts: r.get(5)?,
                    text: r.get(6)?,
                    reaction: (!reaction.is_empty()).then_some(reaction),
                    read: r.get(8)?,
                })
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let has_more = items.len() > limit as usize;
    items.truncate(limit as usize);
    let unread: i64 = conn.query_row(
        &format!("SELECT COUNT(*) {filter} AND a.is_read = 0"),
        params![me],
        |r| r.get(0),
    )?;
    Ok(Feed {
        items,
        unread,
        has_more,
    })
}

/// Mark all of `me`'s items read.
pub fn mark_all_read(conn: &Connection, me: &str) -> Result<()> {
    conn.execute(
        "UPDATE activity SET is_read = 1 WHERE account = ?1 AND is_read = 0",
        params![me.to_ascii_lowercase()],
    )?;
    Ok(())
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/activity", get(get_feed))
        .route("/v1/activity/read", post(read_all))
}

#[derive(Deserialize)]
struct FeedQuery {
    before: Option<String>,
    limit: Option<String>,
}

async fn get_feed(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<FeedQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let limit = clamp_limit(q.limit.as_deref())?;
    let before = match q.before.as_deref().filter(|s| !s.is_empty()) {
        Some(b) => Some(
            b.parse::<i64>()
                .map_err(|_| ApiError::bad_request("bad before cursor"))?,
        ),
        None => None,
    };
    let f = with_db(&st, move |c| feed(c, &me, before, limit)).await?;
    Ok(Json(json!(f)))
}

async fn read_all(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    with_db(&st, move |c| mark_all_read(c, &me)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};

    #[test]
    fn mention_parsing() {
        assert_eq!(mentions("hi @alice"), ["alice"]);
        assert_eq!(mentions("@Bob, @bob and @carol!"), ["bob", "carol"]);
        assert_eq!(mentions("(@al_ice-1.)"), ["al_ice-1"]);
        assert_eq!(mentions("@@bob"), ["bob"]);
        assert_eq!(mentions("é@bob"), ["bob"]);
        for none in [
            "mail bob@example.com",
            "x@alice",
            "[x]@bob",
            "@",
            "@ bob",
            "a @!",
            "ping ops@channel.example",
        ] {
            assert!(mentions(none).is_empty(), "{none}");
        }
        // Parsing is the same for broadcast words; on_message tells them apart.
        assert_eq!(mentions("@Channel @here @everyone"), ["channel", "here", "everyone"]);
        assert!(is_broadcast_word("everyone"));
        assert!(!is_broadcast_word("channels"));
    }

    #[test]
    fn broadcasts_notify_current_members_except_the_sender() {
        let fx = Fx::new();
        let joins = [("j1", "alice"), ("j2", "bob"), ("j3", "carol"), ("j4", "channel")];
        for (id, who) in joins {
            fx.feed(rec(id, "JOIN", who, "#lab", "", json!({})));
        }
        // erin left before the broadcasts; dave is only in another channel.
        fx.feed(rec("j5", "JOIN", "erin", "#lab", "", json!({})));
        fx.feed(rec("p5", "PART", "erin", "#lab", "", json!({})));
        fx.feed(rec("j6", "JOIN", "dave", "#side", "", json!({})));

        fx.feed(rec("c1", "PRIVMSG", "alice", "#lab", "@channel deploy at 5", json!({})));
        fx.feed(rec("c2", "PRIVMSG", "bob", "#lab", "@everyone fyi", json!({})));
        fx.feed(rec("c3", "PRIVMSG", "alice", "#lab", "@here standup", json!({})));
        // Both words: the stronger kind wins, one item each.
        fx.feed(rec("c4", "PRIVMSG", "alice", "#lab", "@here @channel", json!({})));
        // A direct mention beats the broadcast.
        fx.feed(rec("c5", "PRIVMSG", "alice", "#lab", "@channel esp. @bob", json!({})));
        // A thread reply with @here: the root author gets `here`, not `reply`.
        let reply = json!({"+draft/reply": "c2"});
        fx.feed(rec("c6", "PRIVMSG", "carol", "#lab", "@here same", reply));
        // A channel NOTICE never broadcasts.
        fx.feed(rec("n1", "NOTICE", "alice", "#lab", "@channel", json!({})));
        // DMs: no broadcast; the word is an ordinary account mention there.
        fx.feed(rec("d1", "PRIVMSG", "alice", "bob", "@channel @everyone", json!({})));
        fx.feed(rec("d2", "PRIVMSG", "alice", "channel", "hi @channel", json!({})));
        // Someone joining later does not see earlier broadcasts.
        fx.feed(rec("j7", "JOIN", "dave", "#lab", "", json!({})));

        let conn = fx.state.db.lock().unwrap();
        let items =
            |who: &str| -> Vec<(String, String, String)> { kinds(&feed(&conn, who, None, 50).unwrap()) };
        assert_eq!(
            items("bob"),
            [
                t(HERE, "carol", "c6"),
                t(MENTION, "alice", "c5"),
                t(BROADCAST, "alice", "c4"),
                t(HERE, "alice", "c3"),
                t(BROADCAST, "alice", "c1"),
            ]
        );
        assert_eq!(
            items("carol"),
            [
                t(BROADCAST, "alice", "c5"),
                t(BROADCAST, "alice", "c4"),
                t(HERE, "alice", "c3"),
                t(BROADCAST, "bob", "c2"),
                t(BROADCAST, "alice", "c1"),
            ]
        );
        assert_eq!(
            items("alice"),
            [t(HERE, "carol", "c6"), t(BROADCAST, "bob", "c2")]
        );
        // An account named `channel`: broadcast items in #lab, never a
        // mention there; in a DM `@channel` is a mention of it.
        let ch = items("channel");
        assert_eq!(ch[0], t(MENTION, "alice", "d2"));
        assert!(ch[1..].iter().all(|(k, _, _)| k == BROADCAST || k == HERE));
        assert_eq!(ch.len(), 7);
        assert!(items("erin").is_empty(), "left before");
        assert!(items("dave").is_empty(), "joined after");
    }

    fn kinds(f: &Feed) -> Vec<(String, String, String)> {
        f.items
            .iter()
            .map(|i| (i.kind.clone(), i.actor.clone(), i.msgid.clone()))
            .collect()
    }

    fn t(kind: &str, actor: &str, msgid: &str) -> (String, String, String) {
        (kind.into(), actor.into(), msgid.into())
    }

    #[test]
    fn ingest_fills_the_feed() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        // carol is not a member: her mention is skipped.
        fx.feed(rec(
            "c1",
            "PRIVMSG",
            "alice",
            "#lab",
            "@bob @carol @alice look",
            json!({}),
        ));
        fx.feed(rec(
            "c2",
            "PRIVMSG",
            "bob",
            "#lab",
            "ok",
            json!({"+draft/reply": "c1"}),
        ));
        fx.feed(rec("j3", "JOIN", "carol", "#lab", "", json!({})));
        let reply = json!({"+draft/reply": "c2"});
        fx.feed(rec("c3", "PRIVMSG", "carol", "#lab", "me too @bob", reply));
        let thumbs = json!({"+draft/react": "👍", "+draft/reply": "c1"});
        fx.feed(rec("r1", "TAGMSG", "carol", "#lab", "", thumbs.clone()));
        fx.feed(rec("r2", "TAGMSG", "alice", "#lab", "", thumbs));
        fx.feed(rec(
            "d1",
            "PRIVMSG",
            "bob",
            "alice",
            "hey @alice and @carol",
            json!({}),
        ));
        let conn = fx.state.db.lock().unwrap();

        let f = feed(&conn, "alice", None, 50).unwrap();
        assert_eq!(
            kinds(&f),
            [
                t(MENTION, "bob", "d1"),
                t(REACTION, "carol", "c1"),
                t(REPLY, "carol", "c3"),
                t(REPLY, "bob", "c2"),
            ]
        );
        assert_eq!(f.unread, 4);
        assert_eq!(f.items[0].conv, "@bob");
        assert_eq!(f.items[1].reaction.as_deref(), Some("👍"));
        assert_eq!(f.items[1].text, "@bob @carol @alice look");
        assert_eq!(f.items[3].reaction, None);
        // bob: mentioned in c1; c3 both mentions and replies to him: one item.
        let f = feed(&conn, "bob", None, 50).unwrap();
        assert_eq!(
            kinds(&f),
            [t(MENTION, "carol", "c3"), t(MENTION, "alice", "c1")]
        );
        // carol: not a member when mentioned; no DM access.
        assert!(feed(&conn, "carol", None, 50).unwrap().items.is_empty());

        // Paging and read state.
        let page = feed(&conn, "alice", None, 2).unwrap();
        assert!(page.has_more);
        let rest = feed(&conn, "alice", Some(page.items[1].id), 10).unwrap();
        assert_eq!(rest.items.len(), 2);
        assert!(!rest.has_more);
        mark_all_read(&conn, "ALICE").unwrap();
        let f = feed(&conn, "alice", None, 50).unwrap();
        assert_eq!(f.unread, 0);
        assert!(f.items.iter().all(|i| i.read));

        // Unreact removes the reaction item; deleted messages drop items.
        on_unreaction(&conn, "c1", "Carol", "").unwrap();
        assert_eq!(feed(&conn, "alice", None, 50).unwrap().items.len(), 3);
        remove_for_message(&conn, "c3").unwrap();
        assert_eq!(feed(&conn, "alice", None, 50).unwrap().items.len(), 2);
        conn.execute("UPDATE messages SET deleted = 1 WHERE msgid = 'd1'", [])
            .unwrap();
        assert_eq!(feed(&conn, "alice", None, 50).unwrap().items.len(), 1);
        // Leaving the channel hides its items.
        store::leave(&conn, "#lab", "alice").unwrap();
        assert!(feed(&conn, "alice", None, 50).unwrap().items.is_empty());
    }

    #[test]
    fn reactions_skip_self_and_anonymous_authors() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("c1", "PRIVMSG", "alice", "#lab", "x", json!({})));
        let conn = fx.state.db.lock().unwrap();
        let lab = Conv::channel("#lab");
        let lab = &lab;
        let e = |actor: &'static str, msgid: &'static str| Event {
            conv: lab,
            msgid,
            actor,
            ts: "t",
            read: false,
        };
        on_reaction(&conn, &e("ALICE", "c1"), "x").unwrap();
        on_reaction(&conn, &e("bob", "missing"), "x").unwrap();
        conn.execute("UPDATE messages SET account = NULL WHERE msgid = 'c1'", [])
            .unwrap();
        on_reaction(&conn, &e("bob", "c1"), "x").unwrap();
        assert!(feed(&conn, "alice", None, 50).unwrap().items.is_empty());
    }

    #[test]
    fn backfill_builds_read_items_once() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec("c1", "PRIVMSG", "alice", "#lab", "hi @bob", json!({})));
        fx.feed(rec(
            "c2",
            "PRIVMSG",
            "bob",
            "#lab",
            "yo",
            json!({"+draft/reply": "c1"}),
        ));
        let party = json!({"+draft/react": "🎉", "+draft/reply": "c1"});
        fx.feed(rec("r1", "TAGMSG", "bob", "#lab", "", party));
        let conn = fx.state.db.lock().unwrap();
        conn.execute_batch(
            "DELETE FROM activity; DELETE FROM migrations WHERE name = 'activity_backfill';",
        )
        .unwrap();
        migrate(&conn).unwrap();
        let f = feed(&conn, "alice", None, 50).unwrap();
        assert_eq!(f.items.len(), 2, "reply and reaction");
        assert_eq!(f.unread, 0);
        assert_eq!(feed(&conn, "bob", None, 50).unwrap().items.len(), 1);
        conn.execute_batch("DELETE FROM activity").unwrap();
        migrate(&conn).unwrap();
        assert!(feed(&conn, "alice", None, 50).unwrap().items.is_empty());
    }

    #[tokio::test]
    async fn feed_routes() {
        let fx = Fx::new();
        fx.feed(rec(
            "d1",
            "PRIVMSG",
            "bob",
            "alice",
            "ping @alice",
            json!({}),
        ));
        fx.feed(rec(
            "d2",
            "PRIVMSG",
            "bob",
            "alice",
            "again @alice",
            json!({}),
        ));
        let alice = fx.login("alice").await;
        let (s, b) = fx.get("/v1/activity?limit=1", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["unread"], 2);
        assert_eq!(b["has_more"], true);
        let item = &b["items"][0];
        assert_eq!(item["kind"], "mention");
        assert_eq!(item["actor"], "bob");
        assert_eq!(item["conv"], "@bob");
        assert_eq!(item["msgid"], "d2");
        assert_eq!(item["text"], "again @alice");
        assert_eq!(item["read"], false);
        assert!(item["reaction"].is_null());
        assert!(item["ts"].is_string());
        let id = item["id"].as_i64().unwrap();
        let (_, b) = fx
            .get(&format!("/v1/activity?before={id}"), Some(&alice))
            .await;
        assert_eq!(b["items"][0]["msgid"], "d1");
        assert_eq!(
            fx.get("/v1/activity?before=x", Some(&alice)).await.0,
            StatusCode::BAD_REQUEST
        );
        let (s, _) = fx
            .send("POST", "/v1/activity/read", Some(&alice), None)
            .await;
        assert_eq!(s, StatusCode::NO_CONTENT);
        let (_, b) = fx.get("/v1/activity", Some(&alice)).await;
        assert_eq!(b["unread"], 0);
        assert_eq!(b["items"][0]["read"], true);
        assert_eq!(
            fx.get("/v1/activity", None).await.0,
            StatusCode::UNAUTHORIZED
        );
    }

    #[test]
    fn keywords_notify_members_and_thread_followers() {
        let fx = Fx::new();
        for (id, who) in [("j1", "alice"), ("j2", "bob"), ("j3", "carol")] {
            fx.feed(rec(id, "JOIN", who, "#lab", "", json!({})));
        }
        {
            let conn = fx.state.db.lock().unwrap();
            let p = |k: &str| crate::prefs::Prefs {
                keywords: vec![k.to_string()],
                ..Default::default()
            };
            crate::prefs::put_prefs(&conn, "bob", &p("Deploy")).unwrap();
            crate::prefs::put_prefs(&conn, "carol", &p("deploy")).unwrap();
            // dave watches the word but is not in #lab.
            crate::prefs::put_prefs(&conn, "dave", &p("deploy")).unwrap();
        }
        // A direct mention beats the keyword; the sender's own keyword never counts.
        fx.feed(rec("k1", "PRIVMSG", "alice", "#lab", "DEPLOY now @bob", json!({})));
        fx.feed(rec("k2", "PRIVMSG", "alice", "#lab", "redeploy", json!({})));
        fx.feed(rec("k3", "PRIVMSG", "carol", "#lab", "deploy?", json!({})));
        // A reply: carol does not follow k1, so her keyword is quiet there;
        // bob follows (mentioned in the root) and gets `keyword`.
        let reply = json!({"+draft/reply": "k1"});
        fx.feed(rec("k4", "PRIVMSG", "alice", "#lab", "deploy done", reply));
        // 1:1 DMs never match keywords.
        fx.feed(rec("k5", "PRIVMSG", "alice", "carol", "deploy", json!({})));
        // A group DM does.
        fx.feed(rec("g1", "JOIN", "alice", "#gdm-x", "", json!({})));
        fx.feed(rec("g2", "JOIN", "carol", "#gdm-x", "", json!({})));
        fx.feed(rec("k6", "PRIVMSG", "alice", "#gdm-x", "deploy", json!({})));

        let conn = fx.state.db.lock().unwrap();
        let items = |who: &str| kinds(&feed(&conn, who, None, 50).unwrap());
        assert_eq!(
            items("bob"),
            [t(KEYWORD, "alice", "k4"), t(KEYWORD, "carol", "k3"), t(MENTION, "alice", "k1")]
        );
        assert_eq!(items("carol"), [t(KEYWORD, "alice", "k6"), t(KEYWORD, "alice", "k1")]);
        assert!(items("dave").is_empty());
        assert!(is_mention_like(KEYWORD) && is_mention_like(HERE));
        assert!(!is_mention_like(REPLY) && !is_mention_like(REACTION));
        // Keyword items count in the conversation's `mentions` badge.
        let u = crate::unread::summary(&conn, "bob", &Conv::channel("#lab")).unwrap();
        assert_eq!(u.mentions, 3, "k1 mention, k3 and k4 keywords");
    }
}
