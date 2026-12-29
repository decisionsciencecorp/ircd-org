//! Message edits and deletes, applied from the event log.
//!
//! - Edit: a `PRIVMSG` tagged `+dsc/edit=<msgid>`. It is not stored as a
//!   message. The target's text is replaced and it is marked edited.
//! - Delete: a `TAGMSG` tagged `+dsc/delete=<msgid>`. The target's text is
//!   cleared, it is marked deleted, and its search entry, reactions, pins,
//!   saves, activity items, file link, quote (`+dsc/quote`), and link
//!   previews are removed. An edit keeps the quote; its link previews are
//!   cleared until the preview worker looks at the new text.
//!
//! Both require the sender to be the target's author, the target to be in
//! the same conversation, and the target not to be deleted already.
//! Anything else is dropped (and not marked seen).

use anyhow::Result;
use rusqlite::{params, Connection};

use crate::ingest::Applied;
use crate::store::{self, MsgRef};
use crate::{activity, pins, saves, search};

pub const EDIT_TAG: &str = "+dsc/edit";
pub const DELETE_TAG: &str = "+dsc/delete";

/// The target if `sender` may change it from conversation key `conv`.
fn editable(conn: &Connection, target: &str, conv: &str, sender: &str) -> Result<Option<MsgRef>> {
    let Some(r) = store::message_ref(conn, target)? else {
        return Ok(None);
    };
    let authored = r
        .account
        .as_deref()
        .is_some_and(|a| a.eq_ignore_ascii_case(sender));
    Ok((r.conv == conv && !r.deleted && authored).then_some(r))
}

/// Replace the text of `target`. Returns whether it was allowed.
pub fn edit(conn: &Connection, target: &str, conv: &str, sender: &str, text: &str) -> Result<bool> {
    let Some(r) = editable(conn, target, conv, sender)? else {
        return Ok(false);
    };
    conn.execute(
        "UPDATE messages SET text = ?2, edited = 1 WHERE msgid = ?1",
        params![target, text],
    )?;
    search::index(conn, r.seq, text)?;
    // The links may have changed: the preview worker looks again.
    crate::previews::clear_message(conn, target)?;
    Ok(true)
}

/// Delete `target`. Returns whether it was allowed.
pub fn delete(conn: &Connection, target: &str, conv: &str, sender: &str) -> Result<bool> {
    let Some(r) = editable(conn, target, conv, sender)? else {
        return Ok(false);
    };
    conn.execute(
        "UPDATE messages SET text = '', deleted = 1, file_id = NULL, quote_msgid = NULL
          WHERE msgid = ?1",
        params![target],
    )?;
    search::unindex(conn, r.seq)?;
    conn.execute("DELETE FROM reactions WHERE msgid = ?1", params![target])?;
    pins::unpin(conn, target)?;
    saves::remove_for_message(conn, target)?;
    activity::remove_for_message(conn, target)?;
    crate::previews::forget_message(conn, target)?;
    Ok(true)
}

/// Ingest an edit record `msgid` from `sender` in conversation key `conv`.
pub fn apply_edit(
    conn: &Connection,
    msgid: &str,
    conv: &str,
    sender: Option<&str>,
    target: &str,
    text: &str,
) -> Result<Applied> {
    let Some(sender) = sender else {
        return Ok(Applied::Dropped);
    };
    if editable(conn, target, conv, sender)?.is_none() {
        return Ok(Applied::Dropped);
    }
    if !store::mark_seen(conn, msgid)? {
        return Ok(Applied::Duplicate);
    }
    edit(conn, target, conv, sender, text)?;
    Ok(Applied::Edited)
}

