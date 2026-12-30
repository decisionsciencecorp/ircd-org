//! Channel renames (org mode `RENAME` records, `EVENT-LOG.md` section 4.4).
//!
//! The daemon renames a channel in place: members, operators, topic, and
//! history keep going under the new name, and every earlier name stays
//! reserved for that channel for good. The record is `command` `RENAME`,
//! `target` the old name, `text` the new name, `account` the operator.
//!
//! On a `RENAME` the sidecar, in the ingest transaction:
//!
//! - moves every row keyed by the channel to the new name ([`MOVED`] lists
//!   each table and column, and a test checks the schema for any channel or
//!   conversation column it does not cover);
//! - points the old name at the new one in `channel_aliases`, flattening
//!   chains (`#a` → `#b` → `#c` leaves `#a` and `#b` both pointing at `#c`).
//!   Renaming back to an earlier name releases that alias;
//! - remembers the new spelling in `channel_names` (channel names are
//!   case-exact on IRC, so a case-only rename changes no key but changes
//!   what the scheduled-send worker joins).
//!
//! Ingest maps every later record through the aliases ([`route_target`]):
//! a message the daemon accepted just before the rename can be logged after
//! the `RENAME` record under the old name. The API maps old names too
//! ([`resolve`]): `in:#old` searches, old conversation links, and any
//! `conv=#old` read of a channel the caller is a member of.
//!
//! Visibility is unchanged: an alias answers only for current members of
//! the channel it points at, exactly like the new name.

use anyhow::Result;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::routing::get;
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};

use crate::api::{caller, with_db, ApiResult, Shared};
use crate::group_dms::is_group_dm_name;
use crate::store::Conv;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS channel_aliases (
    old TEXT PRIMARY KEY,
    channel TEXT NOT NULL,
    renamed_at TEXT NOT NULL,
    renamed_by TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS channel_aliases_channel ON channel_aliases (channel);
CREATE TABLE IF NOT EXISTS channel_names (
    channel TEXT PRIMARY KEY,
    name TEXT NOT NULL
) WITHOUT ROWID;
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// How one column names a channel, and what a rename does to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// `#name`, lowercased. The renamed channel's rows replace any rows a
    /// channel that used to have the new name left behind: membership,
    /// operators, and metadata follow the channel, never the name.
    Name,
    /// A `c:#name` conversation key. On a key clash (the table's key
    /// includes the conversation) the row already under the new name stays.
    Key,
    /// A conversation key in `drafts`: on a clash the newer `updated_at` wins
    /// (a client may save a draft for the new name before ingest catches up).
    KeyNewer,
    /// A conversation key in `read_markers`: on a clash the larger `seq` wins.
    KeyMax,
    /// A JSON array of conversation keys (`sidebar_sections.convs`).
    KeyList,
    /// `messages.target`: the channel as the log spelled it.
    Target,
}

/// Every column that names a channel, in the order a rename moves them
/// (`messages.target` before `messages.conv`, which selects its rows).
pub const MOVED: &[(&str, &str, Kind)] = &[
    ("messages", "target", Kind::Target),
    ("messages", "conv", Kind::Key),
    ("members", "channel", Kind::Name),
    ("channel_ops", "channel", Kind::Name),
    ("channel_meta", "channel", Kind::Name),
    ("activity", "conv", Kind::Key),
    ("bookmarks", "conv", Kind::Key),
    ("drafts", "conv", Kind::KeyNewer),
    ("files", "conv", Kind::Key),
    ("pins", "conv", Kind::Key),
    ("mutes", "conv", Kind::Key),
    ("notify_levels", "conv", Kind::Key),
    ("push_outbox", "conv", Kind::Key),
    ("reminders", "conv", Kind::Key),
    ("scheduled_messages", "conv", Kind::Key),
    ("read_markers", "conv", Kind::KeyMax),
    ("sidebar_sections", "convs", Kind::KeyList),
    // Threading hints for expired messages (`retention`): a reply after a
    // rename must still find its expired root.
    ("expired_roots", "conv", Kind::Key),
];

