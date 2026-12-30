// Forwarding a message to another conversation, and the quote card a
// forward shows. No DOM.
//
// Wire: a forward is an ordinary PRIVMSG to the target carrying the client
// tag `+dsc/quote=<source msgid>` and the sender's note as its text. IRC
// refuses an empty PRIVMSG, so with no note the text is FORWARD_PLACEHOLDER,
// which the timeline hides while the quote card is shown. The quoted text,
// author, and source conversation never go on the wire: only the msgid.
//
// The card's content comes only from the sidecar, resolved for the signed-in
// account (sidecar docs/API.md, "Forwarded messages"): message objects carry
// `quoted`, and live lines (our own echo, incoming forwards) ask
// GET /v1/quotes through createQuoteResolver(). Until then the card is a
// neutral loading state; nothing is ever guessed from local data.

import { casefold } from './irc.js';
import { isQuoteId, QUOTE_TAG, quoteIdOf } from './messages.js';
import { convLabel, isGroupDmName, lineText, normalizeQuoted } from './meta.js';

export { isQuoteId, QUOTE_TAG, quoteIdOf };

/** Text of a forward sent without a note. Hidden under the quote card. */
export const FORWARD_PLACEHOLDER = 'Forwarded a message';
export const UNAVAILABLE_TEXT = 'Private message unavailable';
export const LOADING_TEXT = 'Loading forwarded message…';
export const DELETED_TEXT = 'This message was deleted.';
/** Waits before each GET /v1/quotes attempt for a live forward (ingest lag). */
export const QUOTE_RETRY_MS = Object.freeze([400, 1200, 3000, 6000]);

/** The PRIVMSG text for a forward: the note on one line, or the placeholder. */
export function forwardBody(note) {
  const text = String(note ?? '')
    .replace(/[\r\n\0]+/g, ' ')
    .trim();
  return text || FORWARD_PLACEHOLDER;
}

/** Whether a message can be forwarded: a sent, not deleted chat line. */
export function canForwardMessage(msg) {
  return Boolean(
    msg &&
      isQuoteId(msg.msgid) &&
      !msg.deleted &&
      !msg.pending &&
      !msg.failed &&
      // Encrypted messages are never forwarded: the copy would be readable
      // by the server (and the source is unavailable as a quote anyway).
      !msg.e2e &&
      (msg.kind === 'privmsg' || msg.kind === 'action' || msg.kind === 'notice'),
  );
}

/** Whether the timeline shows the message's own text (not for a bare forward). */
export function showsBody(msg) {
  return !(msg && msg.quoteId && !msg.deleted && msg.text === FORWARD_PLACEHOLDER);
}

/**
 * What the quote card shows for `msg`, or null for an ordinary message.
 * `live`: the sidecar is up (else an unresolved quote reads as unavailable).
 * `title(label)`: display name of a conversation label (features.title).
 *
 * {state: 'loading' | 'unavailable' | 'ok' | 'deleted', msgid, text,
 *  conv, convTitle, author, time, action}
 */
export function quoteView(msg, { live = true, title = (label) => label } = {}) {
  if (!msg || !msg.quoteId || msg.deleted) return null;
  const q = msg.quoted;
  const msgid = msg.quoteId;
  if (!q) {
    return live
      ? { state: 'loading', msgid, text: LOADING_TEXT }
      : { state: 'unavailable', msgid, text: UNAVAILABLE_TEXT };
  }
  if (q.unavailable) return { state: 'unavailable', msgid, text: UNAVAILABLE_TEXT };
  const line = lineText(q.text);
  return {
    state: q.deleted ? 'deleted' : 'ok',
    msgid: q.msgid,
    conv: q.conv,
    convTitle: title(q.conv) || q.conv,
    author: q.account || 'Someone',
    time: q.time,
    // Old block messages encoded line breaks as U+2028.
    text: q.deleted ? DELETED_TEXT : line.text.replace(/\u2028/g, '\n'),
    action: !q.deleted && line.kind === 'action',
  };
}

const KIND_ORDER = { channel: 0, group: 1, dm: 2 };

/**
 * Conversations a message can be forwarded to: joined channels, group DMs,
 * and DMs, filtered by `query` (case-insensitive, on the shown title or the
 * name). Each: {conv (sidecar label), name, title, kind}.
 */
