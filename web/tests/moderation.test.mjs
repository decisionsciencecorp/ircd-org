// Moderation (kick, ban, operators), channel settings, and archived channels:
// core/moderation.js helpers and store, the IRC controller's MODE / ban-list
// / error handling, and features.js wiring, against a fake socket and the
// fake sidecar.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import { createClient } from '../public/js/core/client.js';
import { createFeatures, RECONCILE_MS } from '../public/js/core/features.js';
import { messageActions } from '../public/js/core/mobile.js';
import {
  ARCHIVED_BLOCKED,
  banMask,
  browseSections,
  canModerate,
  canModerateTarget,
  cleanDescription,
  confirmText,
  createModeration,
  DESCRIPTION_MAX,
  descriptionError,
  DETAILS_REFRESH_MS,
  isModeratable,
  maskLabel,
  memberRows,
  messageMenuActions,
  MODERATION_TEXT,
  moderationItems,
  supportsArchive,
} from '../public/js/core/moderation.js';
import { createState, getConversation, reduce } from '../public/js/core/state.js';
import { memoryStorage } from '../public/js/core/storage.js';
import { renderPins } from '../public/js/ui/panels.js';
import { messageNode } from '../public/js/ui/messages-view.js';
import { installMiniDom } from './helpers/mini-dom.mjs';
import { createFakeClock, socketFactory } from './helpers/fakes.mjs';
import { createFakeSidecar, flush, settle } from './helpers/fake-sidecar.mjs';

const HTTPS = { protocol: 'https:', host: 'chat.test' };
const LS = ':srv CAP * LS :message-tags server-time account-tag batch sasl=PLAIN draft/chathistory echo-message';
const ORG_005 = ':srv 005 alice :CASEMAPPING=ascii CHANTYPES=# PREFIX=(o)@ NICKLEN=30 CHANMODES=b,,,ntiA UTF8ONLY CLIENTTAGDENY= TARGMAX=NAMES:1,LIST:1 CHATHISTORY=200 :are supported by this server';

/** A sidecar with the channel-metadata routes (sidecar/src/channel_meta.rs). */
function metaSidecar() {
  const sc = createFakeSidecar();
  sc.details = new Map([
    ['#general', { name: '#general', archived: false, archived_at: null, archived_by: null, description: 'Company-wide news', is_op: true }],
  ]);
  sc.memberList = new Map([
    ['#general', [
      { account: 'alice', is_op: true },
      { account: 'bob', is_op: false },
      { account: 'carol', is_op: false },
      { account: 'dave', is_op: false },
      { account: 'erin', is_op: true },
    ]],
  ]);
  sc.on('GET', '/v1/channels/details', () => ({ channels: [...sc.details.values()] }));
  sc.on('GET', '/v1/channels/([^/]+)/members', (req) => {
    const name = req.params[0].toLowerCase();
    if (!sc.memberList.has(name)) return { status: 404, body: { error: 'unknown or invisible channel' } };
    return { channel: name, members: sc.memberList.get(name) };
  });
  sc.on('PUT', '/v1/channels/([^/]+)/meta', (req) => {
    const name = req.params[0].toLowerCase();
    const d = sc.details.get(name);
    if (!d) return { status: 404, body: { error: 'unknown or invisible channel' } };
    if (sc.metaForbidden) return { status: 403, body: { error: 'channel operators only' } };
    if (typeof req.body?.description !== 'string') return { status: 400, body: { error: 'missing description' } };
    const next = { ...d, description: req.body.description.trim() };
    sc.details.set(name, next);
    return next;
  });
  return sc;
}

async function boot({ sidecar = null, apiEnabled = true, isupport = ORG_005, names = '@alice bob carol' } = {}) {
  const clock = createFakeClock();
  const sc = sidecar || metaSidecar();
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch, setTimeout: clock.setTimeout });
  const sf = socketFactory();
  const client = createClient({
    config: { workspace: 'Org chat', ircUrl: '/irc', apiUrl: '/api', defaultChannels: [], allowInsecure: false, apiEnabled },
    location: HTTPS,
    createSocket: sf.create,
    storage: memoryStorage(),
    timers: clock,
    now: clock.now,
    random: () => 1,
    pacing: { limit: 10_000 },
  });
  const features = createFeatures({ client, api, timers: clock, now: clock.now, location: HTTPS, isVisible: () => true });
  assert.equal(features.signIn('alice', 'pw'), true);
  const s = sf.sockets[0];
  s.open();
  s.recv(LS);
  const req = s.sent.find((l) => l.startsWith('CAP REQ'));
  s.recv(`:srv CAP * ACK :${req.slice('CAP REQ :'.length)}`);
  s.recv('AUTHENTICATE +');
  s.recv(':srv 900 * alice!alice@dsc.local alice :You are now logged in as alice');
  s.recv(':srv 903 * :SASL authentication successful');
  s.recv(':srv 001 alice :Welcome');
  if (isupport) s.recv(isupport);
  s.recv('@account=alice :alice!alice@dsc.local JOIN #general');
  s.recv(`:srv 353 alice = #general :${names}`);
  s.recv(':srv 366 alice #general :End of /NAMES list.');
  s.recv(':srv 324 alice #general +nt');
  await settle(clock, 1000);
  const state = client.state;
  return {
    clock,
    sc,
    api,
    client,
    features,
    mod: features.moderation,
    s,
    state,
    conv: (name = '#general') => getConversation(state, name),
    async recv(...lines) {
      s.recv(...lines);
      await flush();
    },
    lastToast: () => state.toasts.at(-1)?.text,
  };
}

