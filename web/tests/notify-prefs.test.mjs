// Mute and do-not-disturb: the sidebar rule (dimmed muted items, unread dot
// suppression), the DND preset helper, quiet hours, the API routes, and the
// `muted` flags of GET /v1/unread in the reducer.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import {
  DND_PRESETS,
  dndActive,
  dndOn,
  dndPresetBody,
  dndStatusText,
  muteOf,
  QUIET_HOURS,
  quietOn,
  quietTzStale,
  sidebarFlags,
  sideItemClass,
  TOMORROW_HOUR,
  tomorrowMorning,
  tzOffset,
} from '../public/js/core/notify-prefs.js';
import { createState, reduce } from '../public/js/core/state.js';
import { mutedGlyph, unreadBadge } from '../public/js/ui/panels.js';
import { installMiniDom } from './helpers/mini-dom.mjs';
import { createFakeSidecar } from './helpers/fake-sidecar.mjs';

let uninstall;
before(() => {
  uninstall = installMiniDom();
});
after(() => uninstall());

const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const MIN = 60_000;
const PLAIN = { muted: false, muteMentions: false };
const MUTED = { muted: true, muteMentions: false };
const MUTED_KEEP_MENTIONS = { muted: true, muteMentions: true };

test('sidebar flags: unmuted conversations show the dot and badges as before', () => {
  assert.deepEqual(sidebarFlags({ unread: 0, mentions: 0 }, PLAIN), { dim: false, unread: false, badge: null });
  assert.deepEqual(sidebarFlags({ unread: 3, mentions: 0 }, PLAIN), { dim: false, unread: true, badge: 'count' });
  assert.deepEqual(sidebarFlags({ unread: 3, mentions: 1 }, PLAIN), { dim: false, unread: true, badge: 'mention' });
  assert.deepEqual(sidebarFlags({ unread: 0, mentions: 2 }, PLAIN), { dim: false, unread: true, badge: 'mention' }, 'a thread mention');
  assert.deepEqual(sidebarFlags({ unread: 1, mentions: 0 }), { dim: false, unread: true, badge: 'count' }, 'no mute given');
});

test('sidebar flags: a muted conversation is dimmed and its unread dot is suppressed', () => {
  assert.deepEqual(sidebarFlags({ unread: 0, mentions: 0 }, MUTED), { dim: true, unread: false, badge: null });
  assert.deepEqual(sidebarFlags({ unread: 7, mentions: 0 }, MUTED), { dim: true, unread: false, badge: null });
  // The default mute silences mentions too.
  assert.deepEqual(sidebarFlags({ unread: 7, mentions: 2 }, MUTED), { dim: true, unread: false, badge: null });
  // mute_mentions: an unread @mention still breaks through, plain unread does not.
  assert.deepEqual(sidebarFlags({ unread: 7, mentions: 2 }, MUTED_KEEP_MENTIONS), { dim: true, unread: true, badge: 'mention' });
  assert.deepEqual(sidebarFlags({ unread: 7, mentions: 0 }, MUTED_KEEP_MENTIONS), { dim: true, unread: false, badge: null });
});

test('sidebar item: muted items get the dimmed class, the bell-off glyph, and no badge', () => {
  const conv = { unread: 4, mentions: 1 };
  const muted = sidebarFlags(conv, MUTED);
  assert.equal(sideItemClass({ flags: muted }), 'side-item is-muted');
  assert.equal(sideItemClass({ active: true, joined: false, flags: muted }), 'side-item active dim is-muted');
  assert.equal(sideItemClass({ base: 'side-item group-dm', flags: sidebarFlags(conv, MUTED_KEEP_MENTIONS) }), 'side-item group-dm is-muted unread');
  assert.equal(sideItemClass({ flags: sidebarFlags(conv, PLAIN) }), 'side-item unread');

  assert.equal(unreadBadge(conv, muted), null, 'no unread dot or count');
  const glyph = mutedGlyph(muted);
  assert.equal(glyph.dataset.testid, 'muted-glyph');
  assert.equal(glyph.getAttribute('aria-label'), 'Muted');
  assert.equal(mutedGlyph(sidebarFlags(conv, PLAIN)), null);

  const badge = unreadBadge(conv, sidebarFlags(conv, MUTED_KEEP_MENTIONS));
  assert.equal(badge.dataset.testid, 'unread-mentions');
  assert.equal(badge.textContent, '1');
  const count = unreadBadge({ unread: 4, mentions: 0 }, sidebarFlags({ unread: 4, mentions: 0 }, PLAIN));
  assert.equal(count.dataset.testid, 'unread-count');
  assert.equal(count.textContent, '4');
});

