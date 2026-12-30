// Message metadata from the sidecar and from client tags: threads,
// reactions, edits, deletes, pins, files. Pure functions over the message
// objects of messages.js.

import { casefold } from './irc.js';
import { addMessage, isQuoteId, QUOTE_TAG, quoteIdOf } from './messages.js';
import { parseAction } from './text.js';
import { normalizePreviews } from './previews.js';

export const TAGS = Object.freeze({
  reply: '+draft/reply',
  react: '+draft/react',
  unreact: '+draft/unreact',
  edit: '+dsc/edit',
  del: '+dsc/delete',
  file: '+dsc/file',
  quote: QUOTE_TAG,
});

// Older spellings the sidecar also accepts.
const REPLY_NAMES = [TAGS.reply, '+reply'];
const REACT_NAMES = [TAGS.react, '+react'];
const UNREACT_NAMES = [TAGS.unreact, '+unreact'];

/** Reactions offered by the picker. Each is well under the 32-byte limit. */
export const COMMON_REACTIONS = Object.freeze(['👍', '❤️', '😂', '🎉', '👀', '✅', '🙏', '🔥']);

function firstTag(tags, names) {
  if (!tags) return null;
  for (const n of names) {
    const v = tags[n];
    if (typeof v === 'string' && v !== '') return v;
  }
  return null;
}

export const replyTag = (tags) => firstTag(tags, REPLY_NAMES);
export const reactTag = (tags) => firstTag(tags, REACT_NAMES);
export const unreactTag = (tags) => firstTag(tags, UNREACT_NAMES);

/** "nick!user@host" -> "nick". */
export function nickFromPrefix(prefix) {
  const s = String(prefix || '');
  const i = s.search(/[!@]/);
  return i === -1 ? s : s.slice(0, i);
}

/** Text of a stored line: {kind, text}, with CTCP ACTION unwrapped. */
export function lineText(raw) {
  const action = parseAction(raw || '');
  return action !== null ? { kind: 'action', text: action } : { kind: 'privmsg', text: String(raw || '') };
}

function copyReactions(list) {
  return (Array.isArray(list) ? list : [])
    .filter((r) => r && typeof r.reaction === 'string')
    .map((r) => ({
      reaction: r.reaction,
      count: Number(r.count) || (Array.isArray(r.accounts) ? r.accounts.length : 0),
      accounts: Array.isArray(r.accounts) ? [...r.accounts] : [],
    }));
}

/**
 * A sidecar `quoted` object -> {msgid, unavailable: true} or
 * {msgid, conv, account, time, text, deleted}; null when malformed. A
 * visible quote missing its conversation counts as unavailable.
 */
export function normalizeQuoted(q) {
  if (!q || typeof q !== 'object' || !isQuoteId(q.msgid)) return null;
  if (q.unavailable || typeof q.conv !== 'string' || !parseConvLabel(q.conv)) return { msgid: q.msgid, unavailable: true };
  const time = Date.parse(q.ts);
  const deleted = Boolean(q.deleted);
  return {
    msgid: q.msgid,
    conv: q.conv,
    account: typeof q.account === 'string' && q.account ? q.account : null,
    time: Number.isFinite(time) ? time : 0,
    text: deleted ? '' : String(q.text ?? ''),
    deleted,
  };
}

/** A sidecar message object -> fields for messages.addMessage(). */
export function fromApiMessage(m, { detached = false } = {}) {
  const { kind, text } = m.command === 'NOTICE' ? { kind: 'notice', text: String(m.text || '') } : lineText(m.text);
  const time = Date.parse(m.ts);
  return {
    msgid: m.msgid,
    author: nickFromPrefix(m.prefix) || m.account || null,
    account: m.account || null,
    text: m.deleted ? '' : text,
    time: Number.isFinite(time) ? time : 0,
    tags: m.tags && typeof m.tags === 'object' ? { ...m.tags } : {},
    kind,
    replyTo: m.reply_to || null,
    broadcast: Boolean(m.broadcast) && Boolean(m.reply_to),
    replyCount: m.reply_count || 0,
    reactions: m.deleted ? [] : copyReactions(m.reactions),
    edited: Boolean(m.edited),
    deleted: Boolean(m.deleted),
    pinned: Boolean(m.pinned) && !m.deleted,
    file: m.deleted ? null : m.file || null,
    fileId: m.file?.id || (m.tags && m.tags[TAGS.file]) || null,
    quoteId: m.deleted ? null : normalizeQuoted(m.quoted)?.msgid || quoteIdOf(m.tags),
    quoted: m.deleted ? null : normalizeQuoted(m.quoted),
    previews: m.deleted ? [] : normalizePreviews(m.previews),
    detached,
    e2e: m.e2e === 'ok' || m.e2e === 'fail' ? m.e2e : null,
    e2eReason: m.e2e === 'fail' ? m.e2e_reason || 'damaged' : null,
  };
}

/**
 * Apply sidecar state (a channel tag-info entry or a full message object) to
 * a stored message. `fullText` takes `text` even when not edited (full
 * message objects always carry the current text).
 */