/// Channel or conversation columns a rename leaves alone, and why.
pub const EXEMPT: &[(&str, &str, &str)] = &[
    (
        "group_dms",
        "conv",
        "group DM channels (#gdm-) cannot be renamed",
    ),
    ("channel_aliases", "old", "the alias table itself"),
    (
        "channel_aliases",
        "channel",
        "the alias table itself (updated by on_rename)",
    ),
    (
        "channel_names",
        "channel",
        "the spelling table itself (updated by on_rename)",
    ),
];

/// Whether a column name looks like it holds a channel or conversation.
pub fn names_a_channel(column: &str) -> bool {
    let c = column.to_ascii_lowercase();
    c.contains("conv") || c.contains("channel") || c == "target"
}

/// The current (lowercased) name of `channel` if it is an earlier name of a
/// renamed channel, else `None`.
pub fn current(conn: &Connection, channel: &str) -> Result<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT channel FROM channel_aliases WHERE old = ?1",
            params![channel.to_ascii_lowercase()],
            |r| r.get(0),
        )
        .optional()?)
}

/// `conv` with an earlier channel name replaced by the current one. DMs and
/// names that were never renamed come back unchanged.
pub fn resolve(conn: &Connection, conv: Conv) -> Result<Conv> {
    match &conv {
        Conv::Channel(c) => Ok(match current(conn, c)? {
            Some(now) => Conv::Channel(now),
            None => conv,
        }),
        Conv::Dm(..) => Ok(conv),
    }
}

/// How IRC spells a channel: the name from its latest rename, else the
/// (lowercased) key itself.
pub fn spelling(conn: &Connection, channel: &str) -> Result<String> {
    let key = channel.to_ascii_lowercase();
    Ok(conn
        .query_row(
            "SELECT name FROM channel_names WHERE channel = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(key))
}

/// The channel an event-log `target` means now: `Some(new spelling)` when
/// it is an earlier name, `None` when it is current.
pub fn route_target(conn: &Connection, target: &str) -> Result<Option<String>> {
    match current(conn, target)? {
        Some(now) => Ok(Some(spelling(conn, &now)?)),
        None => Ok(None),
    }
}

/// Apply a `RENAME` record: `old` is now called `new`. Returns `false` (and
/// changes nothing) for a record the daemon never writes: a name that is
/// not a channel, or a group DM.
pub fn on_rename(
    conn: &Connection,
    old: &str,
    new: &str,
    by: Option<&str>,
    ts: &str,
) -> Result<bool> {
    if !old.starts_with('#')
        || !new.starts_with('#')
        || old.len() < 2
        || new.len() < 2
        || is_group_dm_name(old)
        || is_group_dm_name(new)
    {
        return Ok(false);
    }
    let old_k = old.to_ascii_lowercase();
    let new_k = new.to_ascii_lowercase();
    let ts = if ts.is_empty() {
        crate::clock::now_ts()
    } else {
        ts.to_string()
    };
    if old_k != new_k {
        move_rows(conn, &old_k, &new_k, new)?;
        // Renaming back to an earlier name releases that alias.
        conn.execute("DELETE FROM channel_aliases WHERE old = ?1", params![new_k])?;
        // Chains: everything that pointed at the old name points at the new.
        conn.execute(
            "UPDATE channel_aliases SET channel = ?2 WHERE channel = ?1",
            params![old_k, new_k],
        )?;
        conn.execute(
            "INSERT OR REPLACE INTO channel_aliases (old, channel, renamed_at, renamed_by)
             VALUES (?1, ?2, ?3, ?4)",
            params![old_k, new_k, ts, by.map(str::to_ascii_lowercase)],
        )?;
        conn.execute(
            "DELETE FROM channel_names WHERE channel = ?1",
            params![old_k],
        )?;
    }
    conn.execute(
        "INSERT INTO channel_names (channel, name) VALUES (?1, ?2)
         ON CONFLICT (channel) DO UPDATE SET name = excluded.name",
        params![new_k, new],
    )?;
    Ok(true)
}

/// Move every row of [`MOVED`] from `old` to `new` (both lowercased);
/// `spelled` is the new name as the log spelled it.
pub fn move_rows(conn: &Connection, old: &str, new: &str, spelled: &str) -> Result<()> {
    let (old_key, new_key) = (format!("c:{old}"), format!("c:{new}"));
    for (table, col, kind) in MOVED {
        match kind {
            Kind::Target => {
                conn.execute(
                    &format!("UPDATE {table} SET {col} = ?2 WHERE conv = ?1"),
                    params![old_key, spelled],
                )?;
            }
            Kind::Name => {
                // Rows a channel that used to be called `new` left behind
                // are never inherited, even when the renamed one has none.
                conn.execute(
                    &format!("DELETE FROM {table} WHERE {col} = ?1"),
                    params![new],
                )?;
                move_column(conn, table, col, old, new)?;
            }
            Kind::Key => move_column(conn, table, col, &old_key, &new_key)?,
            Kind::KeyNewer => {
                conn.execute(
                    "DELETE FROM drafts WHERE conv = ?2 AND EXISTS (
                         SELECT 1 FROM drafts o WHERE o.conv = ?1
                            AND o.account = drafts.account AND o.reply_to = drafts.reply_to
                            AND o.updated_at > drafts.updated_at)",
                    params![old_key, new_key],
                )?;
                move_column(conn, table, col, &old_key, &new_key)?;
            }
            Kind::KeyMax => {
                conn.execute(
                    "UPDATE read_markers SET seq = (
                         SELECT MAX(read_markers.seq, o.seq) FROM read_markers o
                          WHERE o.conv = ?1 AND o.account = read_markers.account)
                      WHERE conv = ?2 AND account IN
                            (SELECT account FROM read_markers WHERE conv = ?1)",
                    params![old_key, new_key],
                )?;
                move_column(conn, table, col, &old_key, &new_key)?;
            }
            Kind::KeyList => move_key_lists(conn, table, col, &old_key, &new_key)?,
        }
    }
    Ok(())
}