test('muteOf reads the mute map by conversation key', () => {
  const mutes = new Map([['#lab', { muteMentions: true }], ['bob', { muteMentions: false }]]);
  assert.deepEqual(muteOf(mutes, { key: '#lab' }), MUTED_KEEP_MENTIONS);
  assert.deepEqual(muteOf(mutes, { key: 'bob' }), MUTED);
  assert.deepEqual(muteOf(mutes, { key: '#ops' }), PLAIN);
  assert.deepEqual(muteOf(null, { key: '#lab' }), PLAIN);
  assert.deepEqual(muteOf(mutes, null), PLAIN);
});

test('DND presets: 30 min, 1 h, 2 h, until tomorrow, quiet hours', () => {
  assert.deepEqual(DND_PRESETS.map((p) => p.id), ['30m', '1h', '2h', 'tomorrow', 'quiet']);
  for (const p of DND_PRESETS) assert.ok(p.label, p.id);
  assert.deepEqual(dndPresetBody('30m', NOW), { dnd_until: '2026-12-29T12:30:00.000Z' });
  assert.deepEqual(dndPresetBody('1h', NOW), { dnd_until: '2026-12-29T13:00:00.000Z' });
  assert.deepEqual(dndPresetBody('2h', NOW), { dnd_until: '2026-12-29T14:00:00.000Z' });

  // Until tomorrow: TOMORROW_HOUR:00 local time on the next day.
  const tomorrow = dndPresetBody('tomorrow', NOW);
  const at = new Date(tomorrow.dnd_until);
  assert.equal(at.getTime(), tomorrowMorning(NOW));
  assert.equal(at.getHours(), TOMORROW_HOUR);
  assert.equal(at.getMinutes(), 0);
  const today = new Date(NOW);
  const next = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  assert.equal(at.getDate(), next.getDate());
  assert.ok(at.getTime() > NOW);

  assert.deepEqual(dndPresetBody('quiet', NOW), { quiet_start: QUIET_HOURS.start, quiet_end: QUIET_HOURS.end, quiet_tz: tzOffset(NOW) });
  assert.equal(dndPresetBody('forever', NOW), null);
});

test('UTC offsets for quiet_tz', () => {
  assert.equal(tzOffset(NOW, 0), '+00:00');
  assert.equal(tzOffset(NOW, 300), '-05:00', 'getTimezoneOffset is minutes west');
  assert.equal(tzOffset(NOW, -330), '+05:30');
  assert.equal(tzOffset(NOW, -840), '+14:00');
  assert.match(tzOffset(NOW), /^[+-]\d\d:\d\d$/);
});

test('do-not-disturb and quiet hours follow the sidecar rule', () => {
  assert.equal(dndActive(null, NOW), false);
  assert.equal(dndActive({}, NOW), false);
  const dnd = { dnd_until: '2026-12-29T12:30:00.000Z' };
  assert.equal(dndOn(dnd, NOW), true);
  assert.equal(dndActive(dnd, NOW), true);
  assert.equal(dndOn(dnd, NOW + 30 * MIN), false, 'over at dnd_until');
  assert.equal(dndOn({ dnd_until: 'garbage' }, NOW), false);

  const night = { quiet_start: '22:00', quiet_end: '08:00', quiet_tz: 'UTC' };
  assert.equal(quietOn(night, NOW), false);
  assert.equal(quietOn(night, Date.parse('2026-12-29T23:00:00Z')), true);
  assert.equal(quietOn(night, Date.parse('2026-12-29T07:59:00Z')), true);
  assert.equal(quietOn(night, Date.parse('2026-12-29T08:00:00Z')), false, 'end is exclusive');
  // Noon UTC is 04:00 at -08:00.
  assert.equal(quietOn({ ...night, quiet_tz: '-08:00' }, NOW), true);
  assert.equal(dndActive({ ...night, quiet_tz: '-08:00' }, NOW), true);
  assert.equal(quietOn({ quiet_start: '12:30', quiet_end: '13:30', quiet_tz: '+01:00' }, NOW), true);
  assert.equal(quietOn({ quiet_start: '12:30', quiet_end: '12:30' }, NOW), false, 'empty window');
  assert.equal(quietOn({ quiet_start: '22:00' }, NOW), false);

  assert.equal(quietTzStale({ ...night, quiet_tz: tzOffset(NOW) }, NOW), false);
  assert.equal(quietTzStale({ ...night, quiet_tz: tzOffset(NOW) === '+13:00' ? '+12:00' : '+13:00' }, NOW), true);
  assert.equal(quietTzStale({ quiet_tz: '+13:00' }, NOW), false, 'no quiet hours set');
});

