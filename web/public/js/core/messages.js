// Per-conversation message log.
//
// Messages are plain objects:
//   {id, msgid, author, account, text, time, tags, pending, failed, kind,
//    replyTo, broadcast, replyCount, reactions, edited, deleted, pinned, file,
//    fileId, quoteId, quoted, detached}
// kind: 'privmsg' | 'action' | 'notice' | 'system'
//
// Thread replies live in the same log as everything else (replyTo set) so
// echo reconciliation, edits, deletes, and reactions find them by msgid. The
// main timeline leaves them out (see meta.js timelineItems), except a reply
// also sent to the conversation (`broadcast`, client tag `+dsc/broadcast`).
//
// `detached` marks a message loaded out of band (a thread, a search context)
// that is not part of the contiguous history: it is not shown in the
// timeline and never used as a paging cursor until history reaches it.

let seq = 0;

/** Client tag of a forward: the quoted (source) msgid, never its content. */
export const QUOTE_TAG = '+dsc/quote';
const QUOTE_ID = /^[A-Za-z0-9._~:+/=-]{1,128}$/;

/** A well-formed source msgid (the sidecar's rule), else false. */
export function isQuoteId(id) {
  return typeof id === 'string' && QUOTE_ID.test(id);
}

/** The source msgid a message's tags forward, or null. */
export function quoteIdOf(tags) {
  const v = tags ? tags[QUOTE_TAG] : null;
  return isQuoteId(v) ? v : null;
}

/** Client tag of a thread reply also sent to the conversation ("Also send to #channel"). */
export const BROADCAST_TAG = '+dsc/broadcast';

/** Whether `tags` mark a reply as also sent to the conversation (the key alone counts). */
export function hasBroadcastTag(tags) {
  return Boolean(tags) && typeof tags === 'object' && Object.prototype.hasOwnProperty.call(tags, BROADCAST_TAG);
}

/** Make a message object with defaults. */
export function makeMessage(fields) {
  seq += 1;
  const kind = fields.kind || 'privmsg';
  const quotes = !fields.deleted && (kind === 'privmsg' || kind === 'action');
  return {
    id: fields.id || `m${seq}`,
    msgid: fields.msgid || null,
    author: fields.author || null,
    account: fields.account || null,
    text: fields.text == null ? '' : String(fields.text),
    time: Number.isFinite(fields.time) ? fields.time : 0,
    tags: fields.tags || {},
    pending: Boolean(fields.pending),
    failed: Boolean(fields.failed),
    kind,
    replyTo: fields.replyTo || null,
    // Only a thread reply can also be in the main timeline.
    broadcast: Boolean(fields.replyTo) && (Boolean(fields.broadcast) || hasBroadcastTag(fields.tags)),
    replyCount: Number(fields.replyCount) > 0 ? Number(fields.replyCount) : 0,
    reactions: Array.isArray(fields.reactions)
      ? fields.reactions.map((r) => ({ reaction: r.reaction, count: r.count, accounts: [...(r.accounts || [])] }))
      : [],
    edited: Boolean(fields.edited),
    deleted: Boolean(fields.deleted),
    pinned: Boolean(fields.pinned),
    file: fields.file || null,
    fileId: fields.fileId || null,
    // Forward: the source msgid, and the sidecar's view of it for this
    // account ({msgid, unavailable} or {msgid, conv, account, ...}).
    quoteId: quotes ? (isQuoteId(fields.quoteId) ? fields.quoteId : quoteIdOf(fields.tags)) : null,
    quoted: quotes && fields.quoted ? fields.quoted : null,
    // Link previews (core/previews.js view entries); the sidecar adds them later.
    previews: quotes && Array.isArray(fields.previews) ? fields.previews : [],
    detached: Boolean(fields.detached),
    // End-to-end encryption: 'ok' (decrypted here), 'fail' (cannot be read
    // here, `e2eReason` says why), or null (a plain message).
    e2e: e2eOf(fields.e2e),
    e2eReason: e2eOf(fields.e2e) === 'fail' ? String(fields.e2eReason || 'damaged') : null,
  };
}

/** A message's encryption state: 'ok', 'fail', or null. */
export function e2eOf(v) {
  return v === 'ok' || v === 'fail' ? v : null;
}

export function createLog() {
  return { items: [], byMsgid: new Map(), rev: 0, reachedStart: false, loadingOlder: false, apiLoaded: false };
}

/** Window for matching a msgid-less local message to its history copy. */
export const MERGE_WINDOW_MS = 2 * 60 * 1000;

/** Numeric part of an ircd history msgid ("dsc123" -> 123), else null. */
export function historySeq(msgid) {
  const m = /^dsc(\d+)$/.exec(msgid || '');
  return m ? Number(m[1]) : null;
}

/** True when `a` sorts after `b`: by time, then by history sequence for equal times. */
function sortsAfter(a, b) {
  if (a.time !== b.time) return a.time > b.time;
  const sa = historySeq(a.msgid);
  const sb = historySeq(b.msgid);
  return sa !== null && sb !== null && sa > sb;
}

function insertSorted(items, msg) {
  let i = items.length;
  while (i > 0 && sortsAfter(items[i - 1], msg)) i--;
  items.splice(i, 0, msg);
}

function resort(log, msg) {
  const idx = log.items.indexOf(msg);
  if (idx !== -1) log.items.splice(idx, 1);
  insertSorted(log.items, msg);
}