/// Ingest a delete record `msgid` from `sender` in conversation key `conv`.
pub fn apply_delete(
    conn: &Connection,
    msgid: &str,
    conv: &str,
    sender: Option<&str>,
    target: &str,
) -> Result<Applied> {
    let Some(sender) = sender else {
        return Ok(Applied::Dropped);
    };
    if editable(conn, target, conv, sender)?.is_none() {
        return Ok(Applied::Dropped);
    }
    if !store::mark_seen(conn, msgid)? {
        return Ok(Applied::Duplicate);
    }
    delete(conn, target, conv, sender)?;
    Ok(Applied::Deleted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx};
    use axum::http::StatusCode;
    use serde_json::json;

    fn edit_rec(id: &str, who: &str, target: &str, of: &str, text: &str) -> serde_json::Value {
        rec(id, "PRIVMSG", who, target, text, json!({ "+dsc/edit": of }))
    }

    fn delete_rec(id: &str, who: &str, target: &str, of: &str) -> serde_json::Value {
        rec(id, "TAGMSG", who, target, "", json!({ "+dsc/delete": of }))
    }

    fn seed(fx: &Fx) {
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        fx.feed(rec("c1", "PRIVMSG", "alice", "#lab", "teh plan", json!({})));
        fx.feed(rec("c2", "PRIVMSG", "bob", "#lab", "other", json!({})));
        fx.feed(rec("d1", "PRIVMSG", "alice", "bob", "dm text", json!({})));
    }

    #[test]
    fn edits_need_the_author_and_conversation() {
        let fx = Fx::new();
        seed(&fx);
        assert_eq!(
            fx.feed(edit_rec("e1", "bob", "#lab", "c1", "hacked")),
            Applied::Dropped
        );
        assert_eq!(
            fx.feed(edit_rec("e2", "alice", "#other", "c1", "x")),
            Applied::Dropped
        );
        assert_eq!(
            fx.feed(edit_rec("e3", "alice", "#lab", "zz", "x")),
            Applied::Dropped
        );
        assert_eq!(
            fx.feed(edit_rec("e4", "alice", "bob", "c1", "x")),
            Applied::Dropped
        );
        let mut anon = edit_rec("e5", "alice", "#lab", "c1", "x");
        anon["account"] = serde_json::Value::Null;
        assert_eq!(fx.feed(anon), Applied::Dropped);

        assert_eq!(
            fx.feed(edit_rec("e6", "ALICE", "#lab", "c1", "the plan")),
            Applied::Edited
        );
        assert_eq!(
            fx.feed(edit_rec("e6", "alice", "#lab", "c1", "again")),
            Applied::Duplicate
        );
        assert_eq!(
            fx.feed(edit_rec("e7", "bob", "alice", "d1", "x")),
            Applied::Dropped
        );
        assert_eq!(
            fx.feed(edit_rec("e8", "alice", "bob", "d1", "dm fixed")),
            Applied::Edited
        );
        // An empty edit tag is an ordinary message.
        let plain = rec(
            "m9",
            "PRIVMSG",
            "alice",
            "#lab",
            "plain",
            json!({ "+dsc/edit": "" }),
        );
        assert_eq!(fx.feed(plain), Applied::Message);

        let conn = fx.state.db.lock().unwrap();
        let m = store::get_message(&conn, "c1").unwrap().unwrap();
        assert_eq!(m.text, "the plan");
        assert!(m.edited && !m.deleted);
        assert!(
            store::get_message(&conn, "e6").unwrap().is_none(),
            "not a new message"
        );
        assert_eq!(
            store::get_message(&conn, "d1").unwrap().unwrap().text,
            "dm fixed"
        );
        assert!(!edit(&conn, "c2", "c:#lab", "alice", "x").unwrap());
    }

    #[test]
    fn deletes_clear_everything_attached() {
        let fx = Fx::new();
        seed(&fx);
        fx.feed(rec(
            "r1",
            "TAGMSG",
            "bob",
            "#lab",
            "",
            json!({"+draft/react": "👍", "+draft/reply": "c1"}),
        ));
        {
            let conn = fx.state.db.lock().unwrap();
            pins::pin(&conn, "c1", "c:#lab", "bob").unwrap();
            saves::save(&conn, "bob", "c1", None).unwrap();
        }
        fx.feed(rec(
            "c3",
            "PRIVMSG",
            "bob",
            "#lab",
            "@alice re",
            json!({"+draft/reply": "c1"}),
        ));
        assert_eq!(
            fx.feed(delete_rec("x1", "bob", "#lab", "c1")),
            Applied::Dropped
        );
        assert_eq!(
            fx.feed(delete_rec("x2", "alice", "#lab", "c1")),
            Applied::Deleted
        );
        assert_eq!(
            fx.feed(delete_rec("x3", "alice", "#lab", "c1")),
            Applied::Dropped,
            "already deleted"
        );
        assert_eq!(
            fx.feed(edit_rec("e1", "alice", "#lab", "c1", "back")),
            Applied::Dropped
        );
        let mut anon = delete_rec("x4", "bob", "#lab", "c2");
        anon["account"] = serde_json::Value::Null;
        assert_eq!(fx.feed(anon), Applied::Dropped);
        let mut no_id = delete_rec("", "bob", "#lab", "c2");
        no_id["msgid"] = json!("");
        assert_eq!(fx.feed(no_id), Applied::Malformed);
        let mut nobody = delete_rec("x5", "bob", "bob", "c2");
        nobody["target_account"] = serde_json::Value::Null;
        assert_eq!(fx.feed(nobody), Applied::Dropped);
        // A reused msgid is a duplicate even when the delete would be allowed.
        assert_eq!(
            fx.feed(delete_rec("c3", "bob", "#lab", "c2")),
            Applied::Duplicate
        );

        let conn = fx.state.db.lock().unwrap();
        let m = store::get_message(&conn, "c1").unwrap().unwrap();
        assert!(m.deleted);
        assert_eq!(m.text, "");
        assert!(m.reactions.is_empty());
        assert!(!m.pinned);
        assert_eq!(m.reply_count, 1, "replies stay");
        assert!(saves::get(&conn, "bob", "c1").unwrap().is_none());
        let q = search::parse_query("teh").unwrap();
        assert!(search::search(&conn, "alice", &q, None, 10, 0)
            .unwrap()
            .0
            .is_empty());
        // The mention in c3 survives; c1's own activity (bob's reaction) is gone.
        let f = activity::feed(&conn, "alice", None, 50).unwrap();
        assert_eq!(f.items.len(), 1);
        assert_eq!(f.items[0].msgid, "c3");
    }

    #[tokio::test]
    async fn api_shows_edit_and_delete_state() {
        let fx = Fx::new();
        seed(&fx);
        fx.feed(edit_rec("e1", "alice", "#lab", "c1", "the plan"));
        fx.feed(delete_rec("x1", "bob", "#lab", "c2"));
        let bob = fx.login("bob").await;
        let (s, b) = fx
            .get("/v1/channels/%23lab/tags?msgids=c1,c2", Some(&bob))
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["messages"][0]["edited"], true);
        assert_eq!(b["messages"][0]["text"], "the plan");
        assert_eq!(b["messages"][1]["deleted"], true);
        assert!(
            b["messages"][1].get("text").is_none(),
            "text only when edited"
        );
        let (_, b) = fx.get("/v1/messages?conv=%23lab", Some(&bob)).await;
        assert_eq!(b["messages"][0]["edited"], true);
        assert_eq!(b["messages"][0]["text"], "the plan");
        assert_eq!(b["messages"][1]["deleted"], true);
        assert_eq!(b["messages"][1]["text"], "");
        let (_, b) = fx.get("/v1/search?q=plan", Some(&bob)).await;
        assert_eq!(b["results"][0]["message"]["msgid"], "c1");
        let (_, b) = fx.get("/v1/search?q=other", Some(&bob)).await;
        assert!(b["results"].as_array().unwrap().is_empty());
    }
}