export function applyInfo(msg, info, { fullText = false } = {}) {
  if (!msg || !info) return false;
  if ('reply_to' in info) msg.replyTo = info.reply_to || null;
  if ('broadcast' in info) msg.broadcast = Boolean(info.broadcast) && Boolean(msg.replyTo);
  if ('reply_count' in info) msg.replyCount = Number(info.reply_count) || 0;
  if (Array.isArray(info.reactions)) msg.reactions = copyReactions(info.reactions);
  if ('edited' in info) msg.edited = Boolean(info.edited);
  if ('deleted' in info) msg.deleted = Boolean(info.deleted);
  if ('pinned' in info) msg.pinned = Boolean(info.pinned);
  if ('file' in info) {
    // A missing link right after an upload is ingest lag: keep what we know.
    if (info.file) {
      msg.file = info.file;
      msg.fileId = info.file.id;
    } else if (!msg.fileId) {
      msg.file = null;
    }
  }
  if ('quoted' in info) {
    // `null` (GET /v1/quotes): the message quotes nothing.
    const q = normalizeQuoted(info.quoted);
    msg.quoted = q;
    if (q) msg.quoteId = q.msgid;
    else if (info.quoted === null) msg.quoteId = null;
  }
  // Link previews: only an entry that carries them (partial updates such as
  // pin marks or quotes leave them alone).
  if (Array.isArray(info.previews)) msg.previews = normalizePreviews(info.previews);
  // Encryption state: set by core/e2ee-session.js when it decrypted `text`.
  if (info.e2e === 'ok' || info.e2e === 'fail') {
    msg.e2e = info.e2e;
    msg.e2eReason = info.e2e === 'fail' ? info.e2e_reason || 'damaged' : null;
  }
  if (msg.deleted) {
    msg.text = '';
    msg.reactions = [];
    msg.file = null;
    msg.pinned = false;
    msg.quoteId = null;
    msg.quoted = null;
    msg.previews = [];
  } else if (typeof info.text === 'string' && (fullText || msg.edited)) {
    msg.text = msg.kind === 'action' ? lineText(info.text).text : info.text;
  }
  return true;
}

/**
 * Merge sidecar message objects into a log: new ones are added, known ones
 * take the sidecar state. Returns the number added.
 */
export function mergeApiMessages(log, list, { detached = false } = {}) {
  let added = 0;
  for (const m of list || []) {
    if (!m || !m.msgid) continue;
    const r = addMessage(log, fromApiMessage(m, { detached }));
    if (r.added) added++;
    else applyInfo(r.msg, m, { fullText: true });
  }
  log.rev++;
  return added;
}

/** Thread root for a reply to `parent` (threads are one level deep). */
export function resolveRoot(log, parent) {
  const p = log.byMsgid.get(parent);
  return p && p.replyTo ? p.replyTo : parent;
}

const same = (a, b) => Boolean(a && b && casefold(a) === casefold(b));

/** True when `account` is among the reactors of `reaction` on `msg`. */
export function hasReacted(msg, reaction, account) {
  const g = msg.reactions.find((r) => r.reaction === reaction);
  return Boolean(g && g.accounts.some((a) => same(a, account)));
}

/** Add `account` to a reaction group. Idempotent. Returns true on change. */
export function addReaction(msg, reaction, account) {
  if (!reaction || !account || msg.deleted) return false;
  let g = msg.reactions.find((r) => r.reaction === reaction);
  if (!g) {
    g = { reaction, count: 0, accounts: [] };
    msg.reactions.push(g);
  }
  if (g.accounts.some((a) => same(a, account))) return false;
  g.accounts.push(account);
  g.count = g.accounts.length;
  return true;
}

/** Remove `account` from a reaction group. Idempotent. Returns true on change. */
export function removeReaction(msg, reaction, account) {
  const i = msg.reactions.findIndex((r) => r.reaction === reaction);
  if (i === -1) return false;
  const g = msg.reactions[i];
  const before = g.accounts.length;
  g.accounts = g.accounts.filter((a) => !same(a, account));
  if (g.accounts.length === before) return false;
  g.count = g.accounts.length;
  if (!g.count) msg.reactions.splice(i, 1);
  return true;
}

/** True when the sender ({account, nick}) wrote `msg`. */
export function isAuthor(msg, { account = null, nick = null } = {}) {
  if (!msg || msg.kind === 'system') return false;
  if (msg.account && account) return same(msg.account, account);
  return same(msg.author, nick) || (!msg.account && same(msg.author, account));
}

/** Apply an edit from `sender`. Returns the target, or null when ignored. */
export function applyEdit(log, msgid, text, sender, { e2e = undefined } = {}) {
  const m = log.byMsgid.get(msgid);
  if (!m || m.deleted || !isAuthor(m, sender)) return null;
  // An edit keeps the message's encryption state: an encrypted message is
  // only replaced by an encrypted edit, a plain one by a plain edit.
  if (e2e !== undefined && Boolean(e2e) !== Boolean(m.e2e)) return null;
  if (e2e === 'fail') {
    m.e2e = 'fail';
    m.e2eReason = 'damaged';
  }
  m.text = m.kind === 'action' ? lineText(text).text : String(text);
  m.edited = true;
  // The links may have changed: the sidecar fetches again and says so.
  m.previews = [];
  log.rev++;
  return m;
}