/// `UPDATE OR IGNORE` to the new value, then drop what a key clash left.
fn move_column(conn: &Connection, table: &str, col: &str, old: &str, new: &str) -> Result<()> {
    conn.execute(
        &format!("UPDATE OR IGNORE {table} SET {col} = ?2 WHERE {col} = ?1"),
        params![old, new],
    )?;
    conn.execute(
        &format!("DELETE FROM {table} WHERE {col} = ?1"),
        params![old],
    )?;
    Ok(())
}

/// Replace `old` with `new` in every JSON key list of `table.col` (rowid
/// tables and `WITHOUT ROWID` alike: rows are matched on the old value).
fn move_key_lists(conn: &Connection, table: &str, col: &str, old: &str, new: &str) -> Result<()> {
    let mut stmt = conn.prepare(&format!(
        "SELECT DISTINCT {col} FROM {table} WHERE instr({col}, ?1) > 0"
    ))?;
    let rows = stmt
        .query_map(params![old], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    drop(stmt);
    for raw in rows {
        let Some(next) = renamed_list(&raw, old, new) else {
            continue;
        };
        conn.execute(
            &format!("UPDATE {table} SET {col} = ?2 WHERE {col} = ?1"),
            params![raw, next],
        )?;
    }
    Ok(())
}

/// The JSON list `raw` with `old` replaced by `new` (kept once, in the
/// old entry's place), or `None` when it is not a list holding `old`.
pub fn renamed_list(raw: &str, old: &str, new: &str) -> Option<String> {
    let list: Vec<Value> = serde_json::from_str(raw).ok()?;
    if !list.iter().any(|v| v.as_str() == Some(old)) {
        return None;
    }
    let mut out: Vec<Value> = Vec::with_capacity(list.len());
    for v in list {
        let v = if v.as_str() == Some(old) {
            Value::from(new)
        } else {
            v
        };
        if v.as_str() == Some(new) && out.iter().any(|x| x.as_str() == Some(new)) {
            continue;
        }
        out.push(v);
    }
    Some(Value::from(out).to_string())
}

/// One earlier name of a channel the caller is in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Alias {
    /// The earlier name (lowercased).
    pub old: String,
    /// The channel's current name (lowercased).
    pub channel: String,
    /// When the channel stopped being called `old`.
    pub renamed_at: String,
    /// Who renamed it then (lowercased), if the record named someone.
    pub renamed_by: Option<String>,
}

