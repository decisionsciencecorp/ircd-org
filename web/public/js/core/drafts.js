// Per-conversation composer drafts, kept per account in Web Storage and
// synced to the sidecar (GET/PUT/DELETE /v1/drafts) by features.js.
//
// A draft is keyed by its conversation label (`#channel` or `@peer`, as the
// sidecar names it) and an optional thread root msgid (null: the main
// composer). Entries:
//
//   {conv, replyTo, text, ts, dirty}
//
// `dirty` means the sidecar has not stored this text yet. An empty `text`
// with `dirty` is a pending delete (a tombstone), so a draft cleared while
// the sidecar was down does not come back from the server copy later.
//
// Only draft text is stored here, never credentials. Each account has its
// own storage key, so a different account on the same browser never sees
// these drafts. No DOM.

import { casefold } from './irc.js';

/** Quiet period before a draft is sent to the sidecar. */
export const DRAFT_SYNC_MS = 800;
/** Web Storage key prefix; the casefolded account name follows. */
export const DRAFTS_KEY_PREFIX = 'ircd-chat.drafts.';
/** Sidecar limit on draft text, in UTF-8 bytes. */
export const MAX_DRAFT_BYTES = 16 * 1024;
/** Most drafts kept per account (the sidecar keeps 500). */
export const MAX_DRAFTS = 500;

const SEP = '\u001f';

/** Map key for (conv label, thread root). */
export function draftKey(conv, replyTo = null) {
  return `${casefold(String(conv || ''))}${SEP}${replyTo || ''}`;
}

export const isBlank = (text) => !String(text ?? '').trim();

/** UTF-8 length of `text`. */
export function byteLength(text) {
  let n = 0;
  for (const ch of String(text)) {
    const c = ch.codePointAt(0);
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}

export function createDraftStore({ storage = null, now = () => Date.now() } = {}) {
  let account = null;
  let map = new Map(); // key -> entry

  const storageKey = () => (account ? `${DRAFTS_KEY_PREFIX}${casefold(account)}` : null);

  function persist() {
    const k = storageKey();
    if (!storage || !k) return;
    try {
      if (map.size) storage.setItem(k, JSON.stringify([...map.values()]));
      else storage.removeItem(k);
    } catch {
      // Quota or privacy mode: the sidecar copy still syncs.
    }
  }

  function valid(e) {
    return (
      e &&
      typeof e.conv === 'string' &&
      e.conv.length >= 2 &&
      (e.replyTo === null || e.replyTo === undefined || typeof e.replyTo === 'string') &&
      typeof e.text === 'string'
    );
  }

  function norm(e) {
    return {
      conv: casefold(e.conv),
      replyTo: e.replyTo || null,
      text: e.text,
      ts: typeof e.ts === 'string' ? e.ts : new Date(now()).toISOString(),
      dirty: Boolean(e.dirty),
    };
  }

  const store = {
    get account() {
      return account;
    },

    /** Switch to `acct`'s drafts (null: none). Reads Web Storage. */
    load(acct) {
      account = acct ? String(acct) : null;
      map = new Map();
      const k = storageKey();
      if (!storage || !k) return;
      try {
        const list = JSON.parse(storage.getItem(k) || '[]');
        if (!Array.isArray(list)) return;
        for (const raw of list.slice(0, MAX_DRAFTS * 2)) {
          if (!valid(raw)) continue;
          const e = norm(raw);
          if (!e.text && !e.dirty) continue;
          map.set(draftKey(e.conv, e.replyTo), e);
        }
      } catch {
        map = new Map();
      }
    },

    /** The draft text for (conv, replyTo), or ''. */
    text(conv, replyTo = null) {
      return map.get(draftKey(conv, replyTo))?.text || '';
    },

    entry(key) {
      return map.get(key) || null;
    },

    /**
     * Record `text` for (conv, replyTo), unsynced. Blank text leaves a
     * tombstone (pending delete) if there was anything to delete.
     * Returns {key, changed, had, has}: `had`/`has` say whether a
     * non-empty draft existed before/after.
     */
    set(conv, replyTo, text) {
      const key = draftKey(conv, replyTo);
      const old = map.get(key);
      const had = Boolean(old && old.text);
      const value = isBlank(text) ? '' : String(text);
      if (old && old.text === value) return { key, changed: false, had, has: had };
      if (!value && !old) return { key, changed: false, had: false, has: false };
      map.set(key, { conv: casefold(conv), replyTo: replyTo || null, text: value, ts: new Date(now()).toISOString(), dirty: true });
      persist();
      return { key, changed: true, had, has: Boolean(value) };
    },

    /** The sidecar now holds `text` for `key`: clear dirty if nothing changed since. */
    synced(key, text) {
      const e = map.get(key);
      if (!e || e.text !== text) return;
      if (!e.text) map.delete(key);
      else e.dirty = false;
      persist();
    },

    /** Keys with changes the sidecar has not stored. */
    dirtyKeys() {
      return [...map.entries()].filter(([, e]) => e.dirty).map(([k]) => k);
    },

    /**
     * Take the sidecar's list as the truth for everything not changed
     * locally since the last sync. Returns whether anything changed.
     */
    merge(serverDrafts) {
      const next = new Map();
      for (const [k, e] of map) if (e.dirty) next.set(k, e);
      for (const d of serverDrafts || []) {
        if (!d || typeof d.conv !== 'string' || typeof d.text !== 'string' || isBlank(d.text)) continue;
        const key = draftKey(d.conv, d.reply_to);
        if (next.has(key)) continue;
        next.set(key, { conv: casefold(d.conv), replyTo: d.reply_to || null, text: d.text, ts: d.updated_at || new Date(now()).toISOString(), dirty: false });
      }
      const sig = (m) => JSON.stringify([...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
      const changed = sig(next) !== sig(map);
      map = next;
      if (changed) persist();
      return changed;
    },

    /** Non-empty drafts, most recently changed first. */
    list() {
      return [...map.values()]
        .filter((e) => e.text)
        .sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0))
        .map((e) => ({ ...e, key: draftKey(e.conv, e.replyTo) }));
    },

    /**
     * A channel was renamed: its drafts (the composer and every thread
     * reply) move from conversation label `from` to `to`, keeping their
     * sync state (the sidecar moves its copy when it ingests the rename).
     * A draft already under the new label is kept only if newer. Returns
     * [[oldKey, newKey], ...].
     */
    rename(from, to) {
      const f = casefold(String(from || ''));
      const t = casefold(String(to || ''));
      const moved = [];
      if (!f || !t || f === t) return moved;
      for (const [k, e] of [...map]) {
        if (e.conv !== f) continue;
        map.delete(k);
        const nk = draftKey(t, e.replyTo);
        const there = map.get(nk);
        if (!there || there.ts < e.ts) map.set(nk, { ...e, conv: t });
        moved.push([k, nk]);
      }
      if (moved.length) persist();
      return moved;
    },

    /** Drop everything already on the sidecar (sign-out); unsynced edits stay for next time. */
    forgetSynced() {
      for (const [k, e] of [...map]) if (!e.dirty) map.delete(k);
      persist();
      account = null;
      map = new Map();
    },
  };
  return store;
}
