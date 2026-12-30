// Profiles: field rules, status parsing and expiry, display helpers, and the
// store driving the real API client against the fake sidecar (avatars as
// blob URLs revoked on replacement and sign-out, the status-set away).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, createApi } from '../public/js/core/api.js';
import {
  avatarFileError,
  browserTimezone,
  createProfiles,
  customStatusName,
  expiryAt,
  FALLBACK_TIMEZONES,
  LIST_RETRY_MS,
  localTimeIn,
  MAX_AVATAR_BYTES,
  normalizeProfile,
  isIntegration,
  parseStatusArgs,
  presenceOf,
  PROFILE_ERRORS,
  shownName,
  STATUS_EXPIRY,
  statusEmojiFromWord,
  statusGlyph,
  statusTitle,
  timezoneList,
  untilText,
  validateProfile,
  validateStatus,
  validStatusEmoji,
  validTimezone,
  liveStatus,
} from '../public/js/core/profiles.js';
import { createFakeSidecar, flush } from './helpers/fake-sidecar.mjs';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1]);
const T0 = Date.parse('2026-12-29T15:00:00.000Z');

// ---------------------------------------------------------------- field rules

test('time zones: the sidecar IANA shape', () => {
  for (const ok of ['UTC', 'America/Chicago', 'America/Argentina/Buenos_Aires', 'Etc/GMT+5', 'Asia/Ho_Chi_Minh']) assert.ok(validTimezone(ok), ok);
  for (const bad of ['', 'utc', 'America//Chicago', 'A/B/C/D', 'America/chicago', 'Europe/Paris ', 'X'.repeat(65), null, `A/${'b'.repeat(30)}`]) {
    assert.equal(validTimezone(bad), false, String(bad));
  }
});

test('validateProfile trims, enforces limits, refuses control characters', () => {
  assert.deepEqual(validateProfile({ displayName: '  Alice  ', title: ' SRE ', bio: ' line one\r\nline two ', timezone: 'UTC' }), {
    ok: true,
    fields: { display_name: 'Alice', title: 'SRE', bio: 'line one\nline two', timezone: 'UTC' },
  });
  assert.deepEqual(validateProfile(), { ok: true, fields: { display_name: '', title: '', bio: '', timezone: '' } });
  assert.deepEqual(validateProfile({ displayName: null, title: undefined }).ok, true);
  const err = (f) => validateProfile(f);
  assert.equal(err({ displayName: 'x'.repeat(65) }).error, PROFILE_ERRORS.displayName);
  assert.equal(err({ displayName: '😀'.repeat(64) }).ok, true, 'characters, not UTF-16 units');
  assert.equal(err({ displayName: 'a‮b' }).error, PROFILE_ERRORS.control);
  assert.equal(err({ displayName: 'a\nb' }).field, 'display_name');
  assert.equal(err({ title: 'x'.repeat(81) }).error, PROFILE_ERRORS.title);
  assert.equal(err({ title: 'a\tb' }).field, 'title');
  assert.equal(err({ bio: 'x'.repeat(281) }).error, PROFILE_ERRORS.bio);
  assert.equal(err({ bio: 'a\u0007b' }).field, 'bio');
  assert.equal(err({ timezone: 'Mars/Base' }).ok, true, 'shape only');
  assert.equal(err({ timezone: 'not a zone' }).error, PROFILE_ERRORS.timezone);
});

test('avatar files: PNG, JPEG, WebP up to 2 MiB', () => {
  assert.equal(avatarFileError({ type: 'image/png', size: 10 }), null);
  assert.equal(avatarFileError({ type: 'IMAGE/JPEG', size: MAX_AVATAR_BYTES }), null);
  assert.equal(avatarFileError({ type: 'image/webp', size: 1 }), null);
  assert.equal(avatarFileError({ type: 'image/gif', size: 1 }), PROFILE_ERRORS.avatarType);
  assert.equal(avatarFileError({ type: 'image/svg+xml', size: 1 }), PROFILE_ERRORS.avatarType);
  assert.equal(avatarFileError({ size: 1 }), PROFILE_ERRORS.avatarType);
  assert.equal(avatarFileError(null), PROFILE_ERRORS.avatarType);
  assert.equal(avatarFileError({ type: 'image/png', size: MAX_AVATAR_BYTES + 1 }), PROFILE_ERRORS.avatarSize);
  assert.equal(avatarFileError({ type: 'image/png', size: 0 }), PROFILE_ERRORS.avatarSize);
});

