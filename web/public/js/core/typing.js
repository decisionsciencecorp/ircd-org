// Live typing indicators (IRCv3 `+typing` client tag on TAGMSG).
//
// Outbound: createTypingNotifier() turns composer input into
// `+typing=active|paused|done` sends: `active` at most once per
// TYPING_THROTTLE_MS while typing, `paused` after TYPING_PAUSE_MS without
// input, `done` when the text is sent or cleared.
//
// Inbound: the pure helpers below keep, per conversation and per thread root,
// who is typing and until when. Nothing here is persisted.

import { casefold } from './irc.js';

export const TYPING_TAG = '+typing';
export const TYPING_THROTTLE_MS = 3_000;
export const TYPING_PAUSE_MS = 3_000;
export const TYPING_EXPIRY_MS = 7_000;
export const TYPING_STATUSES = Object.freeze(['active', 'paused', 'done']);

/** The `+typing` status on a tag map, or null when absent or unknown. */
export function typingTag(tags) {
  const v = tags ? tags[TYPING_TAG] : undefined;
  return TYPING_STATUSES.includes(v) ? v : null;
}

/** Map key for a conversation (and thread root, if any). */
export function typingKey(convKey, root = null) {
  return root ? `${convKey}\u0000${root}` : convKey;
}

export function createTypers() {
  return new Map(); // typingKey -> Map(nickKey -> {nick, since, until})
}

/**
 * Apply one typing notification. Returns true when anything changed.
 * `active` (re)starts the expiry window; `paused` and `done` drop the typer.
 */
export function applyTyping(typers, { convKey, root = null, nick, status, now }) {
  if (!convKey || !nick || !TYPING_STATUSES.includes(status)) return false;
  const key = typingKey(convKey, root);
  const nk = casefold(nick);
  let group = typers.get(key);
  if (status !== 'active') {
    if (!group || !group.delete(nk)) return false;
    if (!group.size) typers.delete(key);
    return true;
  }
  if (!group) {
    group = new Map();
    typers.set(key, group);
  }
  const prev = group.get(nk);
  group.set(nk, { nick, since: prev && prev.until > now ? prev.since : now, until: now + TYPING_EXPIRY_MS });
  return true;
}

/** Forget `nick` everywhere (it quit), or only within `convKey` (it posted there). */
export function clearTyper(typers, nick, convKey = null) {
  if (!nick) return false;
  const nk = casefold(nick);
  let changed = false;
  for (const [key, group] of typers) {
    if (convKey !== null && key !== convKey && !key.startsWith(`${convKey}\u0000`)) continue;
    if (group.delete(nk)) changed = true;
    if (!group.size) typers.delete(key);
  }
  return changed;
}

/** Drop typers whose window has passed. Returns true when anything was dropped. */
export function pruneTypers(typers, now) {
  let changed = false;
  for (const [key, group] of typers) {
    for (const [nk, t] of group) {
      if (t.until <= now) {
        group.delete(nk);
        changed = true;
      }
    }
    if (!group.size) typers.delete(key);
  }
  return changed;
}

/** Earliest expiry time across all typers, or null when nobody is typing. */
export function nextTypingExpiry(typers) {
  let next = null;
  for (const group of typers.values()) {
    for (const t of group.values()) if (next === null || t.until < next) next = t.until;
  }
  return next;
}

/** Nicks typing in a conversation (root null) or thread, oldest first, still live at `now`. */
export function typersFor(typers, convKey, root = null, now = -Infinity) {
  const group = convKey ? typers.get(typingKey(convKey, root)) : null;
  if (!group) return [];
  return [...group.values()]
    .filter((t) => t.until > now)
    .sort((a, b) => a.since - b.since || a.nick.localeCompare(b.nick))
    .map((t) => t.nick);
}

/** Status line text for the given typers ('' when nobody). */
export function typingText(nicks) {
  if (!nicks || !nicks.length) return '';
  if (nicks.length === 1) return `${nicks[0]} is typing...`;
  if (nicks.length === 2) return `${nicks[0]} and ${nicks[1]} are typing...`;
  return 'Several people are typing...';
}

/**
 * Composer-side state machine.
 *   send(target, status, {replyTo}) performs the TAGMSG.
 *   timers: {setTimeout, clearTimeout}; now(): ms clock.
 * update(target, root, text) on every input; stop() when the composer
 * changes conversation/thread or goes away.
 */
export function createTypingNotifier({ send, timers, now }) {
  let cur = null; // {target, root}
  let status = 'idle'; // idle | active | paused
  let lastActive = -Infinity;
  let pauseTimer = null;

  function clearPause() {
    if (pauseTimer !== null) timers.clearTimeout(pauseTimer);
    pauseTimer = null;
  }

  function emit(s) {
    send(cur.target, s, { replyTo: cur.root });
  }

  function stop() {
    clearPause();
    if (cur && status !== 'idle') emit('done');
    status = 'idle';
    lastActive = -Infinity;
    cur = null;
  }

  return {
    update(target, root, text) {
      const r = root || null;
      if (cur && (!target || casefold(cur.target) !== casefold(target) || cur.root !== r)) stop();
      if (!target) return;
      if (!String(text ?? '').trim()) {
        stop();
        return;
      }
      if (!cur) cur = { target, root: r };
      const t = now();
      if (status !== 'active' || t - lastActive >= TYPING_THROTTLE_MS) {
        emit('active');
        status = 'active';
        lastActive = t;
      }
      clearPause();
      pauseTimer = timers.setTimeout(() => {
        pauseTimer = null;
        emit('paused');
        status = 'paused';
      }, TYPING_PAUSE_MS);
    },
    stop,
    get status() {
      return status;
    },
  };
}
