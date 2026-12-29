// Scheduled send: the caller's queue of messages to post later (sidecar
// /v1/scheduled), time presets for the picker, and local-time helpers.
// No DOM; the list renders in ui/panels.js and the picker in
// ui/schedule-dialog.js. The sidecar posts due rows over IRC itself, so
// nothing here needs the IRC connection.

import { errorText } from './api.js';
import { dayKey, dayLabel, formatTime } from './format.js';

/** A new or moved message must be at least this far ahead. */
export const MIN_LEAD_MS = 60_000;
/** And at most this far (the sidecar's limit). */
export const MAX_AHEAD_MS = 366 * 24 * 3600 * 1000;
/** Most pending rows per account (the sidecar's limit). */
export const MAX_PENDING = 50;
/** Wait before listing again after a failed list. */
export const LIST_RETRY_MS = 30_000;
/** While a row is due or being sent, list again this often. */
export const FOLLOW_MS = 2_000;
/** Give up following after this many lists in a row. */
export const FOLLOW_MAX = 15;

const pad = (n) => String(n).padStart(2, '0');

/** `YYYY-MM-DDTHH:MM` in local time, for <input type="datetime-local">. */
export function toLocalInput(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Parse a datetime-local value (local time) into ms. Null for anything
 * else, including a wall time that does not exist (a DST gap).
 */
export function parseLocalInput(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(value ?? '').trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] || '0'].map(Number);
  const dt = new Date(y, mo - 1, d, h, mi, s, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d || dt.getHours() !== h || dt.getMinutes() !== mi) {
    return null;
  }
  return dt.getTime();
}

/** Readable problem with a send time, or null when it is fine. */
export function validateSendAt(ms, now) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return 'Pick a date and time.';
  if (ms < now + MIN_LEAD_MS) return 'Pick a time at least a minute from now.';
  if (ms - now > MAX_AHEAD_MS) return 'Pick a time within the next year.';
  return null;
}

/** "Today", "Tomorrow", or the day name and date. */
export function dayWord(ms, now) {
  if (dayKey(ms) === dayKey(now + 86_400_000)) return 'Tomorrow';
  return dayLabel(ms, now);
}

/** "Tomorrow at 9:00 AM"-style text for a send time. */
export function describeSendAt(ms, now) {
  return `${dayWord(ms, now)} at ${formatTime(ms)}`;
}

/** Local 9:00 on the day `days` after `now`'s day. */
function nineAm(now, days) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, 9, 0, 0, 0).getTime();
}

/**
 * Quick picks for the picker: in 1 hour, tomorrow at 9:00, next Monday at
 * 9:00 (left out when it is tomorrow). [{id, label, at}].
 */
export function schedulePresets(now) {
  const hour = Math.ceil((now + 3_600_000) / 60_000) * 60_000;
  const tomorrow = nineAm(now, 1);
  const dow = new Date(now).getDay(); // 0 = Sunday
  const toMonday = ((8 - dow) % 7) || 7;
  const monday = nineAm(now, toMonday);
  const out = [
    { id: 'hour', label: 'In 1 hour', at: hour },
    { id: 'tomorrow', label: `Tomorrow at ${formatTime(tomorrow)}`, at: tomorrow },
  ];
  if (toMonday !== 1) out.push({ id: 'monday', label: `Monday at ${formatTime(monday)}`, at: monday });
  return out;
}

/** The picker's starting value: one hour ahead, on the minute. */
export function defaultSendAt(now) {
  return Math.ceil((now + 3_600_000) / 60_000) * 60_000;
}

/** Readable text for a failed scheduled-send request. */
export function scheduleErrorText(e) {
  if (e && e.status === 404 && /not configured/.test(e.message || '')) return 'Scheduled send is not set up on this server.';
  if (e && e.status === 409 && /too many/.test(e.message || '')) {
    return `You already have ${MAX_PENDING} scheduled messages. Send or cancel one first.`;
  }
  if (e && e.status === 409 && /being sent/.test(e.message || '')) return 'That message is being sent right now.';
  if (e && e.status === 409) return 'That message was already sent or canceled.';
  if (e && e.status === 404 && /conversation|thread/.test(e.message || '')) {
    return 'You can no longer post in that conversation.';
  }
  if (e && e.status === 404) return 'That scheduled message no longer exists.';
  if (e && e.status === 413) return 'That message is too long to schedule.';
  return errorText(e);
}

function normalize(r) {
  const ms = (v) => {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  };
  return {
    id: r.id,
    conv: String(r.conv || ''),
    replyTo: r.reply_to || null,
    broadcast: Boolean(r.reply_to && r.broadcast),
    text: String(r.text ?? ''),
    sendAt: ms(r.send_at),
    status: String(r.status || 'pending'),
    error: r.error ? String(r.error) : null,
    sentAt: ms(r.sent_at),
    updatedAt: ms(r.updated_at),
    sending: Boolean(r.sending),
  };
}

