// Channel rename (ircd org mode, IRCv3 `draft/channel-rename`).
//
// An operator sends `RENAME <old> <new> [:reason]`. Every member's
// connection gets `:<op> RENAME <old> <new> :<reason>`, and the server
// keeps the history, members, operators, and modes. The client rekeys its
// own state in place (renameState) so the open conversation, its log, the
// composer draft, mutes, and levels carry over, and the sidecar
// (GET /v1/channels/renames, the `channel-rename` change) catches up a
// moment later. Earlier names stay aliases (createAliases) for old links
// and remembered channels; joining one answers
// `FAIL JOIN CHANNEL_RENAMED <old> <new>`.
//
// Group DMs (`#gdm-…`) and archived channels cannot be renamed. Every
// refusal is shown in plain words (renameFailText). No DOM.

import { casefold, isChannelName } from './irc.js';
import { isGroupDmName } from './meta.js';
import { normalizeChannelName } from './text.js';
import { typingKey } from './typing.js';

export const RENAME_CAP = 'draft/channel-rename';

export const RENAME_TEXT = Object.freeze({
  empty: 'Enter the new channel name.',
  same: 'The channel already has that name.',
  groupDm: 'Group messages cannot be renamed.',
  archived: 'Archived channels cannot be renamed. Unarchive it first.',
  notOp: 'Only channel operators can rename this channel.',
  notJoined: 'Join the channel to rename it.',
  invalid: 'That is not a valid channel name. Use letters, numbers, and dashes.',
  taken: (name) => `The name ${name} is already taken. Pick another name.`,
  failed: (old) => `${old} could not be renamed.`,
  noCap: 'This server cannot rename channels.',
});

/**
 * Who may rename `conv` and why not: {ok: true} or {ok: false, error}.
 * `archived` and `op` come from the caller (moderation and live IRC state).
 */
export function canRename(conv, { op = false, archived = false, cap = true } = {}) {
  if (!conv || conv.type !== 'channel' || !isChannelName(conv.name)) return { ok: false, error: RENAME_TEXT.invalid };
  if (isGroupDmName(conv.name)) return { ok: false, error: RENAME_TEXT.groupDm };
  if (!cap) return { ok: false, error: RENAME_TEXT.noCap };
  if (!conv.joined) return { ok: false, error: RENAME_TEXT.notJoined };
  if (archived) return { ok: false, error: RENAME_TEXT.archived };
  if (!op) return { ok: false, error: RENAME_TEXT.notOp };
  return { ok: true };
}

/**
 * The new name an operator typed for `oldName`: {ok: true, name} or
 * {ok: false, error}. A leading `#` is added; spaces become dashes (as
 * when creating a channel). Changing only the case is allowed.
 */
export function checkNewName(oldName, input, { maxLen = 50 } = {}) {
  const raw = String(input ?? '').trim();
  if (!raw || raw === '#') return { ok: false, error: RENAME_TEXT.empty };
  const name = normalizeChannelName(raw, maxLen);
  if (!name || name.length < 2) return { ok: false, error: RENAME_TEXT.invalid };
  if (isGroupDmName(name) || isGroupDmName(oldName)) return { ok: false, error: RENAME_TEXT.groupDm };
  if (name === oldName) return { ok: false, error: RENAME_TEXT.same };
  return { ok: true, name };
}

/**
 * Plain words for `FAIL RENAME <code> <old> <new> :<description>`
 * (params after the command). Known server descriptions are reworded;
 * anything else is shown as the server wrote it.
 */
export function renameFailText(params) {
  const p = Array.isArray(params) ? params : [];
  const code = String(p[1] || '').toUpperCase();
  const old = p[2] && p[2] !== '*' ? p[2] : 'The channel';
  const name = p[3] && p[3] !== '*' ? p[3] : 'that name';
  const desc = String(p.length > 4 ? p[p.length - 1] : '').trim();
  if (code === 'CHANNEL_NAME_IN_USE') return RENAME_TEXT.taken(name);
  const d = desc.toLowerCase();
  if (d.includes('group direct message')) return RENAME_TEXT.groupDm;
  if (d.includes('archived')) return RENAME_TEXT.archived;
  if (d.includes('invalid channel name')) return RENAME_TEXT.invalid;
  if (d.includes('already has that name')) return RENAME_TEXT.same;
  if (d.includes('reason too long')) return 'The reason is too long. Shorten it and try again.';
  if (d.includes('invalid reason')) return 'The reason cannot contain control characters.';
  if (desc) return `${RENAME_TEXT.failed(old)} ${desc.replace(/[.!]?$/, '.')}`;
  return RENAME_TEXT.failed(old);
}

/** The line shown in the channel: "alice renamed #old to #new". */
export function renamedText({ by = '', from, to, self = false, reason = '' } = {}) {
  const who = self ? 'You' : by || 'Someone';
  const why = String(reason || '').trim();
  return `${who} renamed ${from} to ${to}${why ? ` (${why})` : ''}`;
}

/** Move `map`'s entry from `from` to `to` (the moved value wins). */
export function rekeyMap(map, from, to) {
  if (!map || from === to || !map.has(from)) return false;
  const v = map.get(from);
  map.delete(from);
  map.set(to, v);
  return true;
}

