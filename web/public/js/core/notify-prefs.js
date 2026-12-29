// Mute and do-not-disturb: pure helpers for the sidebar and the user menu.
// The sidecar stores both (PUT /v1/mutes/{conv}, PUT
// /v1/preferences/notifications) and holds back Web Push on its own; this
// module only decides what the client shows. No DOM, no network.
//
// Sidebar rule for a muted conversation (the same rule push uses):
// - it is dimmed, and shows no unread dot and no unread count;
// - with `mute_mentions: true` ("mute, but notify me on mentions"), unread
//   @mentions of you (direct or user group: the `mentions` count) still
//   show the mention badge and the bold unread style;
// - with the default `mute_mentions: false`, nothing breaks through.
// @channel / @here are not part of the sidecar's `mentions` count, so they
// break through a mute only as a push (with `mute_mentions: true`).

/** Do-not-disturb presets for the user menu. `quiet` sets quiet hours. */
export const DND_PRESETS = [
  { id: '30m', label: '30 minutes', minutes: 30 },
  { id: '1h', label: '1 hour', minutes: 60 },
  { id: '2h', label: '2 hours', minutes: 120 },
  { id: 'tomorrow', label: 'Until tomorrow' },
  { id: 'quiet', label: 'Quiet hours (22:00–08:00)' },
];

/** "Until tomorrow" ends at this local hour the next day. */
export const TOMORROW_HOUR = 9;
/** Nightly quiet hours the `quiet` preset turns on, in local time. */
export const QUIET_HOURS = { start: '22:00', end: '08:00' };

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const TZ = /^([+-])([01]\d):([0-5]\d)$/;

/** Mute state of `conv` from `mutes` (Map conv key -> {muteMentions}). */
export function muteOf(mutes, conv) {
  const m = conv && mutes ? mutes.get(conv.key) : null;
  return m ? { muted: true, muteMentions: Boolean(m.muteMentions) } : { muted: false, muteMentions: false };
}

/**
 * What the sidebar shows for `conv` ({unread, mentions}) given its mute:
 * {dim, unread, badge: 'mention' | 'count' | null}. `unread` drives the bold
 * style and the `data-unread` flag (the "unread dot").
 */
export function sidebarFlags(conv, mute = { muted: false, muteMentions: false }) {
  const mentions = Number(conv?.mentions) || 0;
  const unread = Number(conv?.unread) || 0;
  if (mute.muted) {
    const through = mute.muteMentions && mentions > 0;
    return { dim: true, unread: through, badge: through ? 'mention' : null };
  }
  return { dim: false, unread: unread > 0 || mentions > 0, badge: mentions > 0 ? 'mention' : unread > 0 ? 'count' : null };
}

/** The class string of a sidebar button (dimmed when muted or not joined). */
export function sideItemClass({ base = 'side-item', active = false, joined = true, flags }) {
  let cls = base;
  if (active) cls += ' active';
  if (!joined) cls += ' dim';
  if (flags.dim) cls += ' is-muted';
  if (flags.unread) cls += ' unread';
  return cls;
}

/**
 * Whether a new message alerts the viewer (tab-title dot, desktop
 * notification), by the same rule push uses: a 1:1 DM or a message that
 * mentions them (@nick, @channel / @everyone / @here, or a group they are
 * in); nothing during do-not-disturb or quiet hours; nothing from a muted
 * conversation unless it was muted with `mute_mentions` and this is a mention.
 */
export function alertFor({ dm = false, mention = false, mute = { muted: false, muteMentions: false }, dnd = false } = {}) {
  if (!dm && !mention) return false;
  if (dnd) return false;
  if (mute.muted && !(mute.muteMentions && mention)) return false;
  return true;
}

/** Notification body text: one line, at most `max` characters. */
export function alertPreview(text, max = 160) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** `+HH:MM` / `-HH:MM` for the local offset at `ms` (Date#getTimezoneOffset). */
export function tzOffset(ms, offsetMinutes = new Date(ms).getTimezoneOffset()) {
  const east = -offsetMinutes;
  const sign = east < 0 ? '-' : '+';
  const abs = Math.abs(east);
  const pad = (n) => String(n).padStart(2, '0');
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** The epoch ms of TOMORROW_HOUR:00 local time on the day after `now`. */
export function tomorrowMorning(now) {
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(TOMORROW_HOUR, 0, 0, 0);
  return d.getTime();
}

/**
 * The PUT /v1/preferences/notifications body for a preset id at `now`, or
 * null for an unknown id. Time presets set `dnd_until`; `quiet` sets nightly
 * quiet hours in the current local offset.
 */
export function dndPresetBody(id, now) {
  const p = DND_PRESETS.find((x) => x.id === id);
  if (!p) return null;
  if (id === 'quiet') return { quiet_start: QUIET_HOURS.start, quiet_end: QUIET_HOURS.end, quiet_tz: tzOffset(now) };
  const until = id === 'tomorrow' ? tomorrowMorning(now) : now + p.minutes * 60_000;
  return { dnd_until: new Date(until).toISOString() };
}

function minutesOf(hhmm) {
  const m = HHMM.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function tzMinutes(tz) {
  if (!tz || /^(utc|z)$/i.test(tz)) return 0;
  const m = TZ.exec(tz);
  if (!m) return 0;
  const v = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === '-' ? -v : v;
}

/** `dnd_until` is in the future. */
export function dndOn(prefs, now) {
  const until = Date.parse(prefs?.dnd_until || '');
  return Number.isFinite(until) && until > now;
}

/** `now` is inside the quiet hours of `prefs` (same rule as the sidecar). */
export function quietOn(prefs, now) {
  const start = minutesOf(prefs?.quiet_start);
  const end = minutesOf(prefs?.quiet_end);
  if (start === null || end === null || start === end) return false;
  const day = 1440;
  const minute = (((Math.floor(now / 60_000) + tzMinutes(prefs.quiet_tz)) % day) + day) % day;
  return start < end ? start <= minute && minute < end : minute >= start || minute < end;
}

/** Do-not-disturb or quiet hours: the crescent is shown. */
export function dndActive(prefs, now) {
  return dndOn(prefs, now) || quietOn(prefs, now);
}

/** Whether stored quiet hours use a different offset than the local one now (DST). */
export function quietTzStale(prefs, now) {
  return Boolean(prefs?.quiet_start && prefs?.quiet_end && prefs.quiet_tz !== tzOffset(now));
}

/**
 * The user-menu status line, or '' when notifications are on.
 * `formatTime(ms)` formats a time of day.
 */
export function dndStatusText(prefs, now, formatTime = (ms) => new Date(ms).toLocaleTimeString()) {
  if (dndOn(prefs, now)) return `Notifications paused until ${formatTime(Date.parse(prefs.dnd_until))}`;
  if (quietOn(prefs, now)) return `Quiet hours until ${prefs.quiet_end}`;
  return '';
}