// ---------------------------------------------------------------- status values

test('status emoji: Unicode emoji or :custom:, at most 32 bytes', () => {
  for (const ok of ['🌴', '👍🏽', '👩‍💻', '🇺🇸', '1️⃣', '#⃣', '❤️', ':party_parrot:', '🏴󠁧󠁢󠁳󠁣󠁴󠁿']) assert.ok(validStatusEmoji(ok), ok);
  for (const bad of ['', 'a', ':A:', ':x:', '::', 'hi🌴', '🌴 ', '1', null, '👍'.repeat(9)]) assert.equal(validStatusEmoji(bad), false, String(bad));
  assert.equal(customStatusName(':party_parrot:'), 'party_parrot');
  assert.equal(customStatusName('🌴'), null);
  assert.equal(customStatusName(null), null);
});

test('statusEmojiFromWord: emoji, built-in shortcodes, custom names', () => {
  assert.equal(statusEmojiFromWord('🌴'), '🌴');
  assert.equal(statusEmojiFromWord(':palm_tree:'), '🌴');
  assert.equal(statusEmojiFromWord(':PALM_TREE:'), '🌴');
  assert.equal(statusEmojiFromWord(':party_parrot:'), ':party_parrot:');
  assert.equal(statusEmojiFromWord(':+1:'), '👍');
  assert.equal(statusEmojiFromWord(':+zz:'), null, 'not a built-in, not a custom name');
  assert.equal(statusEmojiFromWord('lunch'), null);
  assert.equal(statusEmojiFromWord(undefined), null);
});

test('validateStatus and parseStatusArgs', () => {
  assert.deepEqual(validateStatus({ emoji: ' 🌴 ', text: ' Out ' }), { ok: true, status: { emoji: '🌴', text: 'Out' } });
  assert.deepEqual(validateStatus({ text: 'x' }), { ok: true, status: { emoji: '', text: 'x' } });
  assert.equal(validateStatus().error, PROFILE_ERRORS.statusEmpty);
  assert.equal(validateStatus({ emoji: 'nope' }).error, PROFILE_ERRORS.statusEmoji);
  assert.equal(validateStatus({ text: 'x'.repeat(121) }).error, PROFILE_ERRORS.statusText);
  assert.equal(validateStatus({ text: 'a\u0001' }).error, PROFILE_ERRORS.control);
  assert.equal(validateStatus({ emoji: null, text: null }).error, PROFILE_ERRORS.statusEmpty);

  assert.deepEqual(parseStatusArgs(''), { open: true });
  assert.deepEqual(parseStatusArgs(undefined), { open: true });
  assert.deepEqual(parseStatusArgs('  Clear '), { clear: true });
  assert.deepEqual(parseStatusArgs(':palm_tree: Out sick'), { set: { emoji: '🌴', text: 'Out sick' } });
  assert.deepEqual(parseStatusArgs('🍕'), { set: { emoji: '🍕', text: '' } });
  assert.deepEqual(parseStatusArgs('in a meeting'), { set: { emoji: '', text: 'in a meeting' } });
  assert.deepEqual(parseStatusArgs('clear the decks'), { set: { emoji: '', text: 'clear the decks' } });
  assert.equal(parseStatusArgs(`🌴 ${'x'.repeat(121)}`).error, PROFILE_ERRORS.statusText);
});

test('expiryAt: fixed spans, end of today, never', () => {
  assert.deepEqual(STATUS_EXPIRY.map((c) => c.id), ['30m', '1h', '4h', 'today', 'never']);
  assert.equal(expiryAt('30m', T0), '2026-12-29T15:30:00.000Z');
  assert.equal(expiryAt('1h', T0), '2026-12-29T16:00:00.000Z');
  assert.equal(expiryAt('4h', T0), '2026-12-29T19:00:00.000Z');
  assert.equal(expiryAt('never', T0), null);
  assert.equal(expiryAt('bogus', T0), null);
  const today = new Date(Date.parse(expiryAt('today', T0)));
  const local = new Date(T0);
  assert.equal(today.getDate(), local.getDate());
  assert.equal(today.getHours(), 23);
  assert.equal(today.getMinutes(), 59);
  // In the last second of the day: an hour from now instead.
  const late = new Date(T0);
  late.setHours(23, 59, 59, 500);
  assert.equal(expiryAt('today', late.getTime()), new Date(late.getTime() + 3_600_000).toISOString());
});