function byListOrder(a, b) {
  const pa = a.status === 'pending' ? 0 : 1;
  const pb = b.status === 'pending' ? 0 : 1;
  if (pa !== pb) return pa - pb;
  if (pa === 0) return (a.sendAt ?? 0) - (b.sendAt ?? 0) || a.id - b.id;
  return (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.id - a.id;
}

/**
 * The Scheduled list. `available` is null until the first list, then
 * false when the sidecar has no scheduled send (404). Every action
 * resolves to {ok, error?, row?} and never throws.
 */
export function createScheduled({
  api,
  onChange = () => {},
  now = () => Date.now(),
  setTimeout: setT = globalThis.setTimeout?.bind(globalThis),
  clearTimeout: clearT = globalThis.clearTimeout?.bind(globalThis),
} = {}) {
  let available = api ? null : false;
  let items = [];
  let loaded = false;
  let loading = null;
  let error = null;
  let failedAt = null;
  let generation = 0;
  let rev = 0;
  let followTimer = null;
  let follows = 0;

  const changed = () => {
    rev += 1;
    onChange();
  };

  function put(row) {
    const n = normalize(row);
    const i = items.findIndex((x) => x.id === n.id);
    if (i >= 0) items[i] = n;
    else items.push(n);
    items.sort(byListOrder);
  }

  /** Something is due or on its way: list again shortly to show the outcome. */
  function needsFollow() {
    const t = now();
    return items.some((it) => it.sending || (it.status === 'pending' && it.sendAt !== null && it.sendAt <= t + FOLLOW_MS));
  }

  function follow({ restart = false } = {}) {
    if (restart) follows = 0;
    if (followTimer !== null || !setT || !needsFollow() || follows >= FOLLOW_MAX) return;
    const gen = generation;
    followTimer = setT(() => {
      followTimer = null;
      if (gen !== generation) return;
      follows += 1;
      refresh().catch(() => {});
    }, FOLLOW_MS);
  }

  async function refresh() {
    if (!api) return;
    if (loading) return loading;
    const gen = generation;
    loading = (async () => {
      try {
        const data = await api.scheduled();
        if (gen !== generation) return;
        items = (data?.scheduled || []).map(normalize).sort(byListOrder);
        available = true;
        loaded = true;
        error = null;
        failedAt = null;
      } catch (e) {
        if (gen !== generation) return;
        if (e && e.status === 404) {
          available = false;
          loaded = true;
          items = [];
          error = null;
        } else {
          error = scheduleErrorText(e);
          failedAt = now();
        }
      } finally {
        if (gen === generation) {
          loading = null;
          changed();
          follow();
        }
      }
    })();
    return loading;
  }

  async function act(fn, { removeId = null } = {}) {
    const gen = generation;
    try {
      const row = await fn();
      if (gen !== generation) return { ok: false, error: 'Signed out.' };
      if (row && typeof row === 'object' && 'id' in row) put(row);
      else if (removeId !== null) items = items.filter((x) => x.id !== removeId);
      changed();
      follow({ restart: true });
      return { ok: true, row: row || null };
    } catch (e) {
      // The list may be stale (sent meanwhile, canceled elsewhere).
      if (e && (e.status === 404 || e.status === 409)) refresh().catch(() => {});
      return { ok: false, error: scheduleErrorText(e) };
    }
  }

  return {
    get rev() {
      return rev;
    },
    /** null (not known yet), true, or false (the sidecar has no scheduled send). */
    get available() {
      return available;
    },
    get loaded() {
      return loaded;
    },
    get loading() {
      return loading !== null;
    },
    get error() {
      return error;
    },
    /** Rows: pending first (soonest first), then the rest (newest first). */
    get items() {
      return items;
    },
    get pendingCount() {
      return items.filter((it) => it.status === 'pending').length;
    },
    /** List once (and again after a failure, at most every LIST_RETRY_MS). */
    ensureLoaded() {
      if (!api || loaded || loading) return;
      if (failedAt !== null && now() - failedAt < LIST_RETRY_MS) return;
      refresh().catch(() => {});
    },
    refresh,

    /**
     * Queue `text` for `conv` ('#chan' or '@peer') at `sendAt` (ms).
     * `broadcast`: a thread reply that also goes to the conversation.
     */
    schedule({ conv, text, sendAt, replyTo = null, broadcast = false } = {}) {
      if (!api) return Promise.resolve({ ok: false, error: 'Scheduled send needs the history service.' });
      const bad = validateSendAt(sendAt, now());
      if (bad) return Promise.resolve({ ok: false, error: bad });
      if (!String(text ?? '').trim()) return Promise.resolve({ ok: false, error: 'Write a message to schedule.' });
      return act(() => api.schedule({ conv, text: String(text), sendAt: new Date(sendAt).toISOString(), replyTo, broadcast: Boolean(replyTo && broadcast) }));
    },

    /** Change the text and/or time of a pending (or failed) row. */
    edit(id, { text, sendAt } = {}) {
      const patch = {};
      if (text !== undefined) {
        if (!String(text).trim()) return Promise.resolve({ ok: false, error: 'Write a message to schedule.' });
        patch.text = String(text);
      }
      if (sendAt !== undefined) {
        const bad = validateSendAt(sendAt, now());
        if (bad) return Promise.resolve({ ok: false, error: bad });
        patch.sendAt = new Date(sendAt).toISOString();
      }
      return act(() => api.updateScheduled(id, patch));
    },

    /** Send a pending (or failed) row as soon as the sidecar can. */
    sendNow: (id) => act(() => api.updateScheduled(id, { sendNow: true })),

    /** Cancel a pending row: it is kept as `canceled` and never sent. */
    cancel: (id) => act(() => api.cancelScheduled(id), { removeId: id }),

    /** Remove a sent, failed, or canceled row from the list. */
    remove: (id) => act(() => api.cancelScheduled(id), { removeId: id }),

    /** Forget everything (sign-out). */
    reset() {
      generation += 1;
      if (followTimer !== null && clearT) clearT(followTimer);
      followTimer = null;
      follows = 0;
      items = [];
      loaded = false;
      loading = null;
      error = null;
      failedAt = null;
      available = api ? null : false;
    },
  };
}
