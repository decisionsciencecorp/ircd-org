// User profiles (sidecar docs/API.md, "Profiles"): display name, title,
// bio, time zone, avatar, and a custom status with an optional expiry.
//
// - Pure helpers: field rules mirroring the sidecar, status parsing for
//   `/status`, expiry choices, time zone lists, local time, presence, and
//   the tooltip text for a status.
// - createProfiles(): the store. GET /v1/profiles on session start and on
//   the reconcile poll; writes go to the caller's own profile only. Avatars
//   are fetched with the bearer token into blob: URLs keyed by account and
//   avatar_id; a replaced or removed avatar's URL is revoked at once, and
//   reset() (sign-out) revokes every one.
// - An expired status is hidden here too (the sidecar clears it on read,
//   but a list can be up to one poll old).
// - An older sidecar without profiles (404) leaves everything as it was:
//   nicks, initials, no statuses.
// - Integration bot accounts (`[[integrations]]`, incoming webhooks) come
//   with `integration: true`; the UI labels them **App**. A profile without
//   the field (people, or an older sidecar) is not an app.
//
// Profiles are keyed by the casefolded account; nicks and accounts are the
// same names here, so a nick looks up its own profile.

import { errorText } from './api.js';
import { byteLength, CUSTOM_NAME_RE, emojiByCode } from './emoji.js';
import { casefold } from './irc.js';

export const MAX_DISPLAY_NAME = 64;
export const MAX_TITLE = 80;
export const MAX_BIO = 280;
export const MAX_TIMEZONE = 64;
export const MAX_STATUS_EMOJI_BYTES = 32;
export const MAX_STATUS_TEXT = 120;
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
export const AVATAR_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);
/** Retry a failed or 404 list no sooner than this (the reconcile poll is 15 s). */
export const LIST_RETRY_MS = 60_000;

/** Expiry choices of the "Set a status" dialog, in order. */
export const STATUS_EXPIRY = Object.freeze([
  Object.freeze({ id: '30m', label: '30 minutes' }),
  Object.freeze({ id: '1h', label: '1 hour' }),
  Object.freeze({ id: '4h', label: '4 hours' }),
  Object.freeze({ id: 'today', label: 'Today' }),
  Object.freeze({ id: 'never', label: "Don't clear" }),
]);

/** Used when Intl.supportedValuesOf is missing (older browsers). */
export const FALLBACK_TIMEZONES = Object.freeze([
  'UTC',
  'America/Anchorage',
  'America/Chicago',
  'America/Denver',
  'America/Halifax',
  'America/Los_Angeles',
  'America/Mexico_City',
  'America/New_York',
  'America/Phoenix',
  'America/Sao_Paulo',
  'America/Toronto',
  'Asia/Dubai',
  'Asia/Hong_Kong',
  'Asia/Kolkata',
  'Asia/Seoul',
  'Asia/Shanghai',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Europe/Amsterdam',
  'Europe/Berlin',
  'Europe/London',
  'Europe/Madrid',
  'Europe/Paris',
  'Europe/Stockholm',
  'Pacific/Auckland',
  'Pacific/Honolulu',
]);

export const PROFILE_ERRORS = Object.freeze({
  displayName: `Display name must be at most ${MAX_DISPLAY_NAME} characters.`,
  title: `Title must be at most ${MAX_TITLE} characters.`,
  bio: `Bio must be at most ${MAX_BIO} characters.`,
  timezone: 'Pick a time zone from the list.',
  control: 'Remove the control characters.',
  avatarType: 'Avatars must be PNG, JPEG, or WebP images.',
  avatarSize: 'Avatars must be at most 2 MB.',
  statusEmpty: 'Pick an emoji or type a status.',
  statusText: `Status text must be at most ${MAX_STATUS_TEXT} characters.`,
  statusEmoji: 'That emoji cannot be used as a status.',
  unavailable: 'Profiles need the history service, which is not available right now.',
});

// ---------------------------------------------------------------- field rules

const chars = (s) => [...String(s)].length;
// Control characters (newline allowed separately) and bidi controls.
const BIDI_RE = /[‎‏‪-‮⁦-⁩]/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const hasBad = (s, newline) => BIDI_RE.test(s) || CONTROL_RE.test(newline ? s.replace(/\n/g, '') : s);