// ---------------------------------------------------------------- pure helpers

test('ban masks, labels, archive support, descriptions', () => {
  assert.equal(banMask('bob'), 'bob!*@*');
  assert.equal(banMask(' @bob '), 'bob!*@*');
  assert.equal(banMask('bob!*@*'), 'bob!*@*', 'a mask stays');
  assert.equal(banMask('*@host'), '*@host');
  assert.equal(banMask(''), '');
  assert.equal(banMask(null), '');
  assert.equal(maskLabel('bob!*@*'), 'bob');
  assert.equal(maskLabel('bob'), 'bob');
  assert.equal(maskLabel('!*@*'), '!*@*');
  assert.equal(maskLabel(null), '');

  assert.equal(supportsArchive({ CHANMODES: 'b,,,ntiA' }), true);
  assert.equal(supportsArchive({ CHANMODES: 'b,,,nti' }), false);
  assert.equal(supportsArchive({ CHANMODES: 'bA' }), false, 'only the type D field');
  assert.equal(supportsArchive({}), false);
  assert.equal(supportsArchive(null), false);

  assert.equal(cleanDescription('  a\r\nb\rc  '), 'a\nb\nc');
  assert.equal(cleanDescription(null), '');
  assert.equal(descriptionError('Release planning\nFridays only'), null);
  assert.equal(descriptionError('x'.repeat(DESCRIPTION_MAX)), null);
  assert.equal(descriptionError(` ${'x'.repeat(DESCRIPTION_MAX)} `), null, 'trimmed first');
  assert.match(descriptionError('x'.repeat(DESCRIPTION_MAX + 1)), /at most 500/);
  assert.equal(descriptionError('é'.repeat(DESCRIPTION_MAX)), null, 'characters, not bytes');
  assert.match(descriptionError('tab\there'), /control characters/);
  assert.match(descriptionError(`bell${String.fromCharCode(7)}`), /control characters/);
});

