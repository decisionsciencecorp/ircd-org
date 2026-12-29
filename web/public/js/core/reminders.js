// Reminders: the caller's own "remind me about this" items (sidecar
// /v1/reminders), time presets for the message menu and the picker, the
// `/remind me <what> in 20 minutes` parser, and the store the Later view
// renders. No DOM.
//
// The sidecar fires a reminder once when it is due (after do-not-disturb
// and quiet hours), publishes a `reminders` change, and (with Web Push)
// queues a `reminder` push. This store lists again on that change, and on
// its own shortly after the soonest pending due time (so it also works
// without the change feed); a reminder that became `due` since the last
// list is handed to onDue() once (the in-app notice and, with push off, a
// desktop notification). An older sidecar answers 404: `available` is
// false and the UI hides reminders.

import { errorText } from './api.js';
import { formatTime } from './format.js';
import { describeSendAt } from './scheduled.js';

/** Most open (pending or due) reminders per account (the sidecar's limit). */
export const MAX_OPEN = 200;
/** Longest reminder text, in characters (the sidecar's limit). */
export const MAX_TEXT = 1000;
/** Furthest ahead (the sidecar's limit). */
export const MAX_AHEAD_MS = 366 * 24 * 3600 * 1000;
/** A custom time picked in the dialog must be at least this far ahead. */
export const MIN_CUSTOM_LEAD_MS = 60_000;
/** Wait before listing again after a failed list. */
export const LIST_RETRY_MS = 30_000;
/** List again this long after the soonest pending due time. */
export const WAKE_SLACK_MS = 1_500;
/** While anything is pending, list again at least this often (held reminders). */
export const MAX_WAKE_MS = 15 * 60_000;

/** Usage line for `/remind`. */
export const REMIND_USAGE = 'Usage: /remind me <what> in 20 minutes | at 15:00 | tomorrow';

const MINUTE = 60_000;

/** Local 9:00 on the day `days` after `now`'s day. */
function nineAm(now, days) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, 9, 0, 0, 0).getTime();
}

/** Days from `now`'s day to the next Monday (1..7; a Monday gives 7). */
function daysToMonday(now) {
  const dow = new Date(now).getDay(); // 0 = Sunday
  return ((8 - dow) % 7) || 7;
}

/** `ms` rounded up to the whole second. */
const toSecond = (ms) => Math.ceil(ms / 1000) * 1000;

/**
 * Quick picks for "Remind me about this": in 20 minutes, 1 hour, 3 hours,
 * tomorrow at 9:00, next Monday at 9:00. [{id, label, at}].
 */
export function remindPresets(now) {
  const tomorrow = nineAm(now, 1);
  const monday = nineAm(now, daysToMonday(now));
  return [
    { id: '20m', label: 'In 20 minutes', at: toSecond(now + 20 * MINUTE) },
    { id: '1h', label: 'In 1 hour', at: toSecond(now + 60 * MINUTE) },
    { id: '3h', label: 'In 3 hours', at: toSecond(now + 180 * MINUTE) },
    { id: 'tomorrow', label: `Tomorrow at ${formatTime(tomorrow)}`, at: tomorrow },
    { id: 'monday', label: `Next Monday at ${formatTime(monday)}`, at: monday },
  ];
}

/** Readable problem with a reminder time, or null. `minLead`: how far ahead it must be. */
export function validateDueAt(ms, now, { minLead = 0 } = {}) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return 'Pick a date and time.';
  if (ms <= now + minLead) return minLead > 0 ? 'Pick a time at least a minute from now.' : 'Pick a time in the future.';
  if (ms - now > MAX_AHEAD_MS) return 'Pick a time within the next year.';
  return null;
}

const UNITS = [
  [/^(s|secs?|seconds?)$/i, 1000],
  [/^(m|mins?|minutes?)$/i, MINUTE],
  [/^(h|hrs?|hours?)$/i, 60 * MINUTE],
  [/^(d|days?)$/i, 24 * 60 * MINUTE],
  [/^(w|wks?|weeks?)$/i, 7 * 24 * 60 * MINUTE],
];

/** Local time `h:mi` on the day `days` after `now`'s day. */
function localAt(now, days, h, mi) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, h, mi, 0, 0).getTime();
}

/**
 * Parse `/remind` arguments: `me <what> in <n> <unit>`, `me <what> at
 * 15:00` (today, or tomorrow once that time has passed; `3pm`, `3:30 pm`
 * too), `me <what> tomorrow [at 15:00]`, `me <what> today at 15:00`.
 * A leading "to" is dropped from <what>. -> {ok: true, text, at} | {ok: false, error}.
 */
