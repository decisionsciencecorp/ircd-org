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
//
// Alerts (tab-title dot, desktop notifications) mirror the sidecar's Web
// Push decision exactly: alertKind() for the order (mention-like, followed
// thread reply, 1:1 DM, level `all`), alertFor() for what holds it back.
// Keyword matching, thread following, and levels live here too; the
// Notification settings dialog builds its PUT body with settingsBody().

import { casefold } from './irc.js';
import { findMentions } from './text.js';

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

// ---------------------------------------------------------------- levels

/** Notify levels (sidecar docs/API.md, "Notify levels"). */
export const LEVEL_ALL = 'all';
export const LEVEL_MENTIONS = 'mentions';
export const NOTIFY_LEVELS = Object.freeze([LEVEL_MENTIONS, LEVEL_ALL]);

/** Labels for the default level and the per-conversation choices. */
export const LEVEL_LABELS = Object.freeze({
  [LEVEL_MENTIONS]: 'Direct messages and mentions',
  [LEVEL_ALL]: 'Everything',
});
export const CONV_LEVEL_LABELS = Object.freeze({
  [LEVEL_ALL]: 'All new messages',
  [LEVEL_MENTIONS]: 'Just mentions',
});

/**
 * The effective level of a channel or group DM: its override, else `all`
 * for a group DM, else the account's `notify_level` (`mentions` unless it
 * is exactly `all`). Same rule as the sidecar's effective_level.
 */
export function effectiveLevel(override, { groupDm = false, defaultLevel = LEVEL_MENTIONS } = {}) {
  if (override === LEVEL_ALL || override === LEVEL_MENTIONS) return override;
  if (groupDm) return LEVEL_ALL;
  return defaultLevel === LEVEL_ALL ? LEVEL_ALL : LEVEL_MENTIONS;
}

// ---------------------------------------------------------------- the alert rule

/** Push / alert kinds, in decision order (sidecar push.rs alert_kind). */
export const ALERT_KINDS = Object.freeze(['mention', 'reply', 'dm', 'message']);

/**
 * Which alert (if any) a new message from someone else is, before mutes and
 * do-not-disturb, in the sidecar's decision order:
 *
 * 1. `mention`: mention-like for the viewer (@nick, a group they are in,
 *    @channel / @everyone / @here, or one of their keywords);
 * 2. `reply`: a reply in a thread they follow, with `notify_threads`;
 * 3. `dm`: a 1:1 DM, top-level or a reply in a thread they follow;
 * 4. `message`: a top-level message in a channel or group DM whose
 *    effective level is `all`.
 *
 * A reply also sent to the conversation (`broadcast`, "Also send to
 * #channel") counts as top-level for 3 and 4, still once per person.
 *
 * Anything else (a reply in a thread they do not follow, in particular) is
 * quiet. `dm` is true only for 1:1 DMs (group DMs are channels here).
 */
export function alertKind({ dm = false, reply = false, broadcast = false, mention = false, follows = false, notifyThreads = true, level = LEVEL_MENTIONS } = {}) {
  if (mention) return 'mention';
  if (reply && follows && notifyThreads) return 'reply';
  const top = !reply || broadcast;
  if (dm) return top || follows ? 'dm' : null;
  return top && level === LEVEL_ALL ? 'message' : null;
}

/**
 * Whether a new message alerts the viewer (tab-title dot, desktop
 * notification), by the rule push uses: the alert kind ([alertKind]), or
 * null. Then held back during do-not-disturb or quiet hours, with
 * `desktop_mode: "none"`, and in a muted conversation unless the mute keeps
 * mentions and this is mention-like.
 */
export function alertFor({
  dm = false,
  reply = false,
  broadcast = false,
  mention = false,
  follows = false,
  notifyThreads = true,
  level = LEVEL_MENTIONS,
  mute = { muted: false, muteMentions: false },
  dnd = false,
  desktopMode = 'all',
} = {}) {
  const kind = alertKind({ dm, reply, broadcast, mention, follows, notifyThreads, level });
  if (!kind) return null;
  if (dnd || desktopMode === 'none') return null;
  if (mute && mute.muted && !(mute.muteMentions && kind === 'mention')) return null;
  return kind;
}

/** Notification body when the payload has no preview text, per kind. */
export function alertBody(kind) {
  switch (kind) {
    case 'dm':
      return 'Sent you a message';
    case 'reply':
      return 'Replied in a thread';
    case 'message':
      return 'New message';
    default:
      return 'Mentioned you';
  }
}

// ---------------------------------------------------------------- following threads

