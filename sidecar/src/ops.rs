//! Channel operator status from the event log (`EVENT-LOG.md` section 4.3).
//!
//! Org mode only. An org-mode `JOIN` record carries the server-set tag
//! `dsc/op` (`"1"` or `"0"`), authoritative for that account at that point
//! in the log; an absent tag means unknown, which reads as "not an
//! operator". `OP` / `DEOP` records change the status of a current member
//! (`account`) in a channel (`target`); they are not membership changes.
//! `PART` and `KICK` clear it. Only the exact key `dsc/op` counts: clients
//! can set `+` tags, so `+dsc/op` (or any other spelling) is never trusted.
//!
//! Channel and account names are ASCII-lowercased like `members`.

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{Map, Value};

/// The server-set tag on org-mode `JOIN` records. Never `+`-prefixed.
pub const OP_TAG: &str = "dsc/op";

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS channel_ops (
    channel TEXT NOT NULL,
    account TEXT NOT NULL,
    PRIMARY KEY (channel, account)
) WITHOUT ROWID;
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// Whether a `JOIN` record's tags say the joiner is an operator. Only the
/// exact key [`OP_TAG`] with the string value `"1"` does.
pub fn join_tag_is_op(tags: &Map<String, Value>) -> bool {
    tags.get(OP_TAG).and_then(Value::as_str) == Some("1")
}

/// Set or clear `account`'s operator status in `channel`.
pub fn set(conn: &Connection, channel: &str, account: &str, op: bool) -> Result<()> {
    let channel = channel.to_ascii_lowercase();
    let account = account.to_ascii_lowercase();
    if op {
        conn.execute(
            "INSERT OR IGNORE INTO channel_ops (channel, account) VALUES (?1, ?2)",
            params![channel, account],
        )?;
    } else {
        conn.execute(
            "DELETE FROM channel_ops WHERE channel = ?1 AND account = ?2",
            params![channel, account],
        )?;
    }
    Ok(())
}

/// Ingest of a `JOIN` record: its `dsc/op` tag states the status again
/// (absent or anything but `"1"` is not an operator).
pub fn on_join(
    conn: &Connection,
    channel: &str,
    account: &str,
    tags: &Map<String, Value>,
) -> Result<()> {
    set(conn, channel, account, join_tag_is_op(tags))
}

/// Ingest of a `PART` or `KICK` record: the status ends with membership.
pub fn on_leave(conn: &Connection, channel: &str, account: &str) -> Result<()> {
    set(conn, channel, account, false)
}

/// Ingest of an `OP` (`op = true`) or `DEOP` record. `OP` for an account
/// that is not a current member is ignored. Returns whether it applied.
pub fn on_mode(conn: &Connection, channel: &str, account: &str, op: bool) -> Result<bool> {
    if op && !crate::store::is_member(conn, channel, account)? {
        return Ok(false);
    }
    set(conn, channel, account, op)?;
    Ok(true)
}

