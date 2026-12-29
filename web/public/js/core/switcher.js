// Quick switcher (Cmd/Ctrl+K) and unread-jump shortcuts: the logic behind
// ui/switcher.js. No DOM here.
//
// - switcherCandidates(): joined channels, 1:1 DMs, group DMs (by display
//   name or participants, never the raw `#gdm-` name), and people from the
//   sidecar's /v1/people who have no open DM.
// - rankCandidates(): empty query = unread first, then recently visited,
//   then the rest by name; with a query = match quality, then unread, then
//   recent. A leading '#' keeps only channels; a leading '@' keeps DMs,
//   group DMs, and people.
// - createVisits(): recently visited conversations (in memory, this tab).
// - nextUnread(): the previous / next unread conversation in sidebar order,
//   wrapping, skipping muted conversations.
// - shortcutFor(): keydown -> 'switcher' | 'shortcuts' | 'unread-prev' |
//   'unread-next' | null.

import { casefold } from './irc.js';

export const KINDS = Object.freeze(['channel', 'group', 'dm', 'person']);
const KIND_ORDER = { channel: 0, group: 1, dm: 2, person: 3 };
export const SWITCHER_LIMIT = 50;

/**
 * How well `query` matches `text` (both raw): a number (higher is better)
 * or 0 for no match. Exact > prefix > word prefix > substring > fuzzy
 * (every query character in order).
 */
export function matchScore(query, text) {
  const q = casefold(String(query || '').trim());
  const t = casefold(String(text || ''));
  if (!q) return 1;
  if (!t) return 0;
  if (t === q) return 1000;
  if (t.startsWith(q)) return 900 - Math.min(t.length - q.length, 99);
  const at = t.indexOf(q);
  if (at > 0) {
    // Start of a word (after a separator) beats the middle of one.
    const word = /[\s\-_.,:/#@]/.test(t[at - 1]);
    return (word ? 700 : 500) - Math.min(at, 99);
  }
  // Fuzzy: characters in order; tighter runs score higher.
  let ti = 0;
  let gaps = 0;
  let last = -1;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return 0;
    if (last >= 0) gaps += found - last - 1;
    last = found;
    ti = found + 1;
  }
  return Math.max(1, 300 - gaps * 10 - Math.min(t.length, 50));
}

/**
 * Switcher rows from the client state. `deps`:
 *   conversations: iterable of conversation objects (state.conversations.values())
 *   people: account names (side.people) or null
 *   selfNick: own nick (left out of people)
 *   isGroupDm(name): bool
 *   groupInfo(conv): {label, people}
 *   flags(conv): sidebar flags {unread, dim} (mutes applied)
 *   muted(conv): bool
 * Each row: {id, kind, label, title, sub, terms, conv, nick, unread, mention, muted, key}.
 * `label` is the sidecar conv label ("#chan", "@peer") or "@nick" for people.
 */