test('status text for the user menu', () => {
  const fmt = (ms) => new Date(ms).toISOString().slice(11, 16);
  assert.equal(dndStatusText({ dnd_until: '2026-12-29T12:30:00.000Z' }, NOW, fmt), 'Notifications paused until 12:30');
  assert.equal(dndStatusText({ quiet_start: '11:00', quiet_end: '13:00', quiet_tz: 'UTC' }, NOW, fmt), 'Quiet hours until 13:00');
  assert.equal(dndStatusText({}, NOW, fmt), '');
  assert.equal(dndStatusText(null, NOW, fmt), '');
});

test('reducer: GET /v1/unread muted flags fill the mute map', () => {
  const state = createState();
  reduce(state, { type: 'openDm', nick: 'bob', focus: false });
  reduce(state, {
    type: 'unread',
    entries: [
      { conv: '#lab', unread: 2, mentions: 0, last_read: null, muted: true, mute_mentions: false },
      { conv: '@bob', unread: 1, mentions: 1, last_read: null, muted: true, mute_mentions: true },
      { conv: '#ops', unread: 0, mentions: 0, last_read: null },
    ],
    replace: true,
  });
  assert.deepEqual([...state.side.mutes], [['#lab', { muteMentions: false }], ['bob', { muteMentions: true }]]);
  reduce(state, { type: 'unread', entries: [{ conv: '#lab', unread: 0, mentions: 0, last_read: null, muted: false, mute_mentions: false }] });
  assert.deepEqual([...state.side.mutes.keys()], ['bob'], 'an unmuted row clears the mute');
  reduce(state, { type: 'unread', entries: [{ conv: '@bob', unread: 0, mentions: 0, last_read: null }] });
  assert.ok(state.side.mutes.has('bob'), 'rows without the flag (older sidecar) change nothing');
});

test('API: mute routes encode the conversation and are scoped to the caller', async () => {
  const sc = createFakeSidecar();
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch });
  api.setCredentials('alice', 'pw');
  const bobApi = createApi({ baseUrl: '/api', fetch: sc.fetch });
  bobApi.setCredentials('bob', 'pw2');

  assert.deepEqual(await api.mutes(), { mutes: [] });
  const m = await api.mute('#lab');
  assert.deepEqual(m, { conv: '#lab', mute_mentions: false, created: '2026-12-29T10:00:00.000Z' });
  const put = sc.callsTo('PUT', '/v1/mutes/.*').at(-1);
  assert.equal(put.path, '/v1/mutes/%23lab');
  assert.deepEqual(put.body, { mute_mentions: false });
  await api.mute('@bob', true);
  assert.deepEqual(sc.callsTo('PUT', '/v1/mutes/.*').at(-1).body, { mute_mentions: true });
  assert.equal((await api.mutes()).mutes.length, 2);

  // bob sees and removes only his own.
  assert.deepEqual(await bobApi.mutes(), { mutes: [] });
  await bobApi.unmute('#lab');
  assert.equal((await api.mutes()).mutes.length, 2);

  assert.equal(await api.unmute('#lab'), null);
  assert.equal(sc.callsTo('DELETE', '/v1/mutes/.*').at(-1).path, '/v1/mutes/%23lab');
  assert.deepEqual((await api.mutes()).mutes.map((x) => x.conv), ['@bob']);
});

test('API: notification preferences round-trip and dnd_active on people', async () => {
  const sc = createFakeSidecar();
  sc.now = () => NOW;
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch });
  api.setCredentials('alice', 'pw');
  const bobApi = createApi({ baseUrl: '/api', fetch: sc.fetch });
  bobApi.setCredentials('bob', 'pw2');

  const empty = await api.notificationPrefs();
  assert.equal(empty.dnd_active, false);
  assert.equal(empty.desktop_mode, 'all');
  assert.equal((await api.people()).dnd_active, false);

  const p = await api.putNotificationPrefs(dndPresetBody('1h', NOW));
  assert.equal(p.dnd_until, '2026-12-29T13:00:00.000Z');
  assert.equal(p.dnd_active, true);
  assert.deepEqual(sc.callsTo('PUT', '/v1/preferences/notifications').at(-1).body, { dnd_until: '2026-12-29T13:00:00.000Z' });
  assert.equal((await api.notificationPrefs()).dnd_until, '2026-12-29T13:00:00.000Z');
  assert.equal((await api.people()).dnd_active, true);
  assert.equal((await bobApi.people()).dnd_active, false, 'bob is unaffected');

  const cleared = await api.putNotificationPrefs({ dnd_until: null });
  assert.equal(cleared.dnd_active, false);
  await assert.rejects(api.putNotificationPrefs({ quiet_start: '22:00' }), (e) => e.status === 400);
});