test('moderation menu items, confirm wording, and message menu adjustments', () => {
  assert.deepEqual(moderationItems({ nick: 'bob', connected: true, op: false }).map((i) => [i.testid, i.label]), [
    ['member-op', 'Make operator'],
    ['member-kick', 'Remove bob from channel'],
    ['member-ban', 'Ban bob'],
  ]);
  assert.equal(moderationItems({ nick: 'bob', connected: true, op: true })[0].label, 'Remove operator');
  assert.deepEqual(moderationItems({ nick: 'dave', connected: false }).map((i) => i.id), ['kick', 'ban'], 'no op change for offline members');
  assert.deepEqual(moderationItems().map((i) => i.id), ['op', 'kick', 'ban']);

  assert.equal(confirmText('ban', 'bob', '#lab').ok, 'Ban');
  assert.match(confirmText('ban', 'bob', '#lab').body, /bob will not be able to join #lab/);
  assert.equal(confirmText('kick', 'bob', '#lab').title, 'Remove bob?');

  const own = messageActions({ own: true, sheet: true, forward: true });
  const archivedOwn = messageMenuActions(own, { archived: true });
  for (const id of ARCHIVED_BLOCKED) assert.ok(!archivedOwn.some((i) => i.id === id), id);
  for (const id of ['reply', 'save', 'unread', 'copy-link', 'forward']) assert.ok(archivedOwn.some((i) => i.id === id), id);

  const other = messageActions({ own: false });
  const withMod = messageMenuActions(other, { moderate: true });
  assert.equal(withMod.at(-1).id, 'moderate', 'last when there is no delete');
  const ownMod = messageMenuActions(own, { moderate: true });
  assert.equal(ownMod.at(-2).id, 'moderate', 'before delete');
  assert.equal(ownMod.at(-1).id, 'delete');
  assert.deepEqual(messageMenuActions(other).map((i) => i.id), other.map((i) => i.id), 'unchanged by default');
  assert.deepEqual(messageMenuActions(null), []);
});

test('member rows: connected first, then offline from the sidecar, minus gone and self', () => {
  const state = createState();
  reduce(state, { type: 'signedIn', nick: 'alice', account: 'alice' });
  reduce(state, { type: 'join', channel: '#lab', nick: 'alice' });
  reduce(state, { type: 'names', channel: '#lab', names: [{ nick: 'alice', op: true }, { nick: 'Bob', op: false }] });
  reduce(state, { type: 'namesEnd', channel: '#lab' });
  const conv = getConversation(state, '#lab');
  const rows = memberRows(state, conv, {
    offline: [{ account: 'zed', is_op: true }, { account: 'bob' }, { account: 'alice' }, { account: 'carol' }, { account: '' }, null, { account: 'zed' }],
    gone: new Set(['carol']),
  });
  assert.deepEqual(rows.map((r) => [r.nick, r.op, r.offline]), [
    ['alice', true, false],
    ['Bob', false, false],
    ['zed', true, true],
  ]);
  assert.deepEqual(memberRows(state, conv).map((r) => r.nick), ['alice', 'Bob']);
  // DMs and group DMs: connected members only.
  reduce(state, { type: 'openDm', nick: 'bob' });
  assert.deepEqual(memberRows(state, getConversation(state, 'bob'), { offline: [{ account: 'zed' }] }).map((r) => r.nick), ['alice', 'bob']);
  reduce(state, { type: 'join', channel: '#gdm-abc', nick: 'alice' });
  assert.deepEqual(memberRows(state, getConversation(state, '#gdm-abc'), { offline: [{ account: 'zed' }] }).map((r) => r.offline), [false]);
  assert.equal(memberRows(state, null).length, 0);
});

test('who may moderate: ops of a joined channel, never in group DMs or on themselves', () => {
  const state = createState();
  reduce(state, { type: 'signedIn', nick: 'alice', account: 'alice' });
  reduce(state, { type: 'join', channel: '#lab', nick: 'alice' });
  reduce(state, { type: 'join', channel: '#gdm-x', nick: 'alice' });
  const lab = getConversation(state, '#lab');
  const gdm = getConversation(state, '#gdm-x');
  assert.equal(isModeratable(lab), true);
  assert.equal(isModeratable(gdm), false);
  assert.equal(isModeratable(null), false);
  assert.equal(canModerate(state, lab), false, 'not op yet');
  reduce(state, { type: 'mode', channel: '#lab', changes: [{ add: true, mode: 'o', param: 'alice' }] });
  reduce(state, { type: 'mode', channel: '#gdm-x', changes: [{ add: true, mode: 'o', param: 'alice' }] });
  assert.equal(canModerate(state, lab), true);
  assert.equal(canModerate(state, gdm), false);
  assert.equal(canModerateTarget(state, lab, 'bob'), true);
  assert.equal(canModerateTarget(state, lab, 'ALICE'), false);
  assert.equal(canModerateTarget(state, lab, ''), false);
  lab.joined = false;
  assert.equal(canModerate(state, lab), false);
});

test('browse sections: archived channels apart, never also as ordinary rows', () => {
  const r = browseSections(
    [{ channel: '#general', users: 3 }, { channel: '#Old', users: 1 }],
    [{ name: '#old', joined: true }, { name: '#gone', joined: false }],
  );
  assert.deepEqual(r.active.map((i) => i.channel), ['#general']);
  assert.deepEqual(r.archived.map((a) => a.name), ['#old', '#gone']);
  assert.deepEqual(browseSections(null, null), { active: [], archived: [] });
});

test('reducer: ban list from 367/368, live +b/-b, modes known after 324', () => {
  const state = createState();
  reduce(state, { type: 'signedIn', nick: 'alice', account: 'alice' });
  reduce(state, { type: 'join', channel: '#lab', nick: 'alice' });
  const conv = getConversation(state, '#lab');
  assert.equal(conv.bans, null);
  assert.equal(conv.modesLoaded, false);
  reduce(state, { type: 'mode', channel: '#lab', changes: [{ add: true, mode: 'b', param: 'x!*@*' }] });
  assert.equal(conv.bans, null, 'not loaded: live changes are not tracked');
  reduce(state, { type: 'bansStart', channel: '#lab' });
  assert.equal(conv.bans.loading, true);
  reduce(state, { type: 'mode', channel: '#lab', changes: [{ add: true, mode: 'b', param: 'y!*@*' }] });
  reduce(state, { type: 'banItem', channel: '#lab', mask: 'bob!*@*' });
  reduce(state, { type: 'banItem', channel: '#lab', mask: 'BOB!*@*' });
  reduce(state, { type: 'banItem', channel: '#lab', mask: '' });
  reduce(state, { type: 'banItem', channel: '#nope', mask: 'z' });
  reduce(state, { type: 'bansEnd', channel: '#lab' });
  assert.deepEqual(conv.bans, { loading: false, masks: ['bob!*@*'] });
  reduce(state, { type: 'mode', channel: '#lab', changes: [{ add: true, mode: 'b', param: 'carol!*@*' }, { add: false, mode: 'b', param: 'BOB!*@*' }, { add: true, mode: 'b', param: null }] });
  assert.deepEqual(conv.bans.masks, ['carol!*@*']);
  // 367 without a bansStart (another client asked) starts a list too.
  conv.bans = null;
  reduce(state, { type: 'banItem', channel: '#lab', mask: 'dave!*@*' });
  reduce(state, { type: 'bansEnd', channel: '#lab' });
  assert.deepEqual(conv.bans.masks, ['dave!*@*']);
  reduce(state, { type: 'bansEnd', channel: '#nope' });
  conv.bans = null;
  reduce(state, { type: 'bansEnd', channel: '#lab' });
  assert.deepEqual(conv.bans, { loading: false, masks: [] });
  reduce(state, { type: 'bansStart', channel: '#nope' });

  reduce(state, { type: 'modeIs', channel: '#lab', modes: '+ntA' });
  assert.equal(conv.modesLoaded, true);
  assert.equal(conv.modes.has('A'), true);
  reduce(state, { type: 'mode', channel: '#lab', changes: [{ add: false, mode: 'A', param: null }] });
  assert.equal(conv.modes.has('A'), false);
});

// ---------------------------------------------------------------- IRC controller

test('client: setMode, listBans, 367/368, and plain-language 482 / 441 / 474 / 404', async () => {
  const t = await boot();
  const { s, client, state } = t;
  let i = s.sent.length;
  assert.equal(client.setMode('#general', '+o', ['bob'], { action: 'op' }), true);
  assert.equal(client.setMode('#general', '+b', ['bob!*@*'], { action: 'ban' }), true);
  assert.equal(client.setMode('#general', '+A'), true);
  assert.deepEqual(s.since(i), ['MODE #general +o bob', 'MODE #general +b bob!*@*', 'MODE #general +A']);
  assert.equal(client.setMode('general', '+o', ['bob']), false, 'not a channel');
  assert.equal(client.setMode('#general', 'o', ['bob']), false, 'needs a sign');
  assert.equal(client.setMode('#general', '+o', ['bo b']), false);
  assert.equal(client.setMode('#general', '+o', [':bob']), false);
  assert.equal(client.setMode('#general', '+o', ['']), false);

  // 482 per action.
  client.setMode('#general', '+o', ['bob'], { action: 'op' });
  s.recv(":srv 482 alice #general :You're not channel operator");
  assert.equal(t.lastToast(), 'Only channel operators can make others operators in #general.');
  client.setMode('#general', '+b', ['bob!*@*'], { action: 'ban' });
  s.recv(":srv 482 alice #general :You're not channel operator");
  assert.equal(t.lastToast(), 'Only channel operators can ban people from #general.');
  client.setMode('#general', '+A', [], { action: 'archive' });
  s.recv(":srv 482 alice #general :You're not channel operator");
  assert.equal(t.lastToast(), 'Only channel operators can archive or unarchive #general.');

  // 441: offline +o, kick of a non-member, other.
  client.setMode('#general', '+o', ['dave'], { action: 'op' });
  s.recv(":srv 441 alice dave #general :They aren't on that channel");
  assert.match(t.lastToast(), /^dave is not online right now/);
  client.kick('#general', 'zed');
  s.recv(":srv 441 alice zed #general :They aren't on that channel");
  assert.equal(t.lastToast(), 'zed is not a member of #general.');
  s.recv(":srv 441 alice zed #general :They aren't on that channel");
  assert.equal(t.lastToast(), 'zed is not in #general.');

  s.recv(':srv 474 alice #secret :Cannot join channel (+b)');
  assert.match(t.lastToast(), /You are banned from #secret, so you cannot join it/);

  // Ban list.
  i = s.sent.length;
  assert.equal(client.listBans('#general'), true);
  assert.deepEqual(s.since(i), ['MODE #general b']);
  assert.equal(t.conv().bans.loading, true);
  s.recv(':srv 367 alice #general bob!*@* alice 1767000000', ':srv 367 alice #general carol!*@*', ':srv 367 alice #general', ':srv 368 alice #general :End of channel ban list');
  assert.deepEqual(t.conv().bans, { loading: false, masks: ['bob!*@*', 'carol!*@*'] });
  s.recv(':srv 368 alice');
  assert.equal(client.listBans('#nope'), false);
  assert.equal(client.listBans('bob'), false);

  // 404 in an archived channel says why.
  s.recv(':alice!alice@dsc.local MODE #general +A');
  s.recv(':srv 404 alice #general :Cannot send to channel');
  const sys = t.conv().log.items.filter((m) => m.kind === 'system').at(-1);
  assert.equal(sys.text, '#general is archived, so nothing can be sent to it.');
  s.recv(':alice!alice@dsc.local MODE #general -A');
  s.recv(':srv 404 alice #general :Cannot send to channel');
  assert.equal(t.conv().log.items.filter((m) => m.kind === 'system').at(-1).text, 'Your message could not be sent to #general.');

  // Typing is never sent to an archived channel.
  s.recv(':alice!alice@dsc.local MODE #general +A');
  assert.equal(client.sendTyping('#general', 'active'), false);
  s.recv(':alice!alice@dsc.local MODE #general -A');
  assert.equal(client.sendTyping('#general', 'active'), true);
  assert.equal(state.self.nick, 'alice');
});

test('client: setMode and listBans need a connection', () => {
  const clock = createFakeClock();
  const sf = socketFactory();
  const client = createClient({
    config: { workspace: 'x', ircUrl: '/irc', defaultChannels: [], allowInsecure: false },
    location: HTTPS,
    createSocket: sf.create,
    storage: memoryStorage(),
    timers: clock,
    now: clock.now,
  });
  assert.equal(client.setMode('#lab', '+o', ['bob']), false);
  assert.equal(client.state.toasts.at(-1).text, 'Not connected. Your message was not sent.');
  assert.equal(client.listBans('#lab'), false);
});

// ---------------------------------------------------------------- store + features

test('details load on session start; live MODE is the authority for joined channels', async () => {
  const t = await boot();
  const { mod, sc } = t;
  assert.equal(sc.callsTo('GET', '/v1/channels/details').length, 1);
  assert.equal(mod.available, true);
  assert.equal(mod.description('#general'), 'Company-wide news');
  assert.equal(mod.description(t.conv()), 'Company-wide news');
  assert.equal(mod.detail('#general').is_op, true);
  assert.equal(mod.detail('#nope'), null);
  assert.equal(mod.description('#nope'), '');
  assert.equal(mod.isArchived('#general'), false);
  assert.equal(mod.canArchive(), true);
  assert.equal(mod.isOp('#general'), true);
  assert.equal(mod.isOp(t.conv('alice')), false);

  // The sidecar lags: it says archived, but the live 324 said +nt.
  sc.details.set('#general', { ...sc.details.get('#general'), archived: true });
  await mod.loadDetails();
  assert.equal(mod.isArchived(t.conv()), false, 'live modes win for a joined channel');

  // A channel not joined: the sidecar decides.
  sc.details.set('#old', { name: '#old', archived: true, archived_at: '2026-12-29T09:30:00.000Z', archived_by: 'erin', description: '', is_op: true });
  sc.details.set('#gdm-zz', { name: '#gdm-zz', archived: true, description: '', is_op: false });
  sc.details.set('bad', { name: 'bad' });
  await mod.loadDetails();
  assert.equal(mod.isArchived('#old'), true);
  assert.equal(mod.isOp('#old'), true);
  assert.deepEqual(mod.archivedChannels(), [{ name: '#old', joined: false }]);

  // Live +A from another member: hidden from forward targets, read-only, details re-read later.
  const before = sc.callsTo('GET', '/v1/channels/details').length;
  await t.recv(':erin!erin@dsc.local MODE #general +A');
  assert.equal(mod.isArchived(t.conv()), true);
  assert.deepEqual(mod.archivedChannels().map((a) => a.name), ['#general', '#old']);
  assert.ok(!t.features.forwardTargets().some((x) => x.conv === '#general'));
  await settle(t.clock, DETAILS_REFRESH_MS[0] + 10);
  assert.equal(sc.callsTo('GET', '/v1/channels/details').length, before + 1, 'refreshed after ingest');
  await settle(t.clock, DETAILS_REFRESH_MS[1]);
  assert.equal(sc.callsTo('GET', '/v1/channels/details').length, before + 2, 'and once more');
  // A topic-only MODE does not.
  await t.recv(':erin!erin@dsc.local MODE #general +t');
  await settle(t.clock, DETAILS_REFRESH_MS[1] + 10);
  assert.equal(sc.callsTo('GET', '/v1/channels/details').length, before + 2);
  // The reconcile poll re-reads them too.
  await settle(t.clock, RECONCILE_MS + 10);
  assert.ok(sc.callsTo('GET', '/v1/channels/details').length >= before + 3);
});

test('archived channel: uploads, pins, forward, schedule guard refused up front', async () => {
  const t = await boot();
  await t.recv(':erin!erin@dsc.local MODE #general +A');
  const n = t.sc.calls.length;
  assert.deepEqual(await t.features.uploadFiles('#general', [{ name: 'a.txt', size: 1 }]), []);
  assert.match(t.lastToast(), /#general is archived/);
  assert.equal(await t.features.setPinned('#general', { msgid: 'dsc1' }, true), false);
  assert.equal(t.sc.calls.length, n, 'nothing asked of the sidecar');
  assert.equal(t.mod.allowed(t.conv('alice')), true);
  assert.equal(t.mod.allowed(null), true);
  const r = t.features.forward({ msgid: 'dsc1', kind: 'privmsg', text: 'x' }, '#general');
  assert.equal(r.ok, false);
  assert.match(r.error, /archived/);
});

test('member panel: offline members from the sidecar; live PART / KICK drop them for good', async () => {
  const t = await boot();
  const { mod, sc } = t;
  mod.watch('#general');
  await flush();
  assert.equal(sc.callsTo('GET', '/v1/channels/%23general/members').length + sc.callsTo('GET', '/v1/channels/#general/members').length, 1);
  assert.deepEqual(mod.rows(t.conv()).map((r) => `${r.nick}:${r.offline}`), ['alice:false', 'bob:false', 'carol:false', 'dave:true', 'erin:true']);
  assert.deepEqual(mod.offlineMembers(t.conv()).map((r) => r.nick), ['dave', 'erin']);
  assert.equal(mod.offlineMembers(t.conv('alice')).length, 0);
  mod.watch('#general'); // same: no refetch
  await flush();

  // bob parts; the sidecar has not caught up and still lists him.
  await t.recv(':bob!bob@dsc.local PART #general :bye');
  assert.ok(!mod.rows(t.conv()).some((r) => r.nick === 'bob'));
  await mod.refresh();
  assert.ok(!mod.rows(t.conv()).some((r) => r.nick === 'bob'), 'a stale list does not bring bob back');
  // An offline kick of dave.
  await t.recv(':alice!alice@dsc.local KICK #general dave :spam');
  assert.ok(!mod.rows(t.conv()).some((r) => r.nick === 'dave'));
  // The sidecar catches up; bob joins again later.
  sc.memberList.set('#general', sc.memberList.get('#general').filter((m) => m.account !== 'bob' && m.account !== 'dave'));
  await mod.refresh();
  sc.memberList.get('#general').push({ account: 'bob', is_op: false });
  await t.recv('@account=bob :bob!bob@dsc.local JOIN #general');
  await t.recv(':bob!bob@dsc.local QUIT :gone');
  assert.deepEqual(mod.rows(t.conv()).filter((r) => r.offline).map((r) => r.nick), ['bob', 'erin'], 'shown before the next poll');
  await mod.refresh();
  assert.deepEqual(mod.rows(t.conv()).filter((r) => r.offline).map((r) => r.nick), ['bob', 'erin'], 'a quit member is an offline member');
  // A JOIN clears a pending "gone" too.
  await t.recv(':carol!carol@dsc.local PART #general');
  await t.recv('@account=carol :carol!carol@dsc.local JOIN #general');
  assert.ok(mod.rows(t.conv()).some((r) => r.nick === 'carol' && !r.offline));

  // Targets: connected (op status) or offline (account name).
  assert.deepEqual(mod.target(t.conv(), 'carol'), { nick: 'carol', connected: true, op: false });
  assert.deepEqual(mod.target(t.conv(), 'Erin'), { nick: 'erin', connected: false, op: true });
  assert.deepEqual(mod.target(t.conv(), 'zed', 'zed2'), { nick: 'zed2', connected: false, op: false });
  assert.deepEqual(mod.target(null, 'zed'), { nick: 'zed', connected: false, op: false });

  // A channel the sidecar does not know (or an older sidecar): connected members only.
  await t.recv('@account=alice :alice!alice@dsc.local JOIN #lab', ':srv 353 alice = #lab :@alice', ':srv 366 alice #lab :End');
  sc.channels.push('#lab');
  mod.watch('#lab');
  await settle(t.clock, 100);
  assert.deepEqual(mod.rows(t.conv('#lab')).map((r) => r.nick), ['alice']);
  mod.watch(null);
  mod.watch('alice'); // a DM: nothing to load
  // Leaving drops the cache.
  await t.recv(':alice!alice@dsc.local PART #general');
  assert.equal(t.conv(), null);
});

test('moderation actions over IRC: op, kick, ban (+kick), unban, archive', async () => {
  const t = await boot();
  const { mod, s } = t;
  const conv = t.conv();
  assert.equal(mod.canModerate(conv), true);
  assert.equal(mod.canModerateTarget(conv, 'bob'), true);
  let i = s.sent.length;
  assert.equal(mod.setOp(conv, 'bob', true), true);
  assert.equal(mod.setOp(conv, 'bob', false), true);
  assert.equal(mod.kick(conv, 'bob', 'off topic'), true);
  assert.equal(mod.kick(conv, 'dave'), true);
  assert.equal(mod.ban(conv, 'carol', { reason: 'spam' }), true);
  assert.equal(mod.ban(conv, 'dave', { alsoKick: false }), true);
  assert.equal(mod.unban(conv, 'dave!*@*'), true);
  assert.equal(mod.setArchived(conv, true), true);
  assert.equal(mod.setArchived(conv, false), true);
  assert.deepEqual(s.since(i), [
    'MODE #general +o bob',
    'MODE #general -o bob',
    'KICK #general bob :off topic',
    'KICK #general dave',
    'MODE #general +b carol!*@*',
    'KICK #general carol :spam',
    'MODE #general +b dave!*@*',
    'MODE #general -b dave!*@*',
    'MODE #general +A',
    'MODE #general -A',
  ]);
  // Never on yourself; nothing for a missing mask.
  i = s.sent.length;
  assert.equal(mod.kick(conv, 'alice'), false);
  assert.equal(mod.ban(conv, 'alice'), false);
  assert.equal(mod.setOp(conv, 'alice', false), false);
  assert.equal(mod.unban(conv, ''), false);
  assert.equal(mod.listBans(t.conv('alice')), false);
  assert.equal(mod.listBans(conv), true);
  assert.deepEqual(s.since(i), ['MODE #general b']);

  // Without op: nothing is sent; archive says why.
  await t.recv(':erin!erin@dsc.local MODE #general -o alice');
  i = s.sent.length;
  assert.equal(mod.kick(conv, 'bob'), false);
  assert.equal(mod.unban(conv, 'bob!*@*'), false);
  assert.equal(mod.setArchived(conv, true), false);
  assert.equal(t.lastToast(), MODERATION_TEXT.notOp('#general'));
  assert.equal(mod.setArchived(null, true), false);
  assert.deepEqual(s.since(i), []);
});

test('archive needs the server to support A (org mode)', async () => {
  const t = await boot({ isupport: ':srv 005 alice CHATHISTORY=200 PREFIX=(o)@ CHANMODES=b,,,nti :are supported' });
  assert.equal(t.mod.canArchive(), false);
  const i = t.s.sent.length;
  assert.equal(t.mod.setArchived(t.conv(), true), false);
  assert.equal(t.lastToast(), MODERATION_TEXT.noArchive);
  assert.deepEqual(t.s.since(i), []);
});

test('channel settings: topic over IRC, description to the sidecar, errors', async () => {
  const t = await boot();
  const { mod, sc, s } = t;
  const conv = t.conv();
  let i = s.sent.length;
  assert.deepEqual(await mod.saveSettings(conv, { topic: 'Launch\nday', description: '  Release planning\r\nFridays only ' }), { ok: true });
  assert.deepEqual(s.since(i), ['TOPIC #general :Launch day']);
  const put = sc.callsTo('PUT', '/v1/channels/.*/meta').at(-1);
  assert.deepEqual(put.body, { description: 'Release planning\nFridays only' });
  assert.equal(mod.description(conv), 'Release planning\nFridays only');

  // Unchanged fields send nothing.
  await t.recv(':alice!alice@dsc.local TOPIC #general :Launch day');
  i = s.sent.length;
  const puts = sc.callsTo('PUT', '/v1/channels/.*/meta').length;
  assert.deepEqual(await mod.saveSettings(conv, { topic: 'Launch day', description: 'Release planning\nFridays only' }), { ok: true });
  assert.deepEqual(await mod.saveSettings(conv, {}), { ok: true });
  assert.deepEqual(s.since(i), []);
  assert.equal(sc.callsTo('PUT', '/v1/channels/.*/meta').length, puts);

  // Validation, permissions, membership.
  assert.match((await mod.saveSettings(conv, { description: 'x'.repeat(501) })).error, /at most 500/);
  assert.match((await mod.saveDescription(conv, 'x'.repeat(501))).error, /at most 500/);
  sc.metaForbidden = true;
  assert.deepEqual(await mod.saveDescription(conv, 'mine now'), { ok: false, error: MODERATION_TEXT.descriptionForbidden });
  sc.metaForbidden = false;
  sc.details.delete('#general');
  assert.deepEqual(await mod.saveDescription(conv, 'mine now'), { ok: false, error: 'You are not a member of #general.' });
  sc.on('PUT', '/v1/channels/([^/]+)/meta', () => ({ status: 400, body: { error: 'bad description' } }));
  assert.deepEqual(await mod.saveDescription(conv, 'x'), { ok: false, error: 'bad description' });
  assert.deepEqual(await mod.saveDescription(t.conv('alice'), 'x'), { ok: false, error: 'That is not a channel.' });
  assert.deepEqual(await mod.saveSettings(t.conv('alice'), { topic: 'x' }), { ok: false, error: 'Join the channel first.' });

  // A non-op of a +t channel cannot change the topic.
  await t.recv(':erin!erin@dsc.local MODE #general -o alice');
  i = s.sent.length;
  assert.match((await mod.saveSettings(conv, { topic: 'Mine' })).error, /Only channel operators can change the topic/);
  assert.deepEqual(s.since(i), []);

  // The sidecar is down: the description cannot be saved.
  sc.down = true;
  assert.equal((await mod.saveDescription(conv, 'y')).ok, false);
  await flush();
  assert.equal(t.state.side.status, 'down');
  assert.deepEqual(await mod.saveDescription(conv, 'y'), { ok: false, error: MODERATION_TEXT.needsApi });
});

test('an older sidecar (404) and no sidecar: IRC moderation still works, details degrade', async () => {
  const old = createFakeSidecar(); // no channel-metadata routes
  const t = await boot({ sidecar: old });
  assert.equal(t.mod.available, false);
  assert.equal(t.mod.description('#general'), '');
  assert.equal(await t.mod.loadDetails(), false, 'not asked again');
  t.mod.watch('#general');
  await settle(t.clock, 100);
  assert.deepEqual(t.mod.rows(t.conv()).map((r) => r.offline), [false, false, false]);
  const i = t.s.sent.length;
  assert.equal(t.mod.kick(t.conv(), 'bob'), true);
  assert.deepEqual(t.s.since(i), ['KICK #general bob']);

  const off = await boot({ apiEnabled: false });
  assert.equal(off.mod.available, null);
  assert.equal(await off.mod.loadDetails(), false);
  assert.equal(await off.mod.loadMembers('#general'), false);
  assert.equal(off.mod.isArchived('#general'), false);
  await off.recv(':erin!erin@dsc.local MODE #general +A');
  assert.equal(off.mod.isArchived('#general'), true, 'live state needs no sidecar');
  assert.deepEqual(await off.mod.saveDescription(off.conv(), 'x'), { ok: false, error: MODERATION_TEXT.needsApi });
});

test('store: errors go to onError, a reset drops late results, joined before 324 uses details', async () => {
  const clock = createFakeClock();
  const state = createState();
  reduce(state, { type: 'signedIn', nick: 'alice', account: 'alice' });
  reduce(state, { type: 'join', channel: '#lab', nick: 'alice' });
  const listeners = [];
  const client = {
    state,
    subscribe: (fn) => listeners.push(fn),
    toast: () => {},
  };
  const errors = [];
  let release;
  const api = {
    channelDetails: () => new Promise((r) => {
      release = r;
    }),
    channelMembers: () => Promise.reject(Object.assign(new Error('boom'), { status: 500 })),
  };
  let changes = 0;
  const mod = createModeration({ client, api, timers: clock, onChange: () => changes++, onError: (e, what) => errors.push([e.status, what]) });
  // Concurrent loads share one request; a reset drops its answer.
  const a = mod.loadDetails();
  const b = mod.loadDetails();
  assert.equal(a, b);
  mod.reset();
  release({ channels: [{ name: '#lab', archived: true, description: 'late' }] });
  assert.equal(await a, false);
  assert.equal(mod.description('#lab'), '');

  // Before 324 the sidecar's archived flag counts for a joined channel.
  api.channelDetails = async () => ({ channels: [{ name: '#lab', archived: true, description: 'Lab' }] });
  assert.equal(await mod.loadDetails(), true);
  assert.equal(mod.isArchived('#lab'), true);
  reduce(state, { type: 'modeIs', channel: '#lab', modes: '+nt' });
  assert.equal(mod.isArchived('#lab'), false);
  // An unknown channel with live modes only.
  reduce(state, { type: 'join', channel: '#x', nick: 'alice' });
  getConversation(state, '#x').modes.add('A');
  assert.equal(mod.isArchived('#x'), true);

  api.channelDetails = async () => {
    throw Object.assign(new Error('down'), { status: 503 });
  };
  assert.equal(await mod.loadDetails(), false);
  assert.equal(await mod.loadMembers('#lab'), false);
  assert.deepEqual(errors, [[503, 'channel details'], [500, 'channel members']]);
  // A members request that lands after a reset is dropped.
  let resolveMembers;
  api.channelMembers = () => new Promise((r) => {
    resolveMembers = r;
  });
  const p = mod.loadMembers('#lab');
  await flush();
  assert.equal(mod.loadMembers('#lab'), p, 'one request at a time');
  mod.reset();
  resolveMembers({ members: [{ account: 'zed' }] });
  assert.equal(await p, false);
  assert.equal(mod.offlineMembers(getConversation(state, '#lab')).length, 0);
  // ready() false: nothing asked.
  const notReady = createModeration({ client, api, timers: clock, ready: async () => false });
  assert.equal(await notReady.loadMembers('#lab'), false);
  // A throwing listener path never breaks the client.
  for (const fn of listeners) fn(state, { type: 'memberLeft', channel: null, nick: null });
  for (const fn of listeners) fn(state, { type: 'unknown' });
  // Timers scheduled before a reset do nothing after it.
  let asked = 0;
  api.channelDetails = async () => {
    asked++;
    return { channels: [] };
  };
  mod.scheduleDetails();
  mod.reset();
  clock.advance(10_000);
  await flush();
  assert.equal(asked, 0);
  assert.ok(changes > 0);
  assert.ok(mod.rev > 0);
});

// ---------------------------------------------------------------- rendering

test('messages in an archived channel: no reaction button, reaction chips read-only', () => {
  const restore = installMiniDom();
  try {
    const msg = { id: 'm1', msgid: 'dsc1', author: 'bob', text: 'hi', time: Date.parse('2026-12-28T09:00:00Z'), kind: 'privmsg', reactions: [{ reaction: '👍', count: 1, accounts: ['carol'] }], replyCount: 0, edited: false, deleted: false, pinned: false };
    const actions = { react: () => {}, reply: () => {}, more: () => {}, toggleReaction: () => {}, openThread: () => {} };
    const find = (el, id) => {
      const out = [];
      const walk = (n) => {
        if (n.dataset && n.dataset.testid === id) out.push(n);
        for (const c of n.childNodes || []) walk(c);
      };
      walk(el);
      return out;
    };
    const open = messageNode(msg, true, { selfNick: 'alice', toolsOn: true, threadsOn: true, actions, now: Date.now() });
    assert.equal(find(open, 'msg-react').length, 1);
    assert.equal(find(open, 'reaction-add').length, 1);
    const ro = messageNode(msg, true, { selfNick: 'alice', toolsOn: true, threadsOn: true, actions, now: Date.now(), readOnly: true });
    assert.equal(find(ro, 'msg-react').length, 0);
    assert.equal(find(ro, 'reaction-add').length, 0);
    assert.equal(find(ro, 'msg-more').length, 1, 'copy link, forward, save stay');
    assert.equal(find(ro, 'reaction-chip')[0].getAttribute('disabled'), '');

    // Pins pane without Unpin.
    const box = document.createElement('div');
    renderPins(box, { items: [{ message: { msgid: 'dsc1', account: 'bob', text: 'x', ts: '2026-12-28T09:00:00Z' } }], loaded: true }, { now: Date.now(), onJump: () => {}, onUnpin: null });
    assert.equal(find(box, 'pin-remove').length, 0);
    renderPins(box, { items: [{ message: { msgid: 'dsc1', account: 'bob', text: 'x', ts: '2026-12-28T09:00:00Z' } }], loaded: true }, { now: Date.now(), onJump: () => {}, onUnpin: () => {} });
    assert.equal(find(box, 'pin-remove').length, 1);
  } finally {
    restore?.();
  }
});