export function switcherCandidates({ conversations, people = null, selfNick = null, isGroupDm, groupInfo, flags, muted = () => false }) {
  const rows = [];
  const dmKeys = new Set();
  const selfKey = selfNick ? casefold(selfNick) : null;
  for (const c of conversations || []) {
    const f = flags(c) || {};
    const base = { conv: c, key: c.key, unread: Boolean(f.unread), mention: f.badge === 'mention', muted: Boolean(muted(c)) };
    if (c.type === 'channel') {
      if (!c.joined) continue;
      if (isGroupDm(c.name)) {
        const info = groupInfo(c) || { label: '', people: [] };
        rows.push({
          ...base,
          id: `group:${c.key}`,
          kind: 'group',
          label: casefold(c.name),
          title: info.label,
          sub: info.people.join(', '),
          count: info.count || info.people.length + 1,
          terms: [info.label, ...info.people],
        });
      } else {
        const bare = c.name.replace(/^#/, '');
        rows.push({ ...base, id: `channel:${c.key}`, kind: 'channel', label: casefold(c.name), title: c.name, sub: '', terms: [bare, c.name] });
      }
    } else if (c.type === 'dm') {
      dmKeys.add(c.key);
      rows.push({ ...base, id: `dm:${c.key}`, kind: 'dm', label: `@${c.key}`, title: c.name, sub: '', terms: [c.name], nick: c.name });
    }
  }
  const seen = new Set();
  for (const p of people || []) {
    const k = casefold(p || '');
    if (!k || k === selfKey || dmKeys.has(k) || seen.has(k)) continue;
    seen.add(k);
    rows.push({
      id: `person:${k}`,
      kind: 'person',
      label: `@${p}`,
      title: p,
      sub: '',
      terms: [p],
      nick: p,
      conv: null,
      key: k,
      unread: false,
      mention: false,
      muted: false,
    });
  }
  return rows;
}

/** {query, only} from what was typed: '#…' keeps channels, '@…' keeps people-shaped rows. */
export function parseQuery(raw) {
  const s = String(raw || '').trim();
  if (s.startsWith('#')) return { query: s.slice(1).trim(), only: ['channel'] };
  if (s.startsWith('@')) return { query: s.slice(1).trim(), only: ['dm', 'group', 'person'] };
  return { query: s, only: null };
}

/** Best score of a row's search terms (participants of a group DM count a little less). */
function rowScore(row, query) {
  let best = 0;
  row.terms.forEach((t, i) => {
    let s = matchScore(query, t);
    if (s && i > 0 && row.kind === 'group') s -= 50;
    if (s > best) best = s;
  });
  return best;
}

/**
 * Order `rows` for the switcher. `recent` maps a conversation key to its
 * recency (0 = most recent); `activeKey` is the open conversation (it goes
 * after the other recents when the query is empty).
 */
export function rankCandidates(rows, rawQuery, { recent = new Map(), activeKey = null, limit = SWITCHER_LIMIT } = {}) {
  const { query, only } = parseQuery(rawQuery);
  const pool = only ? rows.filter((r) => only.includes(r.kind)) : rows;
  const rec = (r) => (r.key === activeKey && !query ? Infinity : recent.has(r.key) && r.kind !== 'person' ? recent.get(r.key) : Infinity);
  const byName = (a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || casefold(a.title).localeCompare(casefold(b.title));
  let out;
  if (!query) {
    const bucket = (r) => (r.unread && r.key !== activeKey ? 0 : rec(r) !== Infinity ? 1 : r.kind === 'person' ? 3 : 2);
    out = pool
      .map((r) => ({ r, b: bucket(r), rc: rec(r) }))
      .sort((x, y) => x.b - y.b || (x.r.mention === y.r.mention ? 0 : x.r.mention ? -1 : 1) || x.rc - y.rc || byName(x.r, y.r))
      .map((x) => x.r);
  } else {
    out = pool
      .map((r) => ({ r, s: rowScore(r, query), rc: rec(r) }))
      .filter((x) => x.s > 0)
      .sort((x, y) => y.s - x.s || Number(y.r.unread) - Number(x.r.unread) || x.rc - y.rc || byName(x.r, y.r))
      .map((x) => x.r);
  }
  return out.slice(0, limit);
}

/** Selection index after a key: wraps both ways; -1 for an empty list. */
export function moveSelection(index, delta, length) {
  if (!length) return -1;
  const i = Number.isInteger(index) && index >= 0 ? index : delta > 0 ? -1 : 0;
  return (((i + delta) % length) + length) % length;
}

/** Recently visited conversation keys, most recent first (at most `max`). */
export function createVisits({ max = 30 } = {}) {
  let keys = [];
  return {
    visit(key) {
      if (!key) return;
      keys = [key, ...keys.filter((k) => k !== key)].slice(0, max);
    },
    forget(key) {
      keys = keys.filter((k) => k !== key);
    },
    /** A renamed channel keeps its place. */
    rename(from, to) {
      if (!from || !to || from === to) return;
      keys = keys.filter((k) => k !== to).map((k) => (k === from ? to : k));
    },
    clear() {
      keys = [];
    },
    list: () => keys.slice(),
    /** Map key -> recency (0 = most recent). */
    ranks: () => new Map(keys.map((k, i) => [k, i])),
  };
}

/**
 * The conversation key to open for Alt+Shift+Up (`dir` -1) or Down (+1):
 * the nearest unread, unmuted conversation in `order` (sidebar order) from
 * the active one, wrapping. The active one counts only when it is not on
 * screen (`activeSeen` false) and no other is unread. Null when none.
 * `order`: [{key, unread, muted}].
 */
export function nextUnread(order, activeKey, dir, { activeSeen = true } = {}) {
  const n = order.length;
  if (!n) return null;
  const step = dir < 0 ? -1 : 1;
  const want = (it) => it.unread && !it.muted;
  const at = order.findIndex((it) => it.key === activeKey);
  const start = at >= 0 ? at : step > 0 ? -1 : n;
  for (let i = 1; i <= n; i++) {
    const it = order[(((start + step * i) % n) + n) % n];
    if (it.key === activeKey) continue;
    if (want(it)) return it.key;
  }
  if (at >= 0 && !activeSeen && want(order[at])) return order[at].key;
  return null;
}

/** Whether the platform's shortcut modifier is ⌘ (Apple) rather than Ctrl. */
export function isApple(platform = '') {
  return /mac|iphone|ipad|ipod/i.test(String(platform));
}

/**
 * The app shortcut a keydown maps to, or null. Either Ctrl or ⌘ counts as
 * the modifier on every platform. `e`: {key, code, ctrlKey, metaKey, altKey,
 * shiftKey, isComposing}.
 */
export function shortcutFor(e) {
  if (!e || e.isComposing) return null;
  const mod = Boolean(e.ctrlKey || e.metaKey);
  const key = String(e.key || '');
  if (mod && !e.altKey && !e.shiftKey && (key.toLowerCase() === 'k' || e.code === 'KeyK')) return 'switcher';
  if (mod && !e.altKey && (key === '/' || key === '?' || e.code === 'Slash')) return 'shortcuts';
  if (e.altKey && e.shiftKey && !mod) {
    if (key === 'ArrowUp') return 'unread-prev';
    if (key === 'ArrowDown') return 'unread-next';
  }
  return null;
}

/**
 * Whether a shortcut may run now: signed in, and no other modal dialog
 * open (`openDialogs`: test ids of open dialogs). The switcher's and the
 * shortcuts dialog's own shortcut toggles them; nothing else fires while
 * either is open.
 */
const OWN_DIALOG = { switcher: 'switcher', shortcuts: 'shortcuts-dialog' };
export function shortcutAllowed(action, { signedIn = false, openDialogs = [] } = {}) {
  if (!action || !signedIn) return false;
  if (!openDialogs.length) return true;
  return openDialogs.length === 1 && openDialogs[0] === OWN_DIALOG[action];
}

/** The keyboard shortcuts dialog: [{keys: [[...combo]], text}] grouped by section. */
export function shortcutList(apple = false) {
  const mod = apple ? '⌘' : 'Ctrl';
  const alt = apple ? '⌥' : 'Alt';
  return [
    {
      section: 'Navigation',
      items: [
        { id: 'switcher', keys: [[mod, 'K']], text: 'Jump to a conversation or person' },
        { id: 'unread-prev', keys: [[alt, 'Shift', '↑']], text: 'Previous unread conversation' },
        { id: 'unread-next', keys: [[alt, 'Shift', '↓']], text: 'Next unread conversation' },
        { id: 'shortcuts', keys: [[mod, '/']], text: 'Show keyboard shortcuts' },
        { id: 'escape', keys: [['Esc']], text: 'Close a dialog, menu, or edit' },
      ],
    },
    {
      section: 'Composer',
      items: [
        { id: 'send', keys: [['Enter']], text: 'Send message' },
        { id: 'newline', keys: [['Shift', 'Enter']], text: 'New line' },
        { id: 'bold', keys: [[mod, 'B']], text: 'Bold' },
        { id: 'italic', keys: [[mod, 'I']], text: 'Italic' },
        { id: 'strike', keys: [[mod, 'Shift', 'X']], text: 'Strikethrough' },
        { id: 'code', keys: [[mod, 'E']], text: 'Code' },
        { id: 'quote', keys: [[mod, 'Shift', '9']], text: 'Quote' },
        { id: 'suggest', keys: [['@'], [':'], ['/']], text: 'Mention, emoji, or command suggestions (↑ ↓ to move, Enter or Tab to pick)' },
      ],
    },
  ];
}