// ---------------------------------------------------------------- reading profiles

const RAW = {
  account: 'alice',
  display_name: ' Alice Liddell ',
  title: 'SRE',
  bio: 'On call.\nPing me.',
  timezone: 'America/Chicago',
  avatar_id: '3f9c0a7d1e2b4c5d6e7f8091a2b3c4d5',
  status_emoji: ':party_parrot:',
  status_text: 'Launch day',
  status_expires_at: '2026-12-29T23:00:00.000Z',
};

test('normalizeProfile, liveStatus, shownName', () => {
  const p = normalizeProfile(RAW);
  assert.deepEqual(p, {
    account: 'alice',
    displayName: 'Alice Liddell',
    title: 'SRE',
    bio: 'On call.\nPing me.',
    timezone: 'America/Chicago',
    avatarId: RAW.avatar_id,
    statusEmoji: ':party_parrot:',
    statusText: 'Launch day',
    statusExpiresAt: Date.parse('2026-12-29T23:00:00.000Z'),
    integration: false,
  });
  for (const bad of [null, 'x', {}, { account: '' }, { account: 7 }]) assert.equal(normalizeProfile(bad), null);
  // Integration bot accounts: only a literal `true` counts.
  assert.equal(normalizeProfile({ account: 'deploy-bot', integration: true }).integration, true);
  for (const v of [undefined, false, 'true', 1, null]) {
    assert.equal(normalizeProfile({ account: 'deploy-bot', integration: v }).integration, false, String(v));
  }
  assert.equal(isIntegration(normalizeProfile({ account: 'deploy-bot', integration: true })), true);
  assert.equal(isIntegration(p), false);
  assert.equal(isIntegration(null), false);
  const odd = normalizeProfile({ account: 'bob', display_name: 5, timezone: 'nope', avatar_id: '../x', status_expires_at: 'soon' });
  assert.deepEqual(
    [odd.displayName, odd.timezone, odd.avatarId, odd.statusExpiresAt, odd.bio],
    ['', '', null, null, ''],
  );
  assert.deepEqual(liveStatus(p, T0), { emoji: ':party_parrot:', text: 'Launch day', expiresAt: p.statusExpiresAt });
  assert.equal(liveStatus(p, p.statusExpiresAt), null, 'expired exactly at the time');
  assert.equal(liveStatus(null, T0), null);
  assert.equal(liveStatus(odd, T0), null);
  assert.deepEqual(liveStatus({ ...odd, statusText: 'x' }, T0), { emoji: '', text: 'x', expiresAt: null });
  assert.equal(shownName(p, 'alice'), 'Alice Liddell');
  assert.equal(shownName(odd, 'bob'), 'bob');
  assert.equal(shownName(null, 'carol'), 'carol');
  assert.equal(shownName(null, undefined), '');
});

test('untilText, statusTitle, statusGlyph, presenceOf', () => {
  const fmt = (ms) => `T${new Date(ms).getHours()}`;
  const base = new Date(2026, 11, 29, 10, 0, 0).getTime();
  const later = new Date(2026, 11, 29, 17, 0, 0).getTime();
  const tomorrow = new Date(2026, 11, 30, 9, 0, 0).getTime();
  const nextWeek = new Date(2027, 0, 5, 9, 0, 0).getTime();
  assert.equal(untilText(null, base, fmt), '');
  assert.equal(untilText(undefined, base, fmt), '');
  assert.equal(untilText(later, base, fmt), 'Until T17');
  assert.equal(untilText(tomorrow, base, fmt), 'Until tomorrow T9');
  assert.match(untilText(nextWeek, base, fmt), /^Until \S/);
  assert.equal(statusTitle(null, base, fmt), '');
  assert.equal(statusTitle({ emoji: '🌴', text: 'Out', expiresAt: later }, base, fmt), 'Out · Until T17');
  assert.equal(statusTitle({ emoji: '🌴', text: '', expiresAt: null }, base, fmt), '🌴');
  assert.equal(statusTitle({ emoji: '', text: '', expiresAt: null }, base, fmt), 'Status');
  assert.deepEqual(statusGlyph({ emoji: ':party_parrot:' }), { kind: 'custom', name: 'party_parrot' });
  assert.deepEqual(statusGlyph({ emoji: '🌴' }), { kind: 'unicode', text: '🌴' });
  assert.deepEqual(statusGlyph({ emoji: '', text: 'x' }), { kind: 'generic' });
  assert.deepEqual(statusGlyph(null), { kind: 'generic' });
  assert.equal(presenceOf(), 'online');
  assert.equal(presenceOf({ away: true }), 'away');
  assert.equal(presenceOf({ offline: true, away: true }), 'offline');
  assert.equal(presenceOf({ dnd: true, offline: true }), 'dnd');
});