/** Replace `from` with `to` in a Set. */
export function rekeySet(set, from, to) {
  if (!set || from === to || !set.has(from)) return false;
  set.delete(from);
  set.add(to);
  return true;
}

/**
 * Rekey the client state (core/state.js) for a channel renamed from
 * `fromName` to `toName`: the conversation (its log, unread counts,
 * members, modes, divider) keeps going under the new key and name, and so
 * do the active conversation, typing, invites, and the sidecar-backed
 * per-conversation state that lives in `state.side` (mutes, notify levels,
 * the open thread, a highlight, uploads, the Pins and Files tabs). The
 * sidecar membership set drops the old key but does not add the new one:
 * that waits for the sidecar to ingest the rename.
 *
 * A conversation already under the new key (a channel that used to have
 * that name, never joined here) is replaced. Returns {from, to, conv}
 * (keys and the conversation, or conv null when none was open).
 */
export function renameState(state, fromName, toName) {
  const from = casefold(fromName);
  const to = casefold(toName);
  const conv = state.conversations.get(from) || null;
  if (conv) {
    if (from !== to) {
      state.conversations.delete(from);
      state.conversations.set(to, conv);
    }
    conv.key = to;
    conv.name = toName;
    if (conv.log) conv.log.rev = (conv.log.rev || 0) + 1;
  }
  if (from !== to) {
    if (state.activeKey === from) state.activeKey = to;
    // Typing: keys are `<conv>` or `<conv>\0<root>`.
    const typing = state.typing;
    if (typing) {
      for (const k of [...typing.keys()]) {
        if (k === from || k.startsWith(`${from}\u0000`)) {
          const root = k === from ? null : k.slice(from.length + 1);
          rekeyMap(typing, k, typingKey(to, root));
        }
      }
    }
  }
  state.invites = (state.invites || []).map((i) => (casefold(i.channel) === from ? { ...i, channel: toName } : i));
  const side = state.side;
  if (side && from !== to) {
    side.members?.delete(from);
    rekeyMap(side.mutes, from, to);
    if (rekeyMap(side.notifyLevels, from, to)) {
      const lv = side.notifyLevels.get(to);
      side.notifyLevels.set(to, { ...lv, conv: casefold(toName) });
      side.notifyLevelsRev = (side.notifyLevelsRev || 0) + 1;
    }
    if (side.thread && side.thread.key === from) side.thread = { ...side.thread, key: to };
    if (side.highlight && side.highlight.key === from) side.highlight = { ...side.highlight, key: to };
    for (const u of side.uploads || []) if (u.key === from) u.key = to;
    for (const which of ['pins', 'files']) {
      if (side[which] && side[which].key === from) side[which] = { ...side[which], key: to };
    }
  }
  return { from, to, conv };
}

/**
 * `list` (sidebar sections, {id, name, collapsed, convs}) with conversation
 * label `fromLabel` replaced by `toLabel`; the same array when nothing
 * changed. A label already in the section is kept once.
 */
export function renameInSections(list, fromLabel, toLabel) {
  const from = casefold(fromLabel);
  const to = casefold(toLabel);
  if (from === to || !Array.isArray(list)) return list;
  let changed = false;
  const next = list.map((s) => {
    if (!s || !Array.isArray(s.convs) || !s.convs.some((c) => casefold(c) === from)) return s;
    changed = true;
    const convs = [];
    for (const c of s.convs) {
      const v = casefold(c) === from ? to : c;
      if (!convs.some((x) => casefold(x) === casefold(v))) convs.push(v);
    }
    return { ...s, convs };
  });
  return changed ? next : list;
}

/** Most aliases kept in memory. */
export const MAX_ALIASES = 500;

/**
 * Earlier channel names and what they are called now. `add(old, new)`
 * flattens chains (#a → #b → #c: both #a and #b resolve to #c) and a
 * rename back to an earlier name drops that alias. Keys are casefolded;
 * `resolve` returns the current name as last spelled, or null.
 */
export function createAliases() {
  const map = new Map(); // casefolded old -> current name

  const api = {
    get size() {
      return map.size;
    },
    add(oldName, newName) {
      if (!isChannelName(oldName) || !isChannelName(newName)) return false;
      const o = casefold(oldName);
      const n = casefold(newName);
      map.delete(n); // renamed back: that name is current again
      for (const [k, v] of map) if (casefold(v) === o || casefold(v) === n) map.set(k, newName);
      if (o !== n) map.set(o, newName);
      while (map.size > MAX_ALIASES) map.delete(map.keys().next().value);
      return true;
    },
    /** Take GET /v1/channels/renames ({renames: [{old, channel}]}), oldest first. */
    load(list) {
      for (const r of Array.isArray(list) ? list : []) {
        if (r && typeof r.old === 'string' && typeof r.channel === 'string') api.add(r.old, r.channel);
      }
    },
    resolve(name) {
      if (!isChannelName(name)) return null;
      return map.get(casefold(name)) || null;
    },
    clear() {
      map.clear();
    },
  };
  return api;
}