export function parseRemind(args, now) {
  const usage = { ok: false, error: REMIND_USAGE };
  const m0 = /^me(?:\s+|$)/i.exec(String(args ?? '').trim());
  if (!m0) return usage;
  const s = String(args).trim().slice(m0[0].length).trim();
  let at = null;
  let m = /(?:^|\s)in\s+(\d{1,4})\s*([a-z]+)$/i.exec(s);
  if (m) {
    const unit = UNITS.find(([re]) => re.test(m[2]));
    if (!unit) return usage;
    at = now + Number(m[1]) * unit[1];
  } else if ((m = /(?:^|\s)(?:(today|tomorrow)\s+)?at\s+(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/i.exec(s))) {
    let h = Number(m[2]);
    const mi = m[3] === undefined ? 0 : Number(m[3]);
    const half = m[4] ? m[4].toLowerCase() : null;
    if (half ? h < 1 || h > 12 : h > 23) return usage;
    if (mi > 59) return usage;
    if (half === 'pm' && h < 12) h += 12;
    if (half === 'am' && h === 12) h = 0;
    const day = (m[1] || '').toLowerCase();
    at = localAt(now, day === 'tomorrow' ? 1 : 0, h, mi);
    if (!day && at <= now) at = localAt(now, 1, h, mi);
  } else if ((m = /(?:^|\s)tomorrow$/i.exec(s))) {
    at = nineAm(now, 1);
  } else {
    return usage;
  }
  const text = s.slice(0, m.index).trim().replace(/^to(?:\s+|$)/i, '').trim();
  if (!text) return { ok: false, error: 'Say what to remind you about. ' + REMIND_USAGE };
  if ([...text].length > MAX_TEXT) return { ok: false, error: `A reminder can be at most ${MAX_TEXT} characters.` };
  const bad = validateDueAt(at, now);
  if (bad) return { ok: false, error: bad };
  return { ok: true, text, at };
}

/** Readable text for a failed reminder request. */
export function reminderErrorText(e) {
  const msg = (e && e.message) || '';
  if (e && e.status === 404 && /message/.test(msg)) return 'That message is no longer available.';
  if (e && e.status === 404) return 'That reminder no longer exists.';
  if (e && e.status === 409) return `You already have ${MAX_OPEN} open reminders. Complete or delete one first.`;
  if (e && e.status === 400 && /due_at/.test(msg)) return 'Pick a time in the future, within the next year.';
  return errorText(e);
}

function ms(v) {
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** A sidecar reminder object -> the store's item. */
export function normalizeReminder(r) {
  const m = r && r.message && typeof r.message === 'object' ? r.message : null;
  return {
    id: r.id,
    text: String(r.text ?? ''),
    dueAt: ms(r.due_at),
    state: r.state === 'due' || r.state === 'done' ? r.state : 'pending',
    msgid: m && typeof r.msgid === 'string' ? r.msgid : null,
    conv: m && typeof r.conv === 'string' ? r.conv : null,
    message: m
      ? {
          from: String(m.from ?? ''),
          text: String(m.text ?? ''),
          time: ms(m.ts),
          replyTo: typeof m.reply_to === 'string' && m.reply_to ? m.reply_to : null,
        }
      : null,
    gone: Boolean(r.message_gone),
    held: Boolean(r.held),
    firedAt: ms(r.fired_at),
    completedAt: ms(r.completed_at),
  };
}

/** One line: no line breaks or control characters, at most `max` characters. */
function oneLine(text, max = 140) {
  // eslint-disable-next-line no-control-regex
  const t = String(text ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = [...t];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : t;
}

/** What a reminder is about, as one line. */
export function reminderLabel(it) {
  if (it.text) return oneLine(it.text);
  if (it.message) return oneLine(it.message.from ? `${it.message.from}: ${it.message.text}` : it.message.text) || 'A message';
  return it.gone ? 'A message that is no longer available' : 'Reminder';
}

/** When it is (or was) due, for the list. */
export function reminderWhen(it, now) {
  if (it.state === 'done') return 'Done';
  if (it.state === 'due') return 'Due now';
  if (it.held) return 'Due; waiting until notifications resume';
  return it.dueAt !== null ? `Due ${describeSendAt(it.dueAt, now)}` : 'Pending';
}

/** In-app notice text for a reminder that came due. */
export function noticeText(it) {
  return `Reminder: ${reminderLabel(it)}`;
}

/**
 * A desktop notification for a due reminder (shown when Web Push is off):
 * {title, body, tag, target} where target opens the linked message, or is
 * null (open the Later view).
 */
export function reminderNotification(it) {
  const target = it.conv && it.msgid ? { conv: it.conv, msgid: it.msgid, root: it.message?.replyTo || null } : null;
  return { title: 'Reminder', body: reminderLabel(it), tag: `reminder:${it.id}`, target };
}

const ORDER = { due: 0, pending: 1, done: 2 };

function byListOrder(a, b) {
  const d = ORDER[a.state] - ORDER[b.state];
  if (d) return d;
  if (a.state === 'pending') return (a.dueAt ?? 0) - (b.dueAt ?? 0) || a.id - b.id;
  if (a.state === 'due') return (b.firedAt ?? 0) - (a.firedAt ?? 0) || b.id - a.id;
  return (b.completedAt ?? 0) - (a.completedAt ?? 0) || b.id - a.id;
}

/**
 * The Reminders list. `available` is null until the first list, then false
 * when the sidecar has no reminders (404). Every action resolves to
 * {ok, error?, row?} and never throws. onDue(items) gets reminders that
 * became due since the previous list (never those already due at the first).
 */
export function createReminders({
  api,
  onChange = () => {},
  onDue = () => {},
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
  let knownDue = null; // ids due at the last list; null before the first
  let wakeTimer = null;

  const changed = () => {
    rev += 1;
    onChange();
  };

  const dueIds = () => new Set(items.filter((it) => it.state === 'due').map((it) => it.id));

  function put(row) {
    const n = normalizeReminder(row);
    const i = items.findIndex((x) => x.id === n.id);
    if (i >= 0) items[i] = n;
    else items.push(n);
    items.sort(byListOrder);
  }

  /** List again shortly after the soonest pending reminder is due. */
  function arm() {
    if (wakeTimer !== null && clearT) clearT(wakeTimer);
    wakeTimer = null;
    if (!setT || available !== true) return;
    const pending = items.filter((it) => it.state === 'pending');
    if (!pending.length) return;
    const t = now();
    let delay = MAX_WAKE_MS;
    for (const it of pending) {
      if (it.held || it.dueAt === null) continue;
      delay = Math.min(delay, Math.max(0, it.dueAt - t) + WAKE_SLACK_MS);
    }
    const gen = generation;
    wakeTimer = setT(() => {
      wakeTimer = null;
      if (gen === generation) refresh().catch(() => {});
    }, delay);
  }

  function refresh() {
    if (!api) return Promise.resolve();
    if (loading) return loading;
    const gen = generation;
    loading = (async () => {
      let fresh = [];
      try {
        const data = await api.reminders();
        if (gen !== generation) return;
        items = (data?.reminders || []).map(normalizeReminder).sort(byListOrder);
        available = true;
        loaded = true;
        error = null;
        failedAt = null;
        const due = dueIds();
        if (knownDue) fresh = items.filter((it) => it.state === 'due' && !knownDue.has(it.id));
        knownDue = due;
      } catch (e) {
        if (gen !== generation) return;
        if (e && e.status === 404) {
          available = false;
          loaded = true;
          items = [];
          error = null;
        } else {
          error = reminderErrorText(e);
          failedAt = now();
        }
      } finally {
        if (gen === generation) {
          loading = null;
          changed();
          arm();
        }
      }
      if (fresh.length) {
        try {
          onDue(fresh);
        } catch {
          // a UI handler's problem; the list is fine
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
      // Your own change never counts as "became due".
      if (knownDue) knownDue = dueIds();
      changed();
      arm();
      return { ok: true, row: row || null };
    } catch (e) {
      if (e && e.status === 404) refresh().catch(() => {});
      return { ok: false, error: reminderErrorText(e) };
    }
  }

  return {
    get rev() {
      return rev;
    },
    /** null (not known yet), true, or false (an older sidecar without reminders). */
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
    /** Due first (latest first), then pending (soonest first), then done. */
    get items() {
      return items;
    },
    /** The badge: reminders that came due and are not done. */
    get dueCount() {
      return items.filter((it) => it.state === 'due').length;
    },
    get openCount() {
      return items.filter((it) => it.state !== 'done').length;
    },
    /** List once (and again after a failure, at most every LIST_RETRY_MS). */
    ensureLoaded() {
      if (!api || loaded || loading) return;
      if (failedAt !== null && now() - failedAt < LIST_RETRY_MS) return;
      refresh().catch(() => {});
    },
    refresh,

    /** New reminder at `at` (ms) about `msgid` and/or with `text`. */
    add({ text = '', msgid = null, at, minLead = 0 } = {}) {
      if (!api) return Promise.resolve({ ok: false, error: 'Reminders need the history service.' });
      const body = String(text ?? '').trim();
      if (!body && !msgid) return Promise.resolve({ ok: false, error: 'Write what to be reminded about.' });
      if ([...body].length > MAX_TEXT) return Promise.resolve({ ok: false, error: `A reminder can be at most ${MAX_TEXT} characters.` });
      const bad = validateDueAt(at, now(), { minLead });
      if (bad) return Promise.resolve({ ok: false, error: bad });
      return act(() => api.createReminder({ text: body, msgid, dueAt: new Date(at).toISOString() }));
    },

    /** Mark done. */
    complete: (id) => act(() => api.updateReminder(id, { done: true })),

    /** Move to a new time (pending again, also from due or done); `text` optional. */
    reschedule(id, at, { text, minLead = 0 } = {}) {
      const bad = validateDueAt(at, now(), { minLead });
      if (bad) return Promise.resolve({ ok: false, error: bad });
      const patch = { dueAt: new Date(at).toISOString() };
      if (text !== undefined) patch.text = String(text).trim();
      return act(() => api.updateReminder(id, patch));
    },

    /** Delete. */
    remove: (id) => act(() => api.deleteReminder(id), { removeId: id }),

    /** Forget everything (sign-out). */
    reset() {
      generation += 1;
      if (wakeTimer !== null && clearT) clearT(wakeTimer);
      wakeTimer = null;
      items = [];
      loaded = false;
      loading = null;
      error = null;
      failedAt = null;
      knownDue = null;
      available = api ? null : false;
    },
  };
}