test('timezoneList, browserTimezone, localTimeIn', () => {
  const fake = { supportedValuesOf: (k) => (k === 'timeZone' ? ['Europe/Paris', 'America/Chicago', 'bogus zone'] : []) };
  assert.deepEqual(timezoneList(fake), ['UTC', 'America/Chicago', 'Europe/Paris']);
  assert.deepEqual(timezoneList(fake, 'Asia/Tokyo'), ['UTC', 'America/Chicago', 'Asia/Tokyo', 'Europe/Paris']);
  assert.deepEqual(timezoneList(fake, 'not valid'), ['UTC', 'America/Chicago', 'Europe/Paris']);
  // No supportedValuesOf, an empty list, or one that throws: the fallback.
  const fallback = timezoneList({});
  assert.ok(fallback.length >= FALLBACK_TIMEZONES.length - 1);
  assert.equal(fallback[0], 'UTC');
  assert.ok(fallback.includes('America/Chicago'));
  assert.deepEqual(timezoneList({ supportedValuesOf: () => [] }), fallback);
  assert.deepEqual(timezoneList({ supportedValuesOf: () => { throw new RangeError('x'); } }), fallback);
  assert.deepEqual(timezoneList(null), fallback);
  assert.ok(timezoneList().includes('UTC'), 'the real Intl');

  assert.equal(browserTimezone({ DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: 'Europe/Paris' }) }) }), 'Europe/Paris');
  assert.equal(browserTimezone({ DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: 'weird' }) }) }), '');
  assert.equal(browserTimezone({}), '');
  assert.equal(typeof browserTimezone(), 'string');

  assert.match(localTimeIn('UTC', T0), /3:00|15:00/);
  assert.equal(localTimeIn('Mars/Base', T0), '', 'shape-valid but unknown zone');
  assert.equal(localTimeIn('', T0), '');
});

// ---------------------------------------------------------------- the store

function setup({ account = 'alice', now = () => T0 } = {}) {
  const sc = createFakeSidecar();
  sc.profileNow = now;
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch, setTimeout: (fn) => setTimeout(fn, 0) });
  api.setCredentials(account, { alice: 'pw', bob: 'pw2', carol: 'pw3' }[account]);
  const urls = [];
  const revoked = [];
  let urlSeq = 0;
  const awayState = { away: false, message: '' };
  const awayCalls = [];
  let changes = 0;
  const logs = [];
  const profiles = createProfiles({
    api,
    createObjectURL: () => {
      const u = `blob:test/${++urlSeq}`;
      urls.push(u);
      return u;
    },
    revokeObjectURL: (u) => revoked.push(u),
    onChange: () => {
      changes += 1;
    },
    now,
    log: (...a) => logs.push(a),
    self: () => account,
    away: {
      get: () => ({ ...awayState }),
      set: (m) => {
        awayCalls.push(m);
        awayState.away = m !== null;
        awayState.message = m || '';
      },
    },
  });
  return { sc, api, profiles, urls, revoked, awayState, awayCalls, logs, changes: () => changes };
}

const file = (bytes, type = 'image/png', name = 'me.png') => new File([bytes], name, { type });