/** An empty follow state: {roots, unfollowed, off} sets of root msgids. */
export function emptyFollow() {
  return { roots: new Set(), unfollowed: new Set(), off: new Set(), loaded: false, rev: 0 };
}

/**
 * Whether the viewer follows the thread rooted at `root` (sidecar docs,
 * "Following threads"). `follow` holds what the sidecar said:
 * `unfollowed` (an explicit unfollow) wins, then `roots` (followed), then
 * `off` (the sidecar said not followed); otherwise the default rule: a 1:1
 * DM, the viewer wrote the root, is @mentioned in it, or replied.
 */
export function followsThread(follow, root, { dm = false, rootMine = false, rootMentionsMe = false, replied = false } = {}) {
  if (!root) return false;
  if (follow?.unfollowed?.has(root)) return false;
  if (follow?.roots?.has(root)) return true;
  if (follow?.off?.has(root)) return false;
  return Boolean(dm || rootMine || rootMentionsMe || replied);
}

/**
 * Record a follow fact in `follow` (mutates). `how`:
 * - 'reply': the viewer replied: followed, and any unfollow is gone;
 * - 'mention': the viewer was @mentioned in a reply: followed unless
 *   explicitly unfollowed;
 * - true / false: the sidecar's answer for an explicit follow or unfollow;
 * - 'known': the sidecar's `following` for a thread the viewer did not
 *   change (GET /v1/threads/{msgid}); `value` is that boolean.
 * Returns true when something changed.
 */
export function noteFollow(follow, root, how, value = false) {
  if (!follow || !root) return false;
  const before = `${follow.roots.has(root)}${follow.unfollowed.has(root)}${follow.off.has(root)}`;
  if (how === 'reply' || how === true) {
    follow.roots.add(root);
    follow.unfollowed.delete(root);
    follow.off.delete(root);
  } else if (how === 'mention') {
    if (!follow.unfollowed.has(root)) {
      follow.roots.add(root);
      follow.off.delete(root);
    }
  } else if (how === false) {
    follow.roots.delete(root);
    follow.off.delete(root);
    follow.unfollowed.add(root);
  } else if (how === 'known') {
    if (value) {
      follow.roots.add(root);
      follow.unfollowed.delete(root);
      follow.off.delete(root);
    } else if (!follow.unfollowed.has(root)) {
      follow.roots.delete(root);
      follow.off.add(root);
    }
  }
  const changed = before !== `${follow.roots.has(root)}${follow.unfollowed.has(root)}${follow.off.has(root)}`;
  if (changed) follow.rev += 1;
  return changed;
}

/**
 * Whether `text` directly @mentions the viewer (as `@nick` or `@account`),
 * the way the sidecar decides default thread following: user groups and
 * @channel / @everyone / @here do not count.
 */
export function mentionsMeDirectly(text, { nick = null, account = null } = {}) {
  const keys = [nick, account].filter(Boolean).map((n) => casefold(n));
  if (!keys.length) return false;
  return findMentions(text || '').some((m) => keys.includes(casefold(m.nick)));
}

// ---------------------------------------------------------------- keywords

/** Keyword limits (sidecar prefs.rs). */
export const MAX_KEYWORDS = 20;
export const MIN_KEYWORD_CHARS = 2;
export const MAX_KEYWORD_CHARS = 60;

const WHITE_RE = /^\p{White_Space}$/u;
const CONTROL_CHAR_RE = /^\p{Cc}$/u;
const WORD_RE = /^[\p{Alphabetic}\p{N}_]$/u;
const ALNUM_RE = /[\p{Alphabetic}\p{N}]/u;

const isWordChar = (c) => Boolean(c) && WORD_RE.test(c);

/**
 * Fold `text` for keyword matching with a map back to it: Unicode
 * lowercase (per character, as the sidecar does), control characters (IRC
 * formatting) dropped, each whitespace run one space, trimmed.
 * `starts[i]` / `ends[i]` are the original span of folded code unit i.
 */
function foldMapped(text) {
  const s = String(text ?? '');
  let out = '';
  const starts = [];
  const ends = [];
  let space = -1; // start of a pending whitespace run
  let i = 0;
  for (const c of s) {
    const at = i;
    i += c.length;
    if (WHITE_RE.test(c)) {
      if (space < 0) space = at;
      continue;
    }
    if (CONTROL_CHAR_RE.test(c)) continue;
    if (space >= 0 && out) {
      out += ' ';
      starts.push(space);
      ends.push(at);
    }
    space = -1;
    const low = c.toLowerCase();
    out += low;
    for (let k = 0; k < low.length; k++) {
      starts.push(at);
      ends.push(at + c.length);
    }
  }
  return { text: out, starts, ends };
}