export function forwardTargets(conversations, { query = '', title = (c) => c.name } = {}) {
  const q = casefold(String(query || '').trim());
  const out = [];
  for (const c of conversations || []) {
    if (!c || !c.name) continue;
    let kind;
    if (c.type === 'channel') {
      if (!c.joined) continue;
      kind = isGroupDmName(c.name) ? 'group' : 'channel';
    } else if (c.type === 'dm') {
      kind = 'dm';
    } else {
      continue;
    }
    const shown = String(title(c) || c.name);
    if (q && !casefold(shown).includes(q) && !casefold(c.name).includes(q)) continue;
    out.push({ conv: convLabel(c), name: c.name, title: shown, kind });
  }
  out.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || casefold(a.title).localeCompare(casefold(b.title)));
  return out;
}

/**
 * The conversation the dialog sends to: the picked one while it is still in
 * `list`, else the only match left by the filter, else null.
 */
export function chosenTarget(list, picked) {
  if (picked && (list || []).some((t) => t.conv === picked)) return picked;
  return list && list.length === 1 ? list[0].conv : null;
}

/**
 * Resolves the quotes of live forwards with GET /v1/quotes, batched, and
 * retried while ingest catches up.
 *
 * - `fetch(msgids)` -> [{msgid, quoted}] (api.quotes).
 * - `onResult([{key, item}])`: sidecar answers, item as from the route.
 * - `onGiveUp([{key, msgid}])`: still unknown after every retry, or an older
 *   sidecar without the route (404): show the quote as unavailable.
 * - `onError(e)`: any other failure (also retried).
 * - `isOk()`: the sidecar session is up; otherwise a flush gives up quietly
 *   and reconcile fills the quotes in later.
 */
export function createQuoteResolver({
  fetch,
  timers,
  delays = QUOTE_RETRY_MS,
  isOk = () => true,
  onResult = () => {},
  onGiveUp = () => {},
  onError = () => {},
}) {
  const pending = new Map(); // msgid -> {key, tries}
  let timer = null;
  let gen = 0;
  let unsupported = false;

  function schedule(delay) {
    if (timer !== null) return;
    timer = timers.setTimeout(() => {
      timer = null;
      flush();
    }, delay);
  }

  function giveUp(entries) {
    if (entries.length) onGiveUp(entries.map(([msgid, p]) => ({ key: p.key, msgid })));
  }

  async function flush() {
    const batch = [...pending.entries()];
    if (!batch.length) return;
    for (const [id] of batch) pending.delete(id);
    if (!isOk()) return;
    const mine = gen;
    let items;
    try {
      items = await fetch(batch.map(([id]) => id));
    } catch (e) {
      if (mine !== gen) return;
      if (e && e.status === 404) {
        unsupported = true;
        giveUp(batch);
        return;
      }
      onError(e);
      retry(batch);
      return;
    }
    if (mine !== gen) return;
    const found = new Map((items || []).filter((x) => x && x.msgid).map((x) => [x.msgid, x]));
    const hits = [];
    const missing = [];
    for (const entry of batch) {
      const item = found.get(entry[0]);
      if (item) hits.push({ key: entry[1].key, item });
      else missing.push(entry);
    }
    if (hits.length) onResult(hits);
    retry(missing);
  }

  function retry(entries) {
    const later = [];
    for (const [msgid, p] of entries) {
      const tries = p.tries + 1;
      if (tries >= delays.length) later.push([msgid, p]);
      else if (!pending.has(msgid)) pending.set(msgid, { key: p.key, tries });
    }
    giveUp(later);
    if (pending.size) {
      const next = Math.min(...[...pending.values()].map((p) => p.tries));
      schedule(delays[next]);
    }
  }

  return {
    /** Ask for the quote of message `msgid` in conversation `key`. */
    request(key, msgid) {
      if (!key || !msgid || pending.has(msgid)) return false;
      if (unsupported) {
        onGiveUp([{ key, msgid }]);
        return false;
      }
      pending.set(msgid, { key, tries: 0 });
      schedule(delays[0]);
      return true;
    },
    /** Drop everything (sidecar session ended). */
    reset() {
      gen += 1;
      pending.clear();
      unsupported = false;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    },
    get size() {
      return pending.size;
    },
    flush,
  };
}

export { normalizeQuoted };