test('store: refresh lists profiles; names, statuses, and lookups by nick', async () => {
  const t = setup();
  t.sc.setProfile('bob', { display_name: 'Robert', status_emoji: '🌴', status_text: 'Out', status_expires_at: '2026-12-29T16:00:00.000Z' });
  assert.equal(t.profiles.available, null);
  assert.equal(t.profiles.loaded, false);
  assert.equal(t.profiles.get('bob'), null);
  assert.equal(t.profiles.name('bob'), 'bob');
  await t.profiles.refresh();
  assert.equal(t.profiles.available, true);
  assert.equal(t.profiles.loaded, true);
  assert.equal(t.profiles.name('BOB'), 'Robert', 'casefolded lookup');
  assert.equal(t.profiles.name('alice'), 'alice', 'no display name: the nick');
  assert.equal(t.profiles.name('nobody'), 'nobody');
  assert.equal(t.profiles.get(''), null);
  assert.deepEqual(t.profiles.status('bob'), { emoji: '🌴', text: 'Out', expiresAt: Date.parse('2026-12-29T16:00:00.000Z') });
  assert.equal(t.profiles.status('alice'), null);
  assert.ok(t.profiles.rev > 0);
  assert.ok(t.changes() > 0);
  // Concurrent refreshes share one request.
  const before = t.sc.callsTo('GET', '/v1/profiles').length;
  await Promise.all([t.profiles.refresh(), t.profiles.refresh()]);
  assert.equal(t.sc.callsTo('GET', '/v1/profiles').length, before + 1);
  // ensureLoaded does nothing once loaded.
  t.profiles.ensureLoaded();
  await flush();
  assert.equal(t.sc.callsTo('GET', '/v1/profiles').length, before + 1);
});

test('store: an expired status is hidden client-side; sweep drops it', async () => {
  let now = T0;
  const t = setup({ now: () => now });
  t.sc.setProfile('bob', { status_text: 'Out', status_expires_at: '2026-12-29T15:30:00.000Z' });
  await t.profiles.refresh();
  assert.equal(t.profiles.status('bob').text, 'Out');
  now = T0 + 31 * 60_000;
  assert.equal(t.profiles.status('bob'), null, 'hidden before any refresh');
  const rev = t.profiles.rev;
  assert.equal(t.profiles.sweep(), true);
  assert.ok(t.profiles.rev > rev);
  assert.equal(t.profiles.sweep(), false);
  assert.equal(t.profiles.get('bob').statusText, '');
});

test('store: an older sidecar (404) keeps nicks; writes say profiles are unavailable', async () => {
  const t = setup();
  t.sc.on('GET', '/v1/profiles', () => ({ status: 404, body: { error: 'not found' } }));
  await t.profiles.refresh();
  assert.equal(t.profiles.available, false);
  assert.equal(t.profiles.loaded, false);
  assert.equal(t.profiles.name('bob'), 'bob');
  const res = await t.profiles.save({ displayName: 'A' });
  assert.deepEqual([res.ok, res.error, res.status], [false, PROFILE_ERRORS.unavailable, 404]);
  assert.equal(t.sc.callsTo('PUT', '/v1/profile').length, 0);
});

test('store: a failed list is logged and retried at most every LIST_RETRY_MS', async () => {
  let now = T0;
  const t = setup({ now: () => now });
  let fail = true;
  t.sc.on('GET', '/v1/profiles', () => (fail ? { status: 500, body: { error: 'boom' } } : { profiles: [] }));
  await t.profiles.refresh();
  assert.equal(t.profiles.available, null);
  assert.equal(t.logs.length, 1);
  t.profiles.ensureLoaded();
  await flush();
  assert.equal(t.sc.callsTo('GET', '/v1/profiles').length, 1, 'rate limited');
  now += LIST_RETRY_MS;
  fail = false;
  t.profiles.ensureLoaded();
  await flush();
  assert.equal(t.sc.callsTo('GET', '/v1/profiles').length, 2);
  assert.equal(t.profiles.available, true);
});

test('store: save validates, writes only the caller, and updates the list', async () => {
  const t = setup();
  await t.profiles.refresh();
  const bad = await t.profiles.save({ displayName: 'x'.repeat(65) });
  assert.deepEqual([bad.ok, bad.field], [false, 'display_name']);
  const res = await t.profiles.save({ displayName: ' Alice ', title: 'SRE', bio: 'hi', timezone: 'America/Chicago' });
  assert.equal(res.ok, true);
  assert.equal(res.profile.displayName, 'Alice');
  assert.equal(t.profiles.name('alice'), 'Alice');
  const call = t.sc.callsTo('PUT', '/v1/profile').at(-1);
  assert.deepEqual(call.body, { display_name: 'Alice', title: 'SRE', bio: 'hi', timezone: 'America/Chicago' });
  // A server refusal comes back as readable text.
  t.sc.on('PUT', '/v1/profile', () => ({ status: 400, body: { error: 'bio must be at most 280 characters' } }));
  const refused = await t.profiles.save({ bio: 'x' });
  assert.deepEqual([refused.ok, refused.error, refused.status], [false, 'bio must be at most 280 characters', 400]);
  // Unreachable.
  t.sc.down = true;
  const down = await t.profiles.save({ bio: 'x' });
  assert.equal(down.status, 0);
});