/** Apply a delete from `sender`. Returns the target, or null when ignored. */
export function applyDelete(log, msgid, sender) {
  const m = log.byMsgid.get(msgid);
  if (!m || m.deleted || !isAuthor(m, sender)) return null;
  m.deleted = true;
  m.text = '';
  m.reactions = [];
  m.file = null;
  m.pinned = false;
  m.quoteId = null;
  m.quoted = null;
  m.previews = [];
  log.rev++;
  return m;
}

/**
 * Messages for the main timeline. With threads on, replies stay in their
 * thread, except those also sent to the conversation (`broadcast`).
 */
export function timelineItems(log, { threads = true } = {}) {
  return log.items.filter((m) => !m.detached && !(threads && m.replyTo && !m.broadcast));
}

/** A thread reply that also belongs to the main timeline ("replied to a thread"). */
export function isBroadcastReply(m) {
  return Boolean(m && m.replyTo && m.broadcast);
}

/**
 * The thread composer's "also send" checkbox label for a conversation
 * ({type, name}) shown as `title`: "Also send to #general", "Also send as
 * direct message", or "Also send to the group" (a group DM).
 */
export function broadcastLabel(conv, title) {
  if (!conv) return 'Also send to the conversation';
  if (conv.type === 'dm') return 'Also send as direct message';
  if (isGroupDmName(conv.name)) return 'Also send to the group';
  return `Also send to ${title || conv.name}`;
}

/** Replies of a thread, oldest first. */
export function threadItems(log, root) {
  return log.items.filter((m) => m.replyTo === root);
}

/**
 * Where to draw "New messages": the id of the first unread message.
 * `divider` is {lastRead, count} captured when the conversation was opened.
 */
export function dividerBefore(items, divider, selfNick) {
  if (!divider || !(divider.count > 0)) return null;
  const counts = (m) => m.kind !== 'system' && !same(m.author, selfNick);
  if (divider.lastRead) {
    const at = items.findIndex((m) => m.msgid === divider.lastRead);
    if (at !== -1) {
      for (let i = at + 1; i < items.length; i++) if (counts(items[i])) return items[i].id;
      return null;
    }
  }
  let n = 0;
  let found = null;
  for (let i = items.length - 1; i >= 0 && n < divider.count; i--) {
    if (!counts(items[i])) continue;
    n++;
    found = items[i].id;
  }
  return found;
}

/** Sidecar address of a conversation: "#chan" or "@peer". */
export function convLabel(conv) {
  return conv.type === 'channel' ? casefold(conv.name) : `@${casefold(conv.name)}`;
}

/** Parse a sidecar `conv` label: {type, name, key} or null. */
export function parseConvLabel(label) {
  const s = String(label || '');
  if (s.length < 2) return null;
  if (s.startsWith('#')) return { type: 'channel', name: s, key: casefold(s) };
  if (s.startsWith('@')) return { type: 'dm', name: s.slice(1), key: casefold(s.slice(1)) };
  return null;
}

// ---------------------------------------------------------------- group DMs
// A group DM is a private (+i) channel named `#gdm-<id>` plus sidecar
// metadata (display name, intended members). The raw channel name is never
// shown: these helpers give the label to show instead.

export const GROUP_DM_PREFIX = '#gdm-';
/** Fewest and most people besides yourself in a new group DM (sidecar limits). */
export const GROUP_DM_MIN_OTHERS = 2;
export const GROUP_DM_MAX_OTHERS = 8;
/** Shown for a group DM whose metadata and members are not known yet. */
export const GROUP_DM_FALLBACK = 'Group message';

/** Whether a channel name (or `#…` conv label) is a group DM. */
export function isGroupDmName(name) {
  return casefold(String(name || '')).startsWith(GROUP_DM_PREFIX);
}

/**
 * The other people in a group DM: its intended members plus anyone joined on
 * IRC (people added later), minus yourself. Sorted case-insensitively, each
 * name once in its first spelling.
 */
export function groupDmPeople(gdm, joined = [], selfNames = []) {
  const mine = new Set(selfNames.filter(Boolean).map(casefold));
  const seen = new Map();
  for (const n of [...(gdm?.members || []), ...joined]) {
    const k = casefold(n || '');
    if (k && !mine.has(k) && !seen.has(k)) seen.set(k, String(n));
  }
  return [...seen.values()].sort((a, b) => casefold(a).localeCompare(casefold(b)));
}

/** {label, people, count, named} for a group DM. `count` includes yourself. */
export function groupDmInfo(gdm, joined = [], selfNames = []) {
  const people = groupDmPeople(gdm, joined, selfNames);
  const custom = typeof gdm?.display_name === 'string' ? gdm.display_name.trim() : '';
  const label = custom || people.join(', ') || GROUP_DM_FALLBACK;
  return { label, people, count: people.length + 1, named: Boolean(custom) };
}