function attach(log, target, incoming) {
  if (incoming.msgid) {
    target.msgid = incoming.msgid;
    log.byMsgid.set(incoming.msgid, target);
  }
  if (incoming.time && incoming.time !== target.time) {
    target.time = incoming.time;
    resort(log, target);
  }
  if (incoming.account) target.account = incoming.account;
  target.tags = { ...target.tags, ...incoming.tags };
  if (incoming.fileId && !target.fileId) target.fileId = incoming.fileId;
  const quoteId = quoteIdOf(incoming.tags);
  if (quoteId && !target.quoteId && !target.deleted) target.quoteId = quoteId;
  target.pending = false;
  target.failed = false;
}

/**
 * Add a message. Dedupes by msgid. A msgid-carrying copy of a msgid-less local
 * message (same author and text, within MERGE_WINDOW_MS) is merged into it.
 * Returns {msg, added} where added is false when merged/deduped.
 */
export function addMessage(log, fields) {
  const msg = makeMessage(fields);
  if (msg.msgid && log.byMsgid.has(msg.msgid)) {
    const existing = log.byMsgid.get(msg.msgid);
    let changed = false;
    if (existing.detached && !msg.detached) {
      existing.detached = false; // history caught up with it
      changed = true;
    }
    if (msg.replyTo && !existing.replyTo) {
      existing.replyTo = msg.replyTo;
      changed = true;
    }
    if (msg.broadcast && !existing.broadcast && existing.replyTo) {
      existing.broadcast = true;
      changed = true;
    }
    if (changed) log.rev++;
    return { msg: existing, added: false };
  }
  if (msg.msgid && msg.kind === 'privmsg') {
    const twin = log.items.find(
      (m) =>
        !m.msgid &&
        !m.pending &&
        m.kind === 'privmsg' &&
        m.author === msg.author &&
        m.text === msg.text &&
        Math.abs(m.time - msg.time) <= MERGE_WINDOW_MS,
    );
    if (twin) {
      attach(log, twin, msg);
      log.rev++;
      return { msg: twin, added: false };
    }
  }
  insertSorted(log.items, msg);
  if (msg.msgid) log.byMsgid.set(msg.msgid, msg);
  log.rev++;
  return { msg, added: true };
}

/** Add a batch of history messages. Returns the number actually added. */
export function addHistory(log, list) {
  let added = 0;
  for (const m of list) if (addMessage(log, m).added) added++;
  return added;
}

/** Local echo: add our own message as pending. */
export function addPending(log, { author, account = null, text, time }) {
  return addMessage(log, { author, account, text, time, pending: true }).msg;
}

/**
 * Reconcile an echo-message copy of our own line with the oldest pending
 * message with the same text (FIFO). Returns the reconciled message or null.
 */
export function reconcileEcho(log, { text, msgid = null, time = null, tags = {}, account = null, fileId = null, e2e = undefined }) {
  // An encrypted echo only settles an encrypted local copy (and plain, plain).
  const target = log.items.find((m) => m.pending && m.text === text && (e2e === undefined || Boolean(m.e2e) === Boolean(e2eOf(e2e))));
  if (!target) return null;
  if (msgid && log.byMsgid.has(msgid)) {
    // A copy already arrived (e.g. via history); drop the pending duplicate.
    log.items.splice(log.items.indexOf(target), 1);
    log.rev++;
    return log.byMsgid.get(msgid);
  }
  attach(log, target, { msgid, time, tags, account, fileId });
  log.rev++;
  return target;
}

/** Mark a pending message as sent without server confirmation. */
export function markSent(log, msg) {
  if (!msg.pending) return;
  msg.pending = false;
  log.rev++;
}

/** Mark pending messages failed (all, or the oldest one when `oldestOnly`). */
export function failPending(log, { oldestOnly = false } = {}) {
  let n = 0;
  for (const m of log.items) {
    if (!m.pending) continue;
    m.pending = false;
    m.failed = true;
    n++;
    if (oldestOnly) break;
  }
  if (n) log.rev++;
  return n;
}

/** Mark the newest non-failed message authored by `author` as failed (no echo-message). */
export function failLatestOwn(log, author, since) {
  for (let i = log.items.length - 1; i >= 0; i--) {
    const m = log.items[i];
    if (m.author === author && m.kind === 'privmsg' && !m.failed && !m.msgid && m.time >= since) {
      m.pending = false;
      m.failed = true;
      log.rev++;
      return m;
    }
  }
  return null;
}

/**
 * CHATHISTORY selector for the oldest known message: a history msgid
 * (dsc…; dse-… event-log ids are not valid selectors), else a timestamp.
 */
export function oldestSelector(log) {
  for (const m of log.items) {
    if (m.detached) continue;
    if (m.msgid && m.msgid.startsWith('dsc')) return `msgid=${m.msgid}`;
    if (m.kind === 'privmsg' && !m.pending && m.time) return `timestamp=${new Date(m.time).toISOString()}`;
  }
  return null;
}

/** Oldest msgid that belongs to the contiguous history (sidecar paging cursor). */
export function oldestMsgid(log) {
  for (const m of log.items) {
    if (!m.detached && m.msgid && m.kind !== 'system') return m.msgid;
  }
  return null;
}

/** Add a client-side system line (kick, topic change, errors). */
export function addSystem(log, text, time) {
  return addMessage(log, { kind: 'system', text, time }).msg;
}