test('store: avatars are blob URLs keyed by avatar_id, revoked on replace, remove, and reset', async () => {
  const t = setup();
  await t.profiles.refresh();
  assert.equal(t.profiles.avatarUrl('alice'), null, 'no avatar');
  assert.equal(t.profiles.avatarUrl('nobody'), null);
  assert.equal((await t.profiles.uploadAvatar(file(GIF, 'image/gif'))).error, PROFILE_ERRORS.avatarType);
  const up = await t.profiles.uploadAvatar(file(PNG));
  assert.equal(up.ok, true);
  const id1 = up.profile.avatarId;
  assert.match(id1, /^[0-9a-f]{32}$/);
  const form = t.sc.callsTo('PUT', '/v1/profile/avatar').at(-1);
  assert.ok(form.body instanceof FormData);
  assert.equal(form.headers['content-type'], undefined, 'fetch sets the multipart boundary');
  assert.equal(t.profiles.avatarUrl('alice'), null, 'loading');
  await flush();
  const u1 = t.profiles.avatarUrl('alice');
  assert.equal(u1, 'blob:test/1');
  assert.equal(t.profiles.avatarCount, 1);
  const get = t.sc.callsTo('GET', '/v1/profiles/alice/avatar').at(-1);
  assert.equal(get.query.get('v'), id1);
  assert.match(get.headers.authorization, /^Bearer /);
  // Another tab replaces it: the next list revokes the old URL.
  t.sc.setProfile('alice', { avatar_id: t.sc.newAvatarId() });
  await t.profiles.refresh();
  assert.deepEqual(t.revoked, [u1]);
  assert.equal(t.profiles.avatarUrl('alice'), null);
  await flush();
  const u2 = t.profiles.avatarUrl('alice');
  assert.equal(u2, 'blob:test/2');
  // Removing it revokes at once.
  const rm = await t.profiles.removeAvatar();
  assert.equal(rm.profile.avatarId, null);
  assert.deepEqual(t.revoked, [u1, u2]);
  assert.equal(t.profiles.avatarUrl('alice'), null);
  // Upload again, then sign out: every URL is revoked.
  await t.profiles.uploadAvatar(file(PNG));
  t.profiles.avatarUrl('alice');
  await flush();
  assert.equal(t.profiles.avatarCount, 1);
  t.profiles.reset();
  assert.equal(t.revoked.length, 3);
  assert.equal(t.profiles.avatarCount, 0);
  assert.equal(t.profiles.get('alice'), null);
  assert.equal(t.profiles.available, null);
});

test('store: a failed avatar is remembered until retried; stale loads are dropped', async () => {
  const t = setup();
  t.sc.setProfile('bob', { avatar_id: t.sc.newAvatarId() }); // no bytes: 404
  await t.profiles.refresh();
  assert.equal(t.profiles.avatarUrl('bob'), null);
  await flush();
  assert.equal(t.profiles.avatarFailed('bob'), true);
  assert.equal(t.profiles.avatarFailed('carol'), false);
  assert.equal(t.profiles.avatarUrl('bob'), null);
  assert.equal(t.sc.callsTo('GET', '/v1/profiles/bob/avatar').length, 1, 'not refetched while failed');
  t.profiles.retryAvatars();
  t.profiles.avatarUrl('bob');
  await flush();
  assert.equal(t.sc.callsTo('GET', '/v1/profiles/bob/avatar').length, 2);

  // A load that finishes after sign-out creates no URL.
  t.sc.setProfile('bob', { avatar_id: t.sc.newAvatarId(), bytes: PNG, mime: 'image/png' });
  await t.profiles.refresh();
  t.profiles.avatarUrl('bob');
  t.profiles.reset();
  await flush();
  assert.equal(t.urls.length, 0);
  // A load whose avatar changed meanwhile is dropped too.
  await t.profiles.refresh();
  t.profiles.avatarUrl('bob');
  t.sc.setProfile('bob', { avatar_id: t.sc.newAvatarId() });
  await t.profiles.refresh();
  await flush();
  assert.equal(t.urls.length, 0);
  // And a failure after the avatar changed is ignored.
  t.sc.on('GET', '/v1/profiles/([^/]+)/avatar', () => ({ status: 500, body: { error: 'x' } }));
  t.profiles.avatarUrl('bob');
  t.sc.setProfile('bob', { avatar_id: t.sc.newAvatarId() });
  await t.profiles.refresh();
  await flush();
  assert.equal(t.profiles.avatarFailed('bob'), false);
});