/** Text folded for keyword matching (same as the sidecar's `fold`). */
export function foldText(text) {
  return foldMapped(text).text;
}

function charBefore(s, i) {
  if (i <= 0) return '';
  const c = s.charCodeAt(i - 1);
  if (c >= 0xdc00 && c <= 0xdfff && i >= 2) {
    const h = s.charCodeAt(i - 2);
    if (h >= 0xd800 && h <= 0xdbff) return s.slice(i - 2, i);
  }
  return s[i - 1];
}

function charAt(s, i) {
  if (i >= s.length) return '';
  return String.fromCodePoint(s.codePointAt(i));
}

/** Start offsets of whole-word occurrences of folded `kw` in folded `text`. */
function keywordHits(text, kw) {
  const out = [];
  if (!kw) return out;
  const chars = [...kw];
  const first = chars[0];
  const last = chars[chars.length - 1];
  let from = 0;
  for (;;) {
    const at = text.indexOf(kw, from);
    if (at < 0) break;
    const end = at + kw.length;
    const beforeOk = !isWordChar(first) || !isWordChar(charBefore(text, at));
    const afterOk = !isWordChar(last) || !isWordChar(charAt(text, end));
    if (beforeOk && afterOk) out.push(at);
    from = at + first.length;
  }
  return out;
}

/** Whether folded `keyword` occurs in folded `text` as a whole word or phrase. */
export function keywordIn(text, keyword) {
  return keywordHits(text, keyword).length > 0;
}

/** Whether any of `keywords` (as stored) occurs in message `text`. */
export function matchesKeywords(text, keywords) {
  if (!Array.isArray(keywords) || !keywords.length) return false;
  const folded = foldText(text);
  return keywords.some((k) => keywordIn(folded, foldText(k)));
}

/**
 * `text` split into [{text, keyword}] parts for highlighting: `keyword` is
 * true for each whole-word match of one of `keywords`, in the original
 * spelling. Overlapping matches merge.
 */
export function keywordSegments(text, keywords) {
  const s = String(text ?? '');
  if (!s || !Array.isArray(keywords) || !keywords.length) return s ? [{ text: s, keyword: false }] : [];
  const m = foldMapped(s);
  const ranges = [];
  for (const k of keywords) {
    const kw = foldText(k);
    if (!kw) continue;
    for (const at of keywordHits(m.text, kw)) ranges.push([m.starts[at], m.ends[at + kw.length - 1]]);
  }
  if (!ranges.length) return [{ text: s, keyword: false }];
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  const out = [];
  let pos = 0;
  for (const [a, b] of merged) {
    if (a > pos) out.push({ text: s.slice(pos, a), keyword: false });
    out.push({ text: s.slice(a, b), keyword: true });
    pos = b;
  }
  if (pos < s.length) out.push({ text: s.slice(pos), keyword: false });
  return out;
}

/**
 * Validate a keyword list as the sidecar does: each trimmed with inner
 * whitespace collapsed, 2 to 60 characters, no control characters, at least
 * one letter or digit; case-insensitive repeats dropped (the first spelling
 * stays); at most 20. Returns {keywords} or {error}.
 */
export function parseKeywords(list) {
  const items = Array.isArray(list) ? list : [];
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    if (typeof raw !== 'string') return { error: 'Keywords must be text.' };
    if ([...raw].some((c) => CONTROL_CHAR_RE.test(c) && !WHITE_RE.test(c))) return { error: 'Keywords may not contain control characters.' };
    const k = raw.split(/\p{White_Space}+/u).filter(Boolean).join(' ');
    if (!k) continue; // an empty line in the editor
    const n = [...k].length;
    if (n < MIN_KEYWORD_CHARS || n > MAX_KEYWORD_CHARS) return { error: `"${k}": keywords must be ${MIN_KEYWORD_CHARS} to ${MAX_KEYWORD_CHARS} characters.` };
    if (!ALNUM_RE.test(k)) return { error: `"${k}": keywords need a letter or digit.` };
    const folded = foldText(k);
    if (!seen.has(folded)) {
      seen.add(folded);
      out.push(k);
    }
  }
  if (out.length > MAX_KEYWORDS) return { error: `At most ${MAX_KEYWORDS} keywords.` };
  return { keywords: out };
}

// ---------------------------------------------------------------- the settings dialog

/** `HH:MM` (24 hours), or null for anything else. */
export function validHhmm(value) {
  const v = String(value ?? '').trim();
  return HHMM.test(v) ? v : null;
}