/** The sidecar's IANA-shape rule for a time zone name. */
export function validTimezone(tz) {
  const s = String(tz ?? '');
  if (!s || s.length > MAX_TIMEZONE) return false;
  const segs = s.split('/');
  return segs.length <= 3 && segs.every((seg) => /^[A-Z][A-Za-z0-9_+-]{0,29}$/.test(seg));
}

/**
 * Check the "Edit profile" fields. Returns {ok: true, fields} with trimmed
 * values ready for PUT /v1/profile, or {ok: false, field, error}.
 */
export function validateProfile({ displayName = '', title = '', bio = '', timezone = '' } = {}) {
  const f = {
    display_name: String(displayName ?? '').trim(),
    title: String(title ?? '').trim(),
    bio: String(bio ?? '').replace(/\r\n?/g, '\n').trim(),
    timezone: String(timezone ?? '').trim(),
  };
  if (chars(f.display_name) > MAX_DISPLAY_NAME) return { ok: false, field: 'display_name', error: PROFILE_ERRORS.displayName };
  if (hasBad(f.display_name, false)) return { ok: false, field: 'display_name', error: PROFILE_ERRORS.control };
  if (chars(f.title) > MAX_TITLE) return { ok: false, field: 'title', error: PROFILE_ERRORS.title };
  if (hasBad(f.title, false)) return { ok: false, field: 'title', error: PROFILE_ERRORS.control };
  if (chars(f.bio) > MAX_BIO) return { ok: false, field: 'bio', error: PROFILE_ERRORS.bio };
  if (hasBad(f.bio, true)) return { ok: false, field: 'bio', error: PROFILE_ERRORS.control };
  if (f.timezone && !validTimezone(f.timezone)) return { ok: false, field: 'timezone', error: PROFILE_ERRORS.timezone };
  return { ok: true, fields: f };
}

/** null when `file` (a File or Blob) can be uploaded as an avatar, else the error text. */
export function avatarFileError(file) {
  if (!file) return PROFILE_ERRORS.avatarType;
  if (!AVATAR_TYPES.includes(String(file.type || '').toLowerCase())) return PROFILE_ERRORS.avatarType;
  if (!(file.size > 0) || file.size > MAX_AVATAR_BYTES) return PROFILE_ERRORS.avatarSize;
  return null;
}

// ---------------------------------------------------------------- status values