test('store: a refresh in flight at sign-out is dropped', async () => {
  const t = setup();
  let release;
  t.sc.on('GET', '/v1/profiles', () => new Promise((r) => (release = () => r({ profiles: [{ account: 'alice', display_name: 'Old' }] }))));
  const p = t.profiles.refresh();
  await flush();
  t.profiles.reset();
  release();
  await p;
  assert.equal(t.profiles.get('alice'), null);
  // A write answered after sign-out is not stored.
  let releaseW;
  t.sc.on('PUT', '/v1/profile', () => new Promise((r) => (releaseW = () => r({ account: 'alice', display_name: 'Late' }))));
  const w = t.profiles.save({ displayName: 'Late' });
  await flush();
  t.profiles.reset();
  releaseW();
  const res = await w;
  assert.equal(res.ok, false);
  assert.equal(t.profiles.get('alice'), null);
});

test('store: setStatus sends expiry; "also away" sets AWAY and clearing the status clears it', async () => {
  const t = setup();
  await t.profiles.refresh();
  assert.equal((await t.profiles.setStatus({})).error, PROFILE_ERRORS.statusEmpty);
  const r1 = await t.profiles.setStatus({ emoji: '🌴', text: 'Out sick', expiry: '1h', away: true });
  assert.equal(r1.ok, true);
  assert.deepEqual(t.sc.callsTo('PUT', '/v1/profile/status').at(-1).body, { emoji: '🌴', text: 'Out sick', expires_at: '2026-12-29T16:00:00.000Z' });
  assert.deepEqual(t.awayCalls, ['Out sick']);
  assert.equal(t.profiles.awaySetByStatus, 'Out sick');
  assert.equal(t.profiles.status('alice').text, 'Out sick');
  const r2 = await t.profiles.clearStatus();
  assert.equal(r2.ok, true);
  assert.equal(t.profiles.status('alice'), null);
  assert.deepEqual(t.awayCalls, ['Out sick', null]);
  assert.equal(t.profiles.awaySetByStatus, null);

  // Emoji only with away: "Away"; a new status without away drops it.
  await t.profiles.setStatus({ emoji: '🍕', away: true });
  assert.deepEqual(t.awayCalls.at(-1), 'Away');
  await t.profiles.setStatus({ text: 'back', expiry: 'never' });
  assert.equal(t.sc.callsTo('PUT', '/v1/profile/status').at(-1).body.expires_at, null);
  assert.deepEqual(t.awayCalls.at(-1), null);

  // An away changed by hand since is left alone.
  await t.profiles.setStatus({ text: 'lunch', away: true });
  t.awayState.message = 'something else';
  await t.profiles.clearStatus();
  assert.deepEqual(t.awayCalls.at(-1), 'lunch', 'no AWAY sent');
  // Clearing with nothing set sends nothing.
  const n = t.awayCalls.length;
  await t.profiles.clearStatus();
  assert.equal(t.awayCalls.length, n);
});

test('store: keep the current expiry; refuse an expired one', async () => {
  const t = setup();
  await t.profiles.refresh();
  const keep = T0 + 2 * 3_600_000;
  await t.profiles.setStatus({ text: 'x', expiry: 'keep', expiresAt: keep });
  assert.equal(t.sc.callsTo('PUT', '/v1/profile/status').at(-1).body.expires_at, new Date(keep).toISOString());
  await t.profiles.setStatus({ text: 'x', expiry: 'keep', expiresAt: T0 - 1 });
  assert.equal(t.sc.callsTo('PUT', '/v1/profile/status').at(-1).body.expires_at, null);
  await t.profiles.setStatus({ text: 'x', expiry: 'keep' });
  assert.equal(t.sc.callsTo('PUT', '/v1/profile/status').at(-1).body.expires_at, null);
});