/// Earlier names of the channels `account` is a member of, oldest first.
pub fn aliases_for(conn: &Connection, account: &str) -> Result<Vec<Alias>> {
    let mut stmt = conn.prepare(
        "SELECT a.old, a.channel, a.renamed_at, a.renamed_by
           FROM channel_aliases a
           JOIN members mb ON mb.channel = a.channel AND mb.account = ?1
          ORDER BY a.renamed_at, a.old",
    )?;
    let rows = stmt
        .query_map(params![account.to_ascii_lowercase()], |r| {
            Ok(Alias {
                old: r.get(0)?,
                channel: r.get(1)?,
                renamed_at: r.get(2)?,
                renamed_by: r.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

// ---------------------------------------------------------------- API

pub fn routes() -> Router<Shared> {
    Router::new().route("/v1/channels/renames", get(list_route))
}

/// `GET /v1/channels/renames`: earlier names of the caller's channels, so a
/// client can open an old link or a remembered name.
async fn list_route(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let list = with_db(&st, move |c| aliases_for(c, &me)).await?;
    Ok(Json(json!({ "renames": list })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingest::{self, Applied};
    use crate::store;
    use crate::testutil::{rec, Fx};
    use axum::http::StatusCode;

    fn rename(msgid: &str, by: &str, old: &str, new: &str) -> Value {
        let mut v = rec(msgid, "RENAME", by, old, new, json!({}));
        v["ts"] = Value::from(format!("2026-12-29T11:00:{:02}.000Z", msgid.len()));
        v
    }

    fn count(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    /// Every user table and its columns: (name, type, notnull, has default, pk).
    fn tables(conn: &Connection) -> Vec<(String, Vec<(String, String, bool, bool, i64)>)> {
        let names: Vec<String> = conn
            .prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table'
                   AND name NOT LIKE 'sqlite_%' ORDER BY name",
            )
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        names
            .into_iter()
            .map(|t| {
                let cols = conn
                    .prepare(&format!("PRAGMA table_info({t})"))
                    .unwrap()
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)? != 0,
                            r.get::<_, Option<String>>(4)?.is_some(),
                            r.get::<_, i64>(5)?,
                        ))
                    })
                    .unwrap()
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .unwrap();
                (t, cols)
            })
            .collect()
    }

    /// A new table with a channel or conversation column must be listed in
    /// MOVED (and moved) or in EXEMPT (with a reason).
    #[test]
    fn every_channel_column_is_moved_or_exempt() {
        let dir = tempfile::tempdir().unwrap();
        let conn = store::open(&dir.path().join("h.sqlite3")).unwrap();
        let mut seen = Vec::new();
        for (table, cols) in tables(&conn) {
            for (col, ..) in cols {
                seen.push((table.clone(), col.clone()));
                if !names_a_channel(&col) {
                    continue;
                }
                let listed = MOVED.iter().any(|(t, c, _)| *t == table && *c == col)
                    || EXEMPT.iter().any(|(t, c, _)| *t == table && *c == col);
                assert!(
                    listed,
                    "{table}.{col} names a channel: add it to renames::MOVED or EXEMPT"
                );
            }
        }
        // And nothing listed is stale.
        for (t, c, _) in MOVED {
            assert!(
                seen.iter().any(|(a, b)| a == t && b == c),
                "MOVED lists missing {t}.{c}"
            );
        }
        for (t, c, why) in EXEMPT {
            assert!(!why.is_empty());
            assert!(
                seen.iter().any(|(a, b)| a == t && b == c),
                "EXEMPT lists missing {t}.{c}"
            );
        }
        assert!(
            names_a_channel("Conv") && names_a_channel("channel_id") && names_a_channel("target")
        );
        assert!(!names_a_channel("target_account") && !names_a_channel("msgid"));
    }

    /// Fill every MOVED table with a row naming `#old` (other required
    /// columns get placeholders), rename, and check that no text column of
    /// any table still names `#old` outside the exempt ones.
    #[test]
    fn rename_moves_every_listed_table_and_leaves_nothing_behind() {
        let dir = tempfile::tempdir().unwrap();
        let conn = store::open(&dir.path().join("h.sqlite3")).unwrap();
        let schema = tables(&conn);
        let mut done: Vec<&str> = Vec::new();
        for (table, col, _) in MOVED {
            if done.contains(table) {
                continue;
            }
            done.push(*table);
            let cols = &schema.iter().find(|(t, _)| t == table).unwrap().1;
            let mut names = Vec::new();
            let mut values: Vec<rusqlite::types::Value> = Vec::new();
            for (name, ty, notnull, has_default, pk) in cols {
                let listed = MOVED.iter().find(|(t, c, _)| t == table && c == name);
                let v: rusqlite::types::Value = match listed.map(|(_, _, k)| *k) {
                    Some(Kind::Name) => "#old".to_string().into(),
                    Some(Kind::Target) => "#Old".to_string().into(),
                    Some(Kind::KeyList) => r#"["@bob","c:#old"]"#.to_string().into(),
                    Some(_) => "c:#old".to_string().into(),
                    None if name == "updated_at" || name == "ts" || name == "created_at" => {
                        "2026-12-29T00:00:00.000Z".to_string().into()
                    }
                    None if !*notnull
                        || *has_default
                        || (*pk > 0 && ty.eq_ignore_ascii_case("INTEGER")) =>
                    {
                        continue
                    }
                    None if ty.eq_ignore_ascii_case("INTEGER") => 1i64.into(),
                    None => format!("x-{name}").into(),
                };
                names.push(name.clone());
                values.push(v);
            }
            let marks = vec!["?"; names.len()].join(", ");
            conn.execute(
                &format!(
                    "INSERT INTO {table} ({}) VALUES ({marks})",
                    names.join(", ")
                ),
                rusqlite::params_from_iter(values),
            )
            .unwrap_or_else(|e| panic!("insert into {table} ({col}): {e}"));
        }
        assert!(on_rename(
            &conn,
            "#Old",
            "#New",
            Some("Alice"),
            "2026-12-29T11:00:00.000Z"
        )
        .unwrap());

        for (table, cols) in tables(&conn) {
            for (col, ty, ..) in cols {
                if !ty.eq_ignore_ascii_case("TEXT")
                    || EXEMPT.iter().any(|(t, c, _)| *t == table && *c == col)
                {
                    continue;
                }
                let n = count(
                    &conn,
                    &format!(
                        "SELECT COUNT(*) FROM {table} WHERE lower({col}) IN ('#old', 'c:#old')
                            OR instr({col}, '\"c:#old\"') > 0"
                    ),
                );
                assert_eq!(n, 0, "{table}.{col} still names #old");
            }
        }
        for (table, col, kind) in MOVED {
            let want = match kind {
                Kind::Name => "'#new'".to_string(),
                Kind::Target => "'#New'".to_string(),
                Kind::KeyList => r#"'["@bob","c:#new"]'"#.to_string(),
                _ => "'c:#new'".to_string(),
            };
            let n = count(
                &conn,
                &format!("SELECT COUNT(*) FROM {table} WHERE {col} = {want}"),
            );
            assert_eq!(n, 1, "{table}.{col} moved to the new name");
        }
        assert_eq!(current(&conn, "#OLD").unwrap().as_deref(), Some("#new"));
        assert_eq!(spelling(&conn, "#new").unwrap(), "#New");
        assert_eq!(spelling(&conn, "#never").unwrap(), "#never");
    }

    #[test]
    fn aliases_chain_release_and_case_only() {
        let dir = tempfile::tempdir().unwrap();
        let conn = store::open(&dir.path().join("h.sqlite3")).unwrap();
        on_rename(&conn, "#a", "#b", Some("alice"), "t1").unwrap();
        on_rename(&conn, "#b", "#c", None, "t2").unwrap();
        assert_eq!(
            current(&conn, "#a").unwrap().as_deref(),
            Some("#c"),
            "chains are flattened"
        );
        assert_eq!(current(&conn, "#b").unwrap().as_deref(), Some("#c"));
        assert_eq!(current(&conn, "#c").unwrap(), None);
        // Back to an earlier name: that alias is released, the one left is added.
        on_rename(&conn, "#c", "#A", Some("bob"), "t3").unwrap();
        assert_eq!(current(&conn, "#a").unwrap(), None);
        assert_eq!(current(&conn, "#b").unwrap().as_deref(), Some("#a"));
        assert_eq!(current(&conn, "#c").unwrap().as_deref(), Some("#a"));
        assert_eq!(spelling(&conn, "#a").unwrap(), "#A");
        assert_eq!(
            spelling(&conn, "#c").unwrap(),
            "#c",
            "an old name's spelling is dropped"
        );
        // Case only: no alias, no move, just the spelling.
        on_rename(&conn, "#A", "#a", None, "").unwrap();
        assert_eq!(current(&conn, "#a").unwrap(), None);
        assert_eq!(spelling(&conn, "#A").unwrap(), "#a");
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM channel_aliases"), 2);
        assert_eq!(route_target(&conn, "#B").unwrap().as_deref(), Some("#a"));
        assert_eq!(route_target(&conn, "#a").unwrap(), None);
        // Records the daemon never writes change nothing.
        for (o, n) in [
            ("lab", "#x"),
            ("#x", "y"),
            ("#", "#x"),
            ("#gdm-abc", "#x"),
            ("#x", "#GDM-x"),
        ] {
            assert!(!on_rename(&conn, o, n, None, "t").unwrap(), "{o} -> {n}");
        }
        let dm = Conv::dm("alice", "bob");
        assert_eq!(resolve(&conn, dm.clone()).unwrap(), dm);
        assert_eq!(
            resolve(&conn, Conv::channel("#C")).unwrap(),
            Conv::channel("#a")
        );
    }

    #[test]
    fn clashes_keep_the_right_row() {
        let dir = tempfile::tempdir().unwrap();
        let conn = store::open(&dir.path().join("h.sqlite3")).unwrap();
        conn.execute_batch(
            "INSERT INTO members VALUES ('#old', 'alice'), ('#new', 'mallory');
             INSERT INTO channel_ops VALUES ('#new', 'mallory');
             INSERT INTO channel_meta (channel, description) VALUES ('#new', 'stale');
             INSERT INTO drafts VALUES ('alice', 'c:#old', '', 'older', '2026-12-29T10:00:00.000Z'),
                                       ('alice', 'c:#new', '', 'newer', '2026-12-29T11:00:00.000Z'),
                                       ('bob', 'c:#old', '', 'bob new', '2026-12-29T12:00:00.000Z'),
                                       ('bob', 'c:#new', '', 'bob old', '2026-12-29T09:00:00.000Z');
             INSERT INTO read_markers VALUES ('alice', 'c:#old', 9), ('alice', 'c:#new', 4),
                                             ('bob', 'c:#old', 2), ('bob', 'c:#new', 7);
             INSERT INTO mutes (account, conv, created) VALUES ('alice', 'c:#old', 'x'), ('alice', 'c:#new', 'y');
             INSERT INTO sidebar_sections (account, id, position, name, convs, updated_at)
               VALUES ('alice', 's1', 0, 'S', '[\"c:#new\",\"c:#old\",\"@bob\"]', 'x'),
                      ('alice', 's2', 1, 'T', 'not json c:#old', 'x');",
        )
        .unwrap();
        on_rename(&conn, "#old", "#new", Some("alice"), "t").unwrap();
        let members = store::members_of(&conn, "#new").unwrap();
        assert_eq!(
            members,
            ["alice"],
            "a stale member of an earlier #new gains nothing"
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM channel_ops"), 0);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM channel_meta"),
            0,
            "stale metadata dropped"
        );
        let draft = |who: &str| -> String {
            conn.query_row(
                "SELECT text FROM drafts WHERE account = ?1 AND conv = 'c:#new'",
                [who],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(draft("alice"), "newer");
        assert_eq!(draft("bob"), "bob new");
        assert_eq!(crate::unread::marker(&conn, "alice", "c:#new").unwrap(), 9);
        assert_eq!(crate::unread::marker(&conn, "bob", "c:#new").unwrap(), 7);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM mutes"), 1);
        let convs: String = conn
            .query_row(
                "SELECT convs FROM sidebar_sections WHERE id = 's1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(convs, r#"["c:#new","@bob"]"#, "kept once");
        assert_eq!(renamed_list("[1]", "a", "b"), None);
        assert_eq!(renamed_list("{}", "a", "b"), None);
    }

    /// alice (op) and bob in #boaring with history, a thread, a pin, a
    /// bookmark, bob's mute and draft; carol elsewhere.
    fn seed(fx: &Fx) {
        fx.feed(rec(
            "j1",
            "JOIN",
            "alice",
            "#boaring",
            "",
            json!({"dsc/op": "1"}),
        ));
        fx.feed(rec(
            "j2",
            "JOIN",
            "bob",
            "#boaring",
            "",
            json!({"dsc/op": "0"}),
        ));
        fx.feed(rec("j3", "JOIN", "carol", "#side", "", json!({})));
        fx.feed(rec(
            "c1",
            "PRIVMSG",
            "alice",
            "#boaring",
            "deploy notes",
            json!({}),
        ));
        fx.feed(rec(
            "c2",
            "PRIVMSG",
            "bob",
            "#boaring",
            "reply",
            json!({"+draft/reply": "c1"}),
        ));
    }

    #[tokio::test]
    async fn ingest_renames_and_maps_late_records() {
        let fx = Fx::new();
        seed(&fx);
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;
        let (s, _) = fx.send("PUT", "/v1/pins/c1", Some(&alice), None).await;
        assert!(s.is_success());
        let (s, _) = fx
            .send("PUT", "/v1/mutes/%23boaring", Some(&bob), Some(json!({})))
            .await;
        assert!(s.is_success(), "{s}");
        let (s, _) = fx
            .send(
                "PUT",
                "/v1/drafts",
                Some(&bob),
                Some(json!({"conv": "#boaring", "text": "half"})),
            )
            .await;
        assert!(s.is_success());

        assert_eq!(
            fx.feed(rename("r1", "alice", "#boaring", "#Boring")),
            Applied::Renamed
        );
        assert_eq!(
            fx.feed(rename("r1", "alice", "#boaring", "#Boring")),
            Applied::Duplicate,
            "replay"
        );
        // A message accepted just before the rename, logged after it.
        assert_eq!(
            fx.feed(rec("c3", "PRIVMSG", "bob", "#boaring", "late", json!({}))),
            Applied::Message
        );
        // Edits and reactions name the old channel too.
        let edit = rec(
            "e1",
            "PRIVMSG",
            "alice",
            "#BOARING",
            "deploy notes v2",
            json!({"+dsc/edit": "c1"}),
        );
        assert_eq!(fx.feed(edit), Applied::Edited);
        let react = rec(
            "t1",
            "TAGMSG",
            "bob",
            "#boaring",
            "",
            json!({"+draft/react": "👍", "+draft/reply": "c1"}),
        );
        assert_eq!(fx.feed(react), Applied::Reaction);

        let (s, b) = fx.get("/v1/messages?conv=%23boring", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["conv"], "#boring");
        let ids: Vec<&str> = b["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["msgid"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["c1", "c2", "c3"]);
        assert_eq!(b["messages"][0]["target"], "#Boring");
        assert_eq!(b["messages"][0]["text"], "deploy notes v2");
        assert_eq!(b["messages"][0]["pinned"], true);
        assert_eq!(b["messages"][0]["reactions"][0]["reaction"], "👍");
        // The old name answers for members, with the new label.
        let (s, b) = fx.get("/v1/messages?conv=%23boaring", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["conv"], "#boring");
        assert_eq!(
            fx.get("/v1/messages?conv=%23boaring", Some(&carol)).await.0,
            StatusCode::NOT_FOUND
        );
        let (_, b) = fx
            .get("/v1/search?q=deploy%20in:%23boaring", Some(&bob))
            .await;
        assert_eq!(b["results"][0]["conv"], "#boring", "{b}");
        assert_eq!(
            fx.get("/v1/search?q=deploy%20in:%23boaring", Some(&carol))
                .await
                .0,
            StatusCode::NOT_FOUND
        );
        let (s, b) = fx
            .get("/v1/channels/%23boaring/tags?msgids=c1", Some(&bob))
            .await;
        assert_eq!(s, StatusCode::OK, "{b}");
        assert_eq!(b["messages"][0]["msgid"], "c1");
        let (_, b) = fx.get("/v1/messages/c2/context", Some(&bob)).await;
        assert_eq!(b["conv"], "#boring", "old permalinks resolve by msgid");

        // Membership, mutes, drafts, channels list.
        let (_, b) = fx.get("/v1/channels", Some(&bob)).await;
        assert_eq!(b["channels"], json!(["#boring"]));
        let (_, b) = fx.get("/v1/mutes", Some(&bob)).await;
        assert_eq!(b["mutes"][0]["conv"], "#boring", "{b}");
        let (_, b) = fx.get("/v1/drafts", Some(&bob)).await;
        assert_eq!(b["drafts"][0]["conv"], "#boring", "{b}");
        let (_, b) = fx.get("/v1/channels/details", Some(&alice)).await;
        assert_eq!(b["channels"][0]["name"], "#boring");
        assert_eq!(
            b["channels"][0]["is_op"], true,
            "operators follow the channel"
        );

        // Aliases: members only.
        let (s, b) = fx.get("/v1/channels/renames", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(
            b["renames"],
            json!([{"old": "#boaring", "channel": "#boring", "renamed_at": "2026-12-29T11:00:02.000Z", "renamed_by": "alice"}])
        );
        let (_, b) = fx.get("/v1/channels/renames", Some(&carol)).await;
        assert_eq!(b["renames"], json!([]));
        assert_eq!(
            fx.get("/v1/channels/renames", None).await.0,
            StatusCode::UNAUTHORIZED
        );

        // Membership changes after the rename, under the old name, follow it.
        fx.feed(rec("p1", "PART", "bob", "#boaring", "", json!({})));
        assert!(!store::is_member(&fx.state.db.lock().unwrap(), "#boring", "bob").unwrap());

        // Change feed: one rename hint for the new name.
        assert!(
            ingest::change_hints(Applied::Renamed, br##"{"target":"#a","text":"#b"}"##)
                .contains(&("channel-rename", Conv::channel("#b")))
        );
        assert!(
            ingest::change_hints(Applied::Renamed, br##"{"target":"#a","text":"b"}"##).is_empty()
        );
    }

    #[test]
    fn group_dm_renames_are_dropped_but_marked_seen() {
        let dir = tempfile::tempdir().unwrap();
        let conn = store::open(&dir.path().join("h.sqlite3")).unwrap();
        let line = |v: Value| ingest::apply_line(&conn, v.to_string().as_bytes()).unwrap();
        assert_eq!(
            line(rename("g1", "alice", "#gdm-abc", "#x")),
            Applied::Dropped
        );
        assert_eq!(
            line(rename("g1", "alice", "#gdm-abc", "#x")),
            Applied::Duplicate
        );
        assert_eq!(line(rename("g2", "alice", "#a", "nick")), Applied::Dropped);
        assert_eq!(
            line(rename("", "alice", "#a", "#b")),
            Applied::Renamed,
            "no msgid: applied, not deduplicated"
        );
        assert_eq!(current(&conn, "#a").unwrap().as_deref(), Some("#b"));
    }
}