/// Whether `account` is an operator of `channel` right now. Only a current
/// member can be one.
pub fn is_op(conn: &Connection, channel: &str, account: &str) -> Result<bool> {
    let hit: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM channel_ops o
               JOIN members m ON m.channel = o.channel AND m.account = o.account
              WHERE o.channel = ?1 AND o.account = ?2",
            params![channel.to_ascii_lowercase(), account.to_ascii_lowercase()],
            |r| r.get(0),
        )
        .optional()?;
    Ok(hit.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingest::Applied;
    use crate::testutil::{rec, Fx};
    use serde_json::json;

    fn op_rec(msgid: &str, command: &str, account: &str, channel: &str) -> Value {
        let mut v = rec(msgid, command, account, channel, "", json!({}));
        v["prefix"] = Value::from("chanop!u@h");
        v
    }

    #[test]
    fn join_tag_is_authoritative_and_exact() {
        let fx = Fx::new();
        assert_eq!(
            fx.feed(rec("j1", "JOIN", "Alice", "#Lab", "", json!({"dsc/op": "1"}))),
            Applied::Joined
        );
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({"dsc/op": "0"})));
        fx.feed(rec("j3", "JOIN", "carol", "#lab", "", json!({})));
        // A client-settable spelling, a number, or "true" never counts.
        fx.feed(rec("j4", "JOIN", "dave", "#lab", "", json!({"+dsc/op": "1"})));
        fx.feed(rec("j5", "JOIN", "erin", "#lab", "", json!({"dsc/op": 1})));
        fx.feed(rec("j6", "JOIN", "frank", "#lab", "", json!({"dsc/op": "true"})));
        let conn = fx.state.db.lock().unwrap();
        assert!(is_op(&conn, "#LAB", "ALICE").unwrap(), "case-folded");
        for who in ["bob", "carol", "dave", "erin", "frank", "nobody"] {
            assert!(!is_op(&conn, "#lab", who).unwrap(), "{who}");
        }
        assert!(!is_op(&conn, "#other", "alice").unwrap());
    }

    #[test]
    fn op_deop_part_kick_and_rejoin() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({"dsc/op": "1"})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({"dsc/op": "0"})));
        let ops = |who: &str| {
            let conn = fx.state.db.lock().unwrap();
            is_op(&conn, "#lab", who).unwrap()
        };
        assert_eq!(fx.feed(op_rec("o1", "OP", "Bob", "#LAB")), Applied::OpChanged);
        assert!(ops("bob"));
        // Duplicate records are deduplicated like membership records.
        assert_eq!(fx.feed(op_rec("o1", "OP", "bob", "#lab")), Applied::Duplicate);
        assert_eq!(fx.feed(op_rec("o2", "DEOP", "bob", "#lab")), Applied::OpChanged);
        assert!(!ops("bob"));
        assert_eq!(fx.feed(op_rec("o2", "DEOP", "bob", "#lab")), Applied::Duplicate);
        // Not membership changes.
        assert!(fx.state.db.lock().unwrap().query_row(
            "SELECT COUNT(*) = 2 FROM members WHERE channel = '#lab'",
            [],
            |r| r.get::<_, bool>(0)
        ).unwrap());

        // OP for a non-member is ignored, and stays ignored after a later join.
        assert_eq!(fx.feed(op_rec("o3", "OP", "carol", "#lab")), Applied::Dropped);
        fx.feed(rec("j3", "JOIN", "carol", "#lab", "", json!({})));
        assert!(!ops("carol"));
        // DEOP for a non-member is harmless.
        assert_eq!(fx.feed(op_rec("o4", "DEOP", "zed", "#lab")), Applied::OpChanged);

        // PART and KICK clear the status; a rejoin states it again.
        fx.feed(rec("p1", "PART", "alice", "#lab", "", json!({})));
        assert!(!ops("alice"));
        fx.feed(rec("j4", "JOIN", "alice", "#lab", "", json!({})));
        assert!(!ops("alice"), "absent tag: not an operator");
        fx.feed(rec("j5", "JOIN", "alice", "#lab", "", json!({"dsc/op": "1"})));
        assert!(ops("alice"), "a repeat JOIN still states the status");
        let mut kick = rec("k1", "KICK", "alice", "#lab", "", json!({}));
        kick["prefix"] = Value::from("bob!u@h");
        fx.feed(kick);
        assert!(!ops("alice"));

        // Malformed operator records are dropped.
        let mut anon = op_rec("o5", "OP", "bob", "#lab");
        anon["account"] = Value::Null;
        assert_eq!(fx.feed(anon), Applied::Dropped);
        assert_eq!(fx.feed(op_rec("o6", "OP", "bob", "bob")), Applied::Dropped);
    }

    #[test]
    fn stale_row_without_membership_is_not_an_operator() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        set(&conn, "#lab", "alice", true).unwrap();
        assert!(!is_op(&conn, "#lab", "alice").unwrap());
        crate::store::join(&conn, "#lab", "alice").unwrap();
        assert!(is_op(&conn, "#lab", "alice").unwrap());
        assert!(!on_mode(&conn, "#lab", "bob", true).unwrap());
        assert!(on_mode(&conn, "#lab", "alice", false).unwrap());
        assert!(!is_op(&conn, "#lab", "alice").unwrap());
        migrate(&conn).unwrap();
    }
}