test('store: when our status expires, the away it set is cleared on the next refresh', async () => {
  let now = T0;
  const t = setup({ now: () => now });
  await t.profiles.refresh();
  await t.profiles.setStatus({ text: 'focus', expiry: '30m', away: true });
  assert.deepEqual(t.awayCalls, ['focus']);
  now = T0 + 29 * 60_000;
  await t.profiles.refresh();
  assert.deepEqual(t.awayCalls, ['focus'], 'still live');
  now = T0 + 31 * 60_000;
  await t.profiles.refresh();
  assert.deepEqual(t.awayCalls, ['focus', null]);
  // Also via sweep (no refresh).
  now = T0;
  await t.profiles.setStatus({ text: 'again', expiry: '30m', away: true });
  now = T0 + 31 * 60_000;
  t.profiles.sweep();
  assert.deepEqual(t.awayCalls.at(-1), null);
});

test('store: a failed status write leaves away alone; no away hook is fine', async () => {
  const t = setup();
  await t.profiles.refresh();
  t.sc.on('PUT', '/v1/profile/status', () => ({ status: 400, body: { error: 'bad emoji' } }));
  const res = await t.profiles.setStatus({ text: 'x', away: true });
  assert.deepEqual([res.ok, res.error], [false, 'bad emoji']);
  assert.deepEqual(t.awayCalls, []);

  const sc = createFakeSidecar();
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch });
  api.setCredentials('bob', 'pw2');
  const p = createProfiles({ api, createObjectURL: () => 'blob:x', revokeObjectURL: () => {} });
  await p.refresh();
  assert.equal((await p.setStatus({ text: 'x', away: true })).ok, true);
  assert.equal((await p.clearStatus()).ok, true);
  assert.equal(p.awaySetByStatus, null);
  p.sweep();
});

test('api: profile routes and argument checks', async () => {
  const sc = createFakeSidecar();
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch });
  api.setCredentials('carol', 'pw3');
  const list = await api.profiles();
  assert.deepEqual(list.profiles.map((p) => p.account), ['alice', 'bob', 'carol']);
  await assert.rejects(api.putStatus(), (e) => e.status === 400, 'no emoji and no text');
  await assert.rejects(api.avatarBlob('carol', 'nope'), (e) => e instanceof ApiError && e.status === 400);
  await assert.rejects(api.avatarBlob('', 'a'.repeat(32)), (e) => e.status === 400);
  await assert.rejects(api.avatarBlob('carol', 'a'.repeat(32)), (e) => e.status === 404);
  const st = await api.putStatus({ emoji: '🌴' });
  assert.equal(st.status_emoji, '🌴');
  assert.deepEqual(sc.callsTo('PUT', '/v1/profile/status').at(-1).body, { emoji: '🌴', text: '', expires_at: null });
  assert.equal((await api.deleteStatus()).status_emoji, '');
  assert.equal((await api.putProfile({ title: 'x' })).title, 'x');
  assert.equal((await api.putProfile()).title, 'x');
  const up = await api.putAvatar(new Blob([PNG], { type: 'image/png' }));
  assert.ok(up.avatar_id);
  assert.equal(sc.callsTo('PUT', '/v1/profile/avatar').at(-1).body.get('avatar').name, 'avatar');
  assert.ok((await api.avatarBlob('carol', up.avatar_id)) instanceof Blob);
  assert.equal((await api.deleteAvatar()).avatar_id, null);
});

test('a list fetched before a write does not undo that write', async () => {
  let answer;
  const profiles = createProfiles({
    api: {
      profiles: () => new Promise((res) => (answer = res)),
      putProfile: async (f) => ({ account: 'alice', ...f }),
      putStatus: async () => null,
    },
    createObjectURL: () => 'blob:x',
    revokeObjectURL: () => {},
  });
  const listing = profiles.refresh();
  await profiles.save({ displayName: 'Alice L' });
  await profiles.setStatus({ text: 'ignored' });
  answer({ profiles: [{ account: 'alice', display_name: '' }, { account: 'bob', display_name: 'Bob' }] });
  await listing;
  assert.equal(profiles.name('alice'), 'Alice L');
  assert.equal(profiles.name('bob'), 'Bob');
});

test('an unchanged poll does not redraw; an expiry it reveals does', async () => {
  let t = T0;
  const s = setup({ now: () => t });
  await s.profiles.refresh();
  const n = s.changes();
  await s.profiles.refresh();
  assert.equal(s.changes(), n);
  await s.profiles.setStatus({ text: 'brb', expiry: '30m' });
  const m = s.changes();
  t += 31 * 60_000;
  await s.profiles.refresh();
  assert.ok(s.changes() > m);
  assert.equal(s.profiles.status('alice'), null);
});
