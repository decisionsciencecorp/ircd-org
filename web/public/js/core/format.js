// Display formatting: timestamps, day separators, author grouping.

/** Consecutive messages by the same author within this gap share a header. */
export const GROUP_GAP_MS = 5 * 60 * 1000;

function dateParts(ms, timeZone) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return f.format(new Date(ms)); // YYYY-MM-DD
}

/** Calendar day key (YYYY-MM-DD) in the given time zone (default: local). */
export function dayKey(ms, timeZone = undefined) {
  return dateParts(ms, timeZone);
}

/** "3:04 PM"-style time. */
export function formatTime(ms, { locale = undefined, timeZone = undefined } = {}) {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone }).format(
    new Date(ms),
  );
}

/** Full date-time for title tooltips. */
export function formatFull(ms, { locale = undefined, timeZone = undefined } = {}) {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'full',
    timeStyle: 'short',
    timeZone,
  }).format(new Date(ms));
}

/** "Today", "Yesterday", or "Monday, December 28" (with the year when it differs). */
export function dayLabel(ms, now, { locale = undefined, timeZone = undefined } = {}) {
  const k = dayKey(ms, timeZone);
  if (k === dayKey(now, timeZone)) return 'Today';
  if (k === dayKey(now - 86_400_000, timeZone)) return 'Yesterday';
  const sameYear = k.slice(0, 4) === dayKey(now, timeZone).slice(0, 4);
  return new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: sameYear ? undefined : 'numeric',
    timeZone,
  }).format(new Date(ms));
}

/**
 * Turn a time-ordered message list into render rows:
 *   {type:'day', key, label}
 *   {type:'message', msg, header:boolean}
 * A header (author + time) starts a group. A new group starts on a new day,
 * a different author, a system/notice/action message, or a gap > GROUP_GAP_MS.
 */
export function buildRows(messages, now, opts = {}) {
  const rows = [];
  let lastDay = null;
  let prev = null;
  for (const msg of messages) {
    const k = dayKey(msg.time, opts.timeZone);
    if (k !== lastDay) {
      rows.push({ type: 'day', key: k, label: dayLabel(msg.time, now, opts) });
      lastDay = k;
      prev = null;
    }
    const plain = !msg.kind || msg.kind === 'privmsg';
    const header =
      !prev ||
      !plain ||
      prev.kind !== msg.kind ||
      prev.author !== msg.author ||
      msg.time - prev.time > GROUP_GAP_MS;
    rows.push({ type: 'message', msg, header });
    prev = msg;
  }
  return rows;
}

/** Initials for an avatar placeholder. */
export function initials(nick) {
  const s = String(nick || '?').replace(/[^A-Za-z0-9]/g, '');
  return (s[0] || '?').toUpperCase();
}

/** Stable hue (0-359) for a nick, for avatar colors. */
export function nickHue(nick) {
  let h = 0;
  for (const ch of String(nick || '').toLowerCase()) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}