/**
 * The PUT /v1/preferences/notifications body for the settings dialog, or
 * {error}. `form`: {level, threads, keywords (array or newline text),
 * quietOn, quietStart, quietEnd}. Quiet hours are saved in the local UTC
 * offset at `now`; equal start and end are refused (the sidecar would
 * treat them as an empty window).
 */
export function settingsBody(form, now) {
  const f = form || {};
  const level = f.level === LEVEL_ALL ? LEVEL_ALL : LEVEL_MENTIONS;
  const list = Array.isArray(f.keywords) ? f.keywords : String(f.keywords ?? '').split(/\r\n|\r|\n/);
  const kw = parseKeywords(list);
  if (kw.error) return { error: kw.error };
  const body = { notify_level: level, notify_threads: f.threads !== false, keywords: kw.keywords };
  if (f.quietOn) {
    const start = validHhmm(f.quietStart);
    const end = validHhmm(f.quietEnd);
    if (!start || !end) return { error: 'Enter quiet hours as HH:MM.' };
    if (start === end) return { error: 'Quiet hours need different start and end times.' };
    Object.assign(body, { quiet_start: start, quiet_end: end, quiet_tz: tzOffset(now) });
  } else {
    Object.assign(body, { quiet_start: null, quiet_end: null, quiet_tz: null });
  }
  return { body };
}

/** The dialog's starting values for stored `prefs` (quiet hours default 22:00–08:00). */
export function settingsForm(prefs) {
  const p = prefs || {};
  const quietOn = Boolean(p.quiet_start && p.quiet_end);
  return {
    level: p.notify_level === LEVEL_ALL ? LEVEL_ALL : LEVEL_MENTIONS,
    threads: p.notify_threads !== false,
    keywords: Array.isArray(p.keywords) ? [...p.keywords] : [],
    quietOn,
    quietStart: quietOn ? p.quiet_start : QUIET_HOURS.start,
    quietEnd: quietOn ? p.quiet_end : QUIET_HOURS.end,
  };
}

/** The user-menu label of a DND preset: the quiet-hours one shows the chosen times. */
export function dndPresetLabel(preset, prefs) {
  if (preset?.id === 'quiet' && prefs?.quiet_start && prefs?.quiet_end) return `Quiet hours (${prefs.quiet_start}–${prefs.quiet_end})`;
  return preset?.label || '';
}

/**
 * Per-conversation exceptions for the settings dialog: every conversation
 * with a level override or a mute, sorted by title.
 * `levels`: Map key -> {conv, level}; `mutes`: Map key -> {muteMentions};
 * `title(label)` names a conversation.
 * Rows: {key, conv, title, level, muted, muteMentions}.
 */
export function notifyExceptions({ levels = new Map(), mutes = new Map(), title = (l) => l } = {}) {
  const rows = new Map();
  for (const [key, v] of levels) {
    if (v && (v.level === LEVEL_ALL || v.level === LEVEL_MENTIONS)) rows.set(key, { key, conv: v.conv || key, level: v.level, muted: false, muteMentions: false });
  }
  for (const [key, m] of mutes) {
    const row = rows.get(key) || { key, conv: key.startsWith('#') ? key : `@${key}`, level: null, muted: false, muteMentions: false };
    row.muted = true;
    row.muteMentions = Boolean(m?.muteMentions);
    rows.set(key, row);
  }
  const out = [...rows.values()].map((r) => ({ ...r, title: String(title(r.conv) ?? r.conv) }));
  return out.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) || a.key.localeCompare(b.key));
}

/** One line describing an exception row. */
export function exceptionText(row) {
  const parts = [];
  if (row?.level) parts.push(CONV_LEVEL_LABELS[row.level]);
  if (row?.muted) parts.push(row.muteMentions ? 'Muted, mentions notify' : 'Muted');
  return parts.join(' · ');
}

// ---------------------------------------------------------------- push delivery (Android app)

/** Delivery modes of the Android app's notification setting. */
export const DELIVERY_MODES = Object.freeze(['standard', 'private']);
export const DELIVERY_LABELS = Object.freeze({
  standard: 'Standard (Google push)',
  private: 'Private (UnifiedPush)',
});

/** What the app's last failed switch means for the user, or ''. */
export function deliveryErrorText(error) {
  switch (error) {
    case '':
    case null:
    case undefined:
      return '';
    case 'no-distributor':
      return 'Private notifications need a UnifiedPush app such as ntfy. Install one, then choose Private again.';
    case 'standard-unavailable':
      return 'Standard notifications need Google Play services, which this phone does not have. Choose Private instead.';
    case 'denied':
      return 'Notifications are turned off for this app in Android settings.';
    default:
      return 'Notifications could not be turned on with this choice. Try again, or pick the other one.';
  }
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