const UNICODE_EMOJI_RE =
  /^(?:[0-9#*]️?⃣|[\p{Extended_Pictographic}\p{Regional_Indicator}])[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}‍︎️⃣\u{E0020}-\u{E007F}]*$/u;

/** Whether `s` is a status emoji: Unicode emoji or `:custom_name:`, at most 32 bytes. */
export function validStatusEmoji(s) {
  const v = String(s ?? '');
  if (!v || byteLength(v) > MAX_STATUS_EMOJI_BYTES) return false;
  const m = /^:([^:]*):$/.exec(v);
  if (m) return CUSTOM_NAME_RE.test(m[1]);
  return UNICODE_EMOJI_RE.test(v);
}

/** The custom emoji name of a `:name:` status emoji, else null. */
export function customStatusName(emoji) {
  const m = /^:([a-z0-9_-]{2,32}):$/.exec(String(emoji ?? ''));
  return m ? m[1] : null;
}

/**
 * A status emoji word as typed: a Unicode emoji, a built-in shortcode
 * (`:palm_tree:` -> the character), or a custom `:name:`. null otherwise.
 */
export function statusEmojiFromWord(word) {
  const w = String(word ?? '');
  const m = /^:([a-z0-9_+-]+):$/i.exec(w);
  if (m) {
    const code = m[1].toLowerCase();
    const builtin = emojiByCode(code);
    if (builtin) return builtin.char;
    return CUSTOM_NAME_RE.test(code) ? `:${code}:` : null;
  }
  return validStatusEmoji(w) ? w : null;
}

/**
 * Check a status before PUT /v1/profile/status.
 * -> {ok: true, status: {emoji, text}} | {ok: false, error}
 */
export function validateStatus({ emoji = '', text = '' } = {}) {
  const e = String(emoji ?? '').trim();
  const t = String(text ?? '').trim();
  if (!e && !t) return { ok: false, error: PROFILE_ERRORS.statusEmpty };
  if (e && !validStatusEmoji(e)) return { ok: false, error: PROFILE_ERRORS.statusEmoji };
  if (chars(t) > MAX_STATUS_TEXT) return { ok: false, error: PROFILE_ERRORS.statusText };
  if (hasBad(t, false)) return { ok: false, error: PROFILE_ERRORS.control };
  return { ok: true, status: { emoji: e, text: t } };
}

/**
 * Arguments of `/status`:
 *   ''                    -> {open: true} (the dialog)
 *   'clear'               -> {clear: true}
 *   '[emoji] [text]'      -> {set: {emoji, text}}  (no expiry)
 *   anything invalid      -> {error}
 */
export function parseStatusArgs(args) {
  const s = String(args ?? '').trim();
  if (!s) return { open: true };
  if (s.toLowerCase() === 'clear') return { clear: true };
  const m = /^(\S+)\s*([\s\S]*)$/.exec(s);
  const emoji = statusEmojiFromWord(m[1]);
  const status = emoji ? { emoji, text: m[2].trim() } : { emoji: '', text: s };
  const v = validateStatus(status);
  return v.ok ? { set: v.status } : { error: v.error };
}

/**
 * `expires_at` (RFC 3339) for an expiry choice, from `nowMs`; null for
 * "Don't clear" (and anything unknown). "today" is the end of the local day.
 */
export function expiryAt(id, nowMs) {
  const mins = { '30m': 30, '1h': 60, '4h': 240 }[id];
  if (mins) return new Date(nowMs + mins * 60_000).toISOString();
  if (id === 'today') {
    const d = new Date(nowMs);
    d.setHours(23, 59, 59, 0);
    // Within the last second of the day: an hour from now instead (always in the future).
    return d.getTime() > nowMs + 1_000 ? d.toISOString() : new Date(nowMs + 3_600_000).toISOString();
  }
  return null;
}

// ---------------------------------------------------------------- reading profiles

const str = (v) => (typeof v === 'string' ? v : '');

/** A profile object from the API, normalized (or null when unusable). */
export function normalizeProfile(p) {
  if (!p || typeof p !== 'object' || typeof p.account !== 'string' || !p.account) return null;
  const exp = typeof p.status_expires_at === 'string' ? Date.parse(p.status_expires_at) : NaN;
  const avatarId = typeof p.avatar_id === 'string' && /^[0-9a-f]{32}$/.test(p.avatar_id) ? p.avatar_id : null;
  return {
    account: p.account,
    displayName: str(p.display_name).trim(),
    title: str(p.title).trim(),
    bio: str(p.bio),
    timezone: validTimezone(p.timezone) ? p.timezone : '',
    avatarId,
    statusEmoji: str(p.status_emoji),
    statusText: str(p.status_text),
    statusExpiresAt: Number.isFinite(exp) ? exp : null,
    integration: p.integration === true,
  };
}

/** Shown on the profile card of an integration's bot account. */
export const APP_NOTE = 'Posts from an outside tool. Replies are not sent back.';

/** Whether a normalized profile belongs to an integration's bot account. */
export function isIntegration(profile) {
  return Boolean(profile && profile.integration === true);
}

/** The status of a profile as {emoji, text, expiresAt}, or null when none or expired at `nowMs`. */
export function liveStatus(profile, nowMs) {
  if (!profile || (!profile.statusEmoji && !profile.statusText)) return null;
  if (profile.statusExpiresAt !== null && profile.statusExpiresAt <= nowMs) return null;
  return { emoji: profile.statusEmoji, text: profile.statusText, expiresAt: profile.statusExpiresAt };
}

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * When a status clears, for its tooltip: "Until 5:30 PM", "Until tomorrow",
 * "Until Dec 31". `fmtTime(ms)` formats a time of day.
 */
export function untilText(expiresAt, nowMs, fmtTime) {
  if (expiresAt === null || expiresAt === undefined) return '';
  const end = new Date(expiresAt);
  const now = new Date(nowMs);
  if (sameDay(end, now)) return `Until ${fmtTime(expiresAt)}`;
  const tomorrow = new Date(nowMs);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (sameDay(end, tomorrow)) return `Until tomorrow ${fmtTime(expiresAt)}`;
  return `Until ${end.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

/** Tooltip for a status: its text (or emoji) and when it clears. */
export function statusTitle(status, nowMs, fmtTime) {
  if (!status) return '';
  const what = status.text || status.emoji || 'Status';
  const until = untilText(status.expiresAt, nowMs, fmtTime);
  return until ? `${what} · ${until}` : what;
}

/**
 * How to draw a status glyph: {kind: 'custom', name} for `:name:`,
 * {kind: 'unicode', text} for an emoji, {kind: 'generic'} for text only.
 */
export function statusGlyph(status) {
  const name = customStatusName(status?.emoji);
  if (name) return { kind: 'custom', name };
  if (status?.emoji) return { kind: 'unicode', text: status.emoji };
  return { kind: 'generic' };
}

/** The name to show for `nick`: the profile's display name when set, else the nick itself. */
export function shownName(profile, nick) {
  return (profile && profile.displayName) || String(nick ?? '');
}

/**
 * Presence for the profile card: 'dnd' (yourself; others' pause is a separate
 * card row from GET /v1/people `paused`), 'offline',
 * 'away', or 'online'.
 */
export function presenceOf({ offline = false, away = false, dnd = false } = {}) {
  if (dnd) return 'dnd';
  if (offline) return 'offline';
  if (away) return 'away';
  return 'online';
}

export const PRESENCE_LABEL = Object.freeze({
  online: 'Active',
  away: 'Away',
  offline: 'Offline',
  dnd: 'Notifications paused',
});

/** Time zones for the select: Intl's list (with UTC), else the fallback; `current` is always included. */
export function timezoneList(intl = globalThis.Intl, current = '') {
  let list = null;
  try {
    const got = intl && typeof intl.supportedValuesOf === 'function' ? intl.supportedValuesOf('timeZone') : null;
    if (Array.isArray(got) && got.length) list = got.filter(validTimezone);
  } catch {
    list = null;
  }
  const out = new Set(list && list.length ? list : FALLBACK_TIMEZONES);
  out.add('UTC');
  if (current && validTimezone(current)) out.add(current);
  return [...out].sort((a, b) => (a === 'UTC' ? -1 : b === 'UTC' ? 1 : a < b ? -1 : a > b ? 1 : 0));
}

/** This browser's time zone, or '' when unknown or not an IANA-shaped name. */
export function browserTimezone(intl = globalThis.Intl) {
  try {
    const tz = intl.DateTimeFormat().resolvedOptions().timeZone;
    return validTimezone(tz) ? tz : '';
  } catch {
    return '';
  }
}

/** Local time of day in `tz` ("3:04 PM"), or '' for an unknown zone. */
export function localTimeIn(tz, nowMs, intl = globalThis.Intl) {
  if (!validTimezone(tz)) return '';
  try {
    return new intl.DateTimeFormat(undefined, { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(nowMs));
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------- the store

/**
 * createProfiles({api, createObjectURL, revokeObjectURL, onChange, now, log, away})
 *
 *   refresh()                       GET /v1/profiles (shared while in flight)
 *   ensureLoaded()                  refresh once (and again after a failure, rate limited)
 *   available                       true once listed; false after a 404 (older sidecar); null before
 *   get(name) / status(name)        normalized profile / live status, or null
 *   name(nick)                      display name or the nick
 *   isApp(name)                     true for an integration's bot account
 *   avatarUrl(name)                 blob URL or null (starts loading)
 *   save(fields)                    PUT /v1/profile (validated), -> {ok, profile?, error?}
 *   setStatus({emoji, text, expiry, away}) / clearStatus()
 *   uploadAvatar(file) / removeAvatar()
 *   reset()                         sign-out: forget everything, revoke every URL
 *   rev                             bumps on every change (render signatures)
 *
 * `away` = {get() -> {away, message}, set(message|null)}: "Also show me as
 * away" sets the IRC away message; clearing the status (or it expiring)
 * clears that away again, unless it was changed in the meantime.
 */
export function createProfiles({
  api,
  createObjectURL,
  revokeObjectURL,
  onChange = () => {},
  now = () => Date.now(),
  log = () => {},
  away = null,
  self = () => null,
}) {
  let byKey = new Map(); // casefold(account) -> profile
  let available = null;
  let loading = null;
  let failedAt = null;
  let generation = 0;
  let rev = 0;
  let awaySet = null; // the away message our status set, until cleared
  let written = null; // writes that landed while a list was in flight
  // Avatars: casefold(account) -> {id, url|null, loading, failed}
  const avatars = new Map();

  let shownSig = '';
  /** What is on screen, so an unchanged poll does not redraw every list. */
  const sigNow = () => JSON.stringify([available, [...byKey].map(([k, p]) => [k, p, liveStatus(p, now())])]);
  const changed = () => {
    shownSig = sigNow();
    rev += 1;
    onChange();
  };

  function dropAvatar(key) {
    const a = avatars.get(key);
    if (!a) return;
    if (a.url) revokeObjectURL(a.url);
    avatars.delete(key);
  }

  /** Revoke avatars whose id changed or went away. */
  function syncAvatars() {
    for (const [key, a] of [...avatars]) {
      const p = byKey.get(key);
      if (!p || p.avatarId !== a.id) dropAvatar(key);
    }
  }

  function store(p) {
    const n = normalizeProfile(p);
    if (!n) return null;
    byKey.set(casefold(n.account), n);
    syncAvatars();
    return n;
  }

  function selfKey() {
    const s = self();
    return s ? casefold(s) : null;
  }

  /** Our status went away (cleared, or expired): drop the away it set, if still ours. */
  function releaseAway() {
    if (awaySet === null || !away) return;
    const msg = awaySet;
    awaySet = null;
    const cur = away.get();
    if (cur && cur.away && cur.message === msg) away.set(null);
  }

  function checkOwnStatus() {
    const key = selfKey();
    if (awaySet !== null && key && !liveStatus(byKey.get(key) || null, now())) releaseAway();
  }

  async function refresh() {
    if (loading) return loading;
    const gen = generation;
    const during = (written = new Map());
    loading = (async () => {
      try {
        const data = await api.profiles();
        if (gen !== generation) return;
        const next = new Map();
        for (const raw of data?.profiles || []) {
          const n = normalizeProfile(raw);
          if (n) next.set(casefold(n.account), n);
        }
        for (const [key, n] of during) next.set(key, n); // newer than this list
        byKey = next;
        available = true;
        failedAt = null;
        syncAvatars();
        checkOwnStatus();
      } catch (e) {
        if (gen !== generation) return;
        failedAt = now();
        if (e && e.status === 404) available = false;
        else log('api profiles failed', e && e.status);
      } finally {
        if (gen === generation) {
          loading = null;
          written = null;
          if (sigNow() !== shownSig) changed();
        }
      }
    })();
    return loading;
  }

  function loadAvatar(key, account, id) {
    const gen = generation;
    const entry = { id, url: null, loading: true, failed: false };
    avatars.set(key, entry);
    Promise.resolve()
      .then(() => api.avatarBlob(account, id))
      .then(
        (blob) => {
          if (gen !== generation || avatars.get(key) !== entry) return;
          entry.url = createObjectURL(blob);
          entry.loading = false;
          changed();
        },
        () => {
          if (gen !== generation || avatars.get(key) !== entry) return;
          entry.loading = false;
          entry.failed = true;
          changed();
        },
      );
  }

  /** Run a write; store the returned profile. -> {ok, profile} | {ok: false, error, status} */
  async function write(fn) {
    if (available === false) return { ok: false, error: PROFILE_ERRORS.unavailable, status: 404 };
    const gen = generation;
    try {
      const p = await fn();
      if (gen !== generation) return { ok: false, error: 'Signed out.', status: 401 };
      const n = store(p);
      if (n && written) written.set(casefold(n.account), n);
      changed();
      return { ok: true, profile: n };
    } catch (e) {
      return { ok: false, error: e?.status === 404 ? PROFILE_ERRORS.unavailable : errorText(e), status: e?.status ?? 0, cause: e };
    }
  }

  const api_ = {
    get rev() {
      return rev;
    },
    get available() {
      return available;
    },
    get loaded() {
      return available === true;
    },
    refresh,
    ensureLoaded() {
      if (loading || available === true) return;
      if (failedAt !== null && now() - failedAt < LIST_RETRY_MS) return;
      refresh();
    },
    get(name) {
      if (!name) return null;
      return byKey.get(casefold(name)) || null;
    },
    status(name) {
      return liveStatus(api_.get(name), now());
    },
    name(nick) {
      return shownName(api_.get(nick), nick);
    },
    /** Whether `name` is an integration's bot account (an outside tool). */
    isApp(name) {
      return isIntegration(api_.get(name));
    },
    avatarUrl(name) {
      const p = api_.get(name);
      if (!p || !p.avatarId) return null;
      const key = casefold(p.account);
      const a = avatars.get(key);
      if (a && a.id === p.avatarId) return a.url;
      if (a) dropAvatar(key);
      loadAvatar(key, p.account, p.avatarId);
      return null;
    },
    avatarFailed(name) {
      const p = api_.get(name);
      const a = p ? avatars.get(casefold(p.account)) : null;
      return Boolean(a && a.failed && a.id === p.avatarId);
    },
    /** Retry avatars that failed to load (the next avatarUrl() fetches again). */
    retryAvatars() {
      for (const [key, a] of [...avatars]) if (a.failed) avatars.delete(key);
    },

    /** PUT /v1/profile with validated fields. */
    async save(form) {
      const v = validateProfile(form);
      if (!v.ok) return { ok: false, error: v.error, field: v.field };
      return write(() => api.putProfile(v.fields));
    },

    /**
     * PUT /v1/profile/status. `expiry` is a STATUS_EXPIRY id, or 'keep'
     * with `expiresAt` (ms) to keep the current expiry; `away` also sets
     * the IRC away message to the status text (or "Away").
     */
    async setStatus({ emoji = '', text = '', expiry = 'never', expiresAt = null, away: setAway = false } = {}) {
      const v = validateStatus({ emoji, text });
      if (!v.ok) return { ok: false, error: v.error };
      const t = now();
      // 'keep': the current expiry (ms), while it is still in the future.
      const kept = Number.isFinite(expiresAt) && expiresAt > t ? new Date(expiresAt).toISOString() : null;
      const body = { emoji: v.status.emoji, text: v.status.text, expires_at: expiry === 'keep' ? kept : expiryAt(expiry, t) };
      const res = await write(() => api.putStatus(body));
      if (res.ok && away) {
        if (setAway) {
          const msg = v.status.text || 'Away';
          away.set(msg);
          awaySet = msg;
        } else {
          releaseAway(); // a new status without away drops an away the old one set
        }
      }
      return res;
    },

    /** DELETE /v1/profile/status; also clears an away the status set. */
    async clearStatus() {
      const res = await write(() => api.deleteStatus());
      if (res.ok) releaseAway();
      return res;
    },

    async uploadAvatar(file) {
      const err = avatarFileError(file);
      if (err) return { ok: false, error: err };
      return write(() => api.putAvatar(file));
    },

    removeAvatar: () => write(() => api.deleteAvatar()),

    /** The away message our status set (null when none). */
    get awaySetByStatus() {
      return awaySet;
    },

    /** Drop expired statuses on screen (and the away they set). Returns whether anything changed. */
    sweep() {
      const t = now();
      let any = false;
      for (const p of byKey.values()) {
        if (p.statusExpiresAt !== null && p.statusExpiresAt <= t) {
          p.statusEmoji = '';
          p.statusText = '';
          p.statusExpiresAt = null;
          any = true;
        }
      }
      checkOwnStatus();
      if (any) changed();
      return any;
    },

    /** Sign-out: forget profiles and revoke every avatar URL. */
    reset() {
      generation += 1;
      for (const key of [...avatars.keys()]) dropAvatar(key);
      byKey = new Map();
      available = null;
      loading = null;
      written = null;
      failedAt = null;
      awaySet = null;
      changed();
    },

    get avatarCount() {
      let n = 0;
      for (const a of avatars.values()) if (a.url) n += 1;
      return n;
    },
  };
  return api_;
}
