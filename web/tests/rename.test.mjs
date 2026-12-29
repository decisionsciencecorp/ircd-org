// Channel rename (slice 22): core/rename.js helpers, the IRC controller's
// RENAME / FAIL RENAME / FAIL JOIN CHANNEL_RENAMED / 470 handling, the
// stores that rekey (channel memory, drafts, sections, moderation, visits),
// /rename, and features.js wiring against the fake sidecar.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import { createClient } from '../public/js/core/client.js';
import { createDraftStore, draftKey } from '../public/js/core/drafts.js';
import { createFeatures } from '../public/js/core/features.js';
import {
  canRename,
  checkNewName,
  createAliases,
  MAX_ALIASES,
  RENAME_CAP,
  RENAME_TEXT,
  rekeyMap,
  rekeySet,
  renamedText,
  renameFailText,
  renameInSections,
  renameState,
} from '../public/js/core/rename.js';
import { createSectionStore } from '../public/js/core/sections.js';
import { parseSlash, runSlash } from '../public/js/core/slash.js';
import { createState, getConversation, reduce } from '../public/js/core/state.js';
import { createChannelMemory, memoryStorage } from '../public/js/core/storage.js';
import { createVisits } from '../public/js/core/switcher.js';
import { openPermalink } from '../public/js/core/permalink.js';
import { createFakeClock, socketFactory } from './helpers/fakes.mjs';
import { createFakeSidecar, flush, settle } from './helpers/fake-sidecar.mjs';

const HTTPS = { protocol: 'https:', host: 'chat.test' };
const LS = `:srv CAP * LS :message-tags server-time account-tag batch sasl=PLAIN draft/chathistory echo-message ${RENAME_CAP}`;
const ORG_005 = ':srv 005 alice :CASEMAPPING=ascii CHANTYPES=# PREFIX=(o)@ NICKLEN=30 CHANMODES=b,,,ntiA CHANNELLEN=50 :are supported by this server';

// ---------------------------------------------------------------- pure helpers

test('checkNewName: normalizes, refuses empty, same, group DMs; allows case-only', () => {
  assert.deepEqual(checkNewName('#old', ''), { ok: false, error: RENAME_TEXT.empty });
  assert.deepEqual(checkNewName('#old', ' # '), { ok: false, error: RENAME_TEXT.empty });
  assert.deepEqual(checkNewName('#old', null), { ok: false, error: RENAME_TEXT.empty });
  assert.deepEqual(checkNewName('#old', 'new'), { ok: true, name: '#new' });
  assert.deepEqual(checkNewName('#old', '#new'), { ok: true, name: '#new' });
  assert.deepEqual(checkNewName('#old', '#old'), { ok: false, error: RENAME_TEXT.same });
  assert.deepEqual(checkNewName('#old', '#Old'), { ok: true, name: '#Old' }, 'case-only rename');
  assert.deepEqual(checkNewName('#old', '#gdm-x'), { ok: false, error: RENAME_TEXT.groupDm });
  assert.deepEqual(checkNewName('#gdm-x', '#y'), { ok: false, error: RENAME_TEXT.groupDm });
  const sp = checkNewName('#old', 'big news');
  assert.equal(sp.ok, true);
  assert.ok(!/\s/.test(sp.name));
});

test('canRename: channel, not group DM, cap, joined, not archived, operator', () => {
  const conv = { type: 'channel', name: '#x', joined: true };
  assert.deepEqual(canRename(conv, { op: true }), { ok: true });
  assert.equal(canRename(null).error, RENAME_TEXT.invalid);
  assert.equal(canRename({ type: 'dm', name: 'bob' }).error, RENAME_TEXT.invalid);
  assert.equal(canRename({ ...conv, name: '#gdm-abc' }, { op: true }).error, RENAME_TEXT.groupDm);
  assert.equal(canRename(conv, { op: true, cap: false }).error, RENAME_TEXT.noCap);
  assert.equal(canRename({ ...conv, joined: false }, { op: true }).error, RENAME_TEXT.notJoined);
  assert.equal(canRename(conv, { op: true, archived: true }).error, RENAME_TEXT.archived);
  assert.equal(canRename(conv).error, RENAME_TEXT.notOp);
});

test('renameFailText: plain words for every server refusal', () => {
  const f = (code, desc, old = '#a', nw = '#b') => renameFailText(['RENAME', code, old, nw, desc]);
  assert.equal(f('CHANNEL_NAME_IN_USE', 'Channel name is in use'), RENAME_TEXT.taken('#b'));
  assert.equal(f('CHANNEL_NAME_IN_USE', 'x', '#a', '*'), RENAME_TEXT.taken('that name'));
  assert.equal(f('CANNOT_RENAME', 'Group direct message channels cannot be renamed'), RENAME_TEXT.groupDm);
  assert.equal(f('CANNOT_RENAME', 'Archived channels cannot be renamed'), RENAME_TEXT.archived);
  assert.equal(f('CANNOT_RENAME', 'Invalid channel name'), RENAME_TEXT.invalid);
  assert.equal(f('CANNOT_RENAME', 'The channel already has that name'), RENAME_TEXT.same);
  assert.match(f('CANNOT_RENAME', 'Reason too long'), /reason is too long/);
  assert.match(f('CANNOT_RENAME', 'Invalid reason'), /control characters/);
  assert.equal(f('CANNOT_RENAME', 'Something odd'), '#a could not be renamed. Something odd.');
  assert.equal(f('CANNOT_RENAME', 'Done!', '*'), 'The channel could not be renamed. Done.');
  assert.equal(renameFailText(['RENAME', 'X', '#a']), '#a could not be renamed.');
  assert.equal(renameFailText(null), 'The channel could not be renamed.');
});

test('renamedText', () => {
  assert.equal(renamedText({ by: 'alice', from: '#old', to: '#new' }), 'alice renamed #old to #new');
  assert.equal(renamedText({ self: true, from: '#old', to: '#new', reason: ' tidy ' }), 'You renamed #old to #new (tidy)');
  assert.equal(renamedText({ from: '#a', to: '#b' }), 'Someone renamed #a to #b');
  assert.equal(renamedText().startsWith('Someone renamed'), true);
});

test('rekeyMap / rekeySet', () => {
  const m = new Map([['a', 1], ['b', 2]]);
  assert.equal(rekeyMap(m, 'a', 'b'), true);
  assert.deepEqual([...m], [['b', 1]], 'the moved value wins');
  assert.equal(rekeyMap(m, 'zz', 'y'), false);
  assert.equal(rekeyMap(m, 'b', 'b'), false);
  assert.equal(rekeyMap(null, 'a', 'b'), false);
  const s = new Set(['a']);
  assert.equal(rekeySet(s, 'a', 'c'), true);
  assert.deepEqual([...s], ['c']);
  assert.equal(rekeySet(s, 'a', 'c'), false);
  assert.equal(rekeySet(null, 'a', 'c'), false);
});

test('renameInSections: in place, deduped, same array when untouched', () => {
  const list = [
    { id: 's1', name: 'Work', collapsed: false, convs: ['#old', '@bob', '#new'] },
    { id: 's2', name: 'Fun', collapsed: false, convs: ['#fun'] },
    null,
  ];
  const next = renameInSections(list, '#OLD', '#new');
  assert.notEqual(next, list);
  assert.deepEqual(next[0].convs, ['#new', '@bob']);
  assert.equal(next[1], list[1]);
  assert.equal(renameInSections(list, '#nope', '#x'), list);
  assert.equal(renameInSections(list, '#a', '#A'), list, 'case-only: same label');
  assert.equal(renameInSections(null, '#a', '#b'), null);
});

test('aliases: chains flatten, rename back releases, load, bound', () => {
  const a = createAliases();
  assert.equal(a.add('#a', '#b'), true);
  assert.equal(a.add('#b', '#c'), true);
  assert.equal(a.resolve('#A'), '#c');
  assert.equal(a.resolve('#b'), '#c');
  assert.equal(a.resolve('#c'), null);
  // Back to #a: #a is current again; #c is now an alias of #a.
  a.add('#c', '#a');
  assert.equal(a.resolve('#a'), null);
  assert.equal(a.resolve('#b'), '#a');
  assert.equal(a.resolve('#c'), '#a');
  assert.equal(a.add('nick', '#x'), false);
  assert.equal(a.resolve('nick'), null);
  a.add('#x', '#X'); // case-only: no alias
  assert.equal(a.resolve('#x'), null);
  a.clear();
  assert.equal(a.size, 0);
  a.load([{ old: '#p', channel: '#q' }, { old: 1 }, null]);
  a.load('nope');
  assert.equal(a.resolve('#p'), '#q');
  for (let i = 0; i < MAX_ALIASES + 5; i++) a.add(`#o${i}`, `#n${i}`);
  assert.equal(a.size, MAX_ALIASES);
});

test('renameState: conversation, active key, typing, invites, side state move', () => {
  const state = createState();
  reduce(state, { type: 'signedIn', nick: 'alice', account: 'alice' });
  reduce(state, { type: 'join', channel: '#Old', nick: 'alice', focus: true });
  const conv = getConversation(state, '#old');
  state.typing.set('#old', new Map());
  state.typing.set('#old\u0000root1', new Map());
  state.typing.set('#other', new Map());
  state.invites = [{ id: 1, channel: '#OLD', from: 'bob' }, { id: 2, channel: '#x', from: 'bob' }];
  const side = state.side;
  side.members.add('#old');
  side.mutes.set('#old', { muted: true });
  side.notifyLevels.set('#old', { conv: '#old', level: 'all' });
  side.thread = { key: '#old', root: 'r' };
  side.highlight = { key: '#old', msgid: 'm' };
  side.uploads = [{ id: 'u', key: '#old' }, { id: 'v', key: '#zzz' }];
  side.pins = { ...side.pins, key: '#old' };
  side.files = { ...side.files, key: '#zzz' };
  reduce(state, { type: 'rename', from: '#Old', to: '#New', text: 'bob renamed #Old to #New', time: 1 });
  assert.equal(getConversation(state, '#new'), conv);
  assert.equal(state.conversations.has('#old'), false);
  assert.equal(conv.name, '#New');
  assert.equal(conv.key, '#new');
  assert.equal(conv.log.items.at(-1).text, 'bob renamed #Old to #New');
  assert.equal(state.activeKey, '#new');
  assert.deepEqual([...state.typing.keys()].sort(), ['#new', '#new\u0000root1', '#other']);
  assert.equal(state.invites[0].channel, '#New');
  assert.equal(state.invites[1].channel, '#x');
  assert.equal(side.members.has('#old'), false);
  assert.equal(side.members.has('#new'), false, 'waits for the sidecar');
  assert.equal(side.mutes.get('#new').muted, true);
  assert.equal(side.notifyLevels.get('#new').conv, '#new');
  assert.equal(side.thread.key, '#new');
  assert.equal(side.highlight.key, '#new');
  assert.deepEqual(side.uploads.map((u) => u.key), ['#new', '#zzz']);
  assert.equal(side.pins.key, '#new');
  assert.equal(side.files.key, '#zzz');

  // Case-only: same key, new spelling.
  const r = renameState(state, '#New', '#NEW');
  assert.equal(r.from, r.to);
  assert.equal(conv.name, '#NEW');
  // Unknown channel: nothing open.
  assert.equal(renameState(state, '#nope', '#nah').conv, null);
});

// ---------------------------------------------------------------- stores

test('channel memory: rename keeps the place, dedupes, reports', () => {
  const mem = createChannelMemory(memoryStorage());
  mem.add('alice', '#a');
  mem.add('alice', '#old');
  mem.add('alice', '#c');
  assert.equal(mem.rename('alice', '#OLD', '#new'), true);
  assert.deepEqual(mem.load('alice'), ['#a', '#new', '#c']);
  mem.add('alice', '#d');
  assert.equal(mem.rename('alice', '#a', '#d'), true, 'into a remembered name: kept once');
  assert.deepEqual(mem.load('alice'), ['#d', '#new', '#c']);
  assert.equal(mem.rename('alice', '#zzz', '#y'), false);
  assert.equal(mem.rename('alice', '#new', '#New'), true, 'case-only takes the spelling');
  assert.deepEqual(mem.load('alice'), ['#d', '#New', '#c']);
});

test('drafts: rename moves composer and thread drafts; the newer one wins a clash', () => {
  let t = Date.parse('2026-12-29T10:00:00Z');
  const store = createDraftStore({ storage: memoryStorage(), now: () => t });
  store.load('alice');
  store.set('#old', null, 'composer text');
  store.set('#old', 'root1', 'thread text');
  store.synced(draftKey('#old', 'root1'), 'thread text');
  t += 1000;
  store.set('#new', 'root1', 'newer text there');
  t -= 5000;
  const moved = store.rename('#OLD', '#new');
  assert.deepEqual(moved.map(([a, b]) => [a, b]).sort(), [
    [draftKey('#old', null), draftKey('#new', null)],
    [draftKey('#old', 'root1'), draftKey('#new', 'root1')],
  ]);
  assert.equal(store.text('#new'), 'composer text');
  assert.equal(store.entry(draftKey('#new')).dirty, true, 'unsynced stays unsynced');
  assert.equal(store.text('#new', 'root1'), 'newer text there');
  assert.equal(store.text('#old'), '');
  assert.deepEqual(store.rename('#a', '#a'), []);
  assert.deepEqual(store.rename('', '#a'), []);
  // A newer moved draft replaces an older one under the new label.
  store.set('#p', null, 'old p');
  t += 60_000;
  store.set('#q', null, 'newer q');
  store.rename('#q', '#p');
  assert.equal(store.text('#p'), 'newer q');
});

test('sections: renameConv moves the label without a PUT', async () => {
  const puts = [];
  const api = {
    sidebarSections: async () => ({ sections: [{ id: 's1', name: 'Work', collapsed: false, convs: ['#old', '@bob'] }] }),
    putSidebarSections: async (list) => {
      puts.push(list);
      return { sections: list };
    },
  };
  let changes = 0;
  const store = createSectionStore({ api, onChange: () => changes++ });
  await store.load();
  const before = changes;
  assert.equal(store.renameConv('#old', '#new'), true);
  assert.deepEqual(store.list[0].convs, ['#new', '@bob']);
  assert.ok(changes > before);
  assert.equal(store.renameConv('#zzz', '#y'), false);
  assert.equal(puts.length, 0);
  assert.equal(store.sectionOf('#new')?.id, 's1');
});

test('visits: a renamed channel keeps its place', () => {
  const v = createVisits();
  v.visit('#a');
  v.visit('#new');
  v.visit('#old');
  v.rename('#old', '#new');
  assert.deepEqual(v.list(), ['#new', '#a']);
  v.rename('#x', '#x');
  v.rename(null, '#x');
  assert.deepEqual(v.list(), ['#new', '#a']);
});

// ---------------------------------------------------------------- /rename

test('/rename: usage, channel only, group DMs, not connected, features and client paths', () => {
  const sent = [];
  const client = { isReady: () => true, rename: (c, n, r) => (sent.push([c, n, r]), true) };
  const chan = { type: 'channel', name: '#old', joined: true };
  const run = (line, ctx) => runSlash(parseSlash(line), { client, conversation: chan, ...ctx });
  assert.match(run('/rename').error, /Usage: \/rename/);
  assert.match(run('/rename #x', { conversation: null }).error, /Open a conversation/);
  assert.match(run('/rename #x', { conversation: { type: 'dm', name: 'bob' } }).error, /only works in a channel/);
  assert.equal(run('/rename #x', { conversation: { type: 'channel', name: '#gdm-1', joined: true } }).error, RENAME_TEXT.groupDm);
  assert.match(run('/rename #x', { client: { ...client, isReady: () => false } }).error, /Not connected/);
  assert.deepEqual(run('/rename #new  tidy up'), { ok: true });
  assert.deepEqual(sent.at(-1), ['#old', '#new', 'tidy up']);
  assert.equal(run('/rename #old').error, RENAME_TEXT.same);
  assert.match(run('/rename #x', { client: { isReady: () => true } }).error, /could not be sent/);
  const viaFeatures = { renameChannel: () => ({ ok: false, error: RENAME_TEXT.notOp }) };
  assert.equal(run('/rename #x', { rename: viaFeatures }).error, RENAME_TEXT.notOp);
  assert.deepEqual(run('/rename #x', { rename: { renameChannel: () => ({ ok: true, name: '#x' }) } }), { ok: true });
  assert.match(run('/rename #x', { rename: { renameChannel: () => null } }).error, /could not be sent/);
});

// ---------------------------------------------------------------- controller + features

function renameSidecar() {
  const sc = createFakeSidecar();
  sc.channels = ['#general', '#old'];
  sc.renames = [];
  sc.details = new Map([
    ['#old', { name: '#old', archived: false, archived_at: null, archived_by: null, description: 'The old one', is_op: true }],
  ]);
  sc.on('GET', '/v1/channels/details', () => ({ channels: [...sc.details.values()] }));
  sc.on('GET', '/v1/channels/renames', () => (sc.renamesMissing ? { status: 404, body: { error: 'not found' } } : { renames: sc.renames }));
  /** What the sidecar does when it ingests RENAME. */
  sc.ingestRename = (from, to) => {
    sc.channels = sc.channels.map((c) => (c === from ? to : c));
    sc.renames.push({ old: from, channel: to, renamed_at: '2026-12-29T11:00:00.000Z', renamed_by: 'alice' });
    for (const d of sc.drafts) if (d.conv === from) d.conv = to;
    const det = sc.details.get(from);
    if (det) {
      sc.details.delete(from);
      sc.details.set(to, { ...det, name: to });
    }
  };
  return sc;
}

async function boot({ sc = renameSidecar(), ls = LS, apiEnabled = true, storage = memoryStorage() } = {}) {
  const clock = createFakeClock();
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch, setTimeout: clock.setTimeout });
  const sf = socketFactory();
  const client = createClient({
    config: { workspace: 'Org chat', ircUrl: '/irc', apiUrl: '/api', defaultChannels: [], allowInsecure: false, apiEnabled },
    location: HTTPS,
    createSocket: sf.create,
    storage,
    timers: clock,
    now: clock.now,
    random: () => 1,
    pacing: { limit: 10_000 },
  });
  const events = [];
  client.subscribe((_s, ev) => events.push(ev));
  const features = createFeatures({ client, api, timers: clock, now: clock.now, location: HTTPS, isVisible: () => true, storage });
  assert.equal(features.signIn('alice', 'pw'), true);
  const s = sf.sockets[0];
  s.open();
  s.recv(ls);
  const req = s.sent.find((l) => l.startsWith('CAP REQ'));
  s.recv(`:srv CAP * ACK :${req.slice('CAP REQ :'.length)}`);
  s.recv('AUTHENTICATE +');
  s.recv(':srv 900 * alice!alice@dsc.local alice :You are now logged in as alice');
  s.recv(':srv 903 * :SASL authentication successful');
  s.recv(':srv 001 alice :Welcome');
  s.recv(ORG_005);
  for (const c of ['#general', '#old']) {
    s.recv(`@account=alice :alice!alice@dsc.local JOIN ${c}`);
    s.recv(`:srv 353 alice = ${c} :@alice bob`);
    s.recv(`:srv 366 alice ${c} :End of /NAMES list.`);
    s.recv(`:srv 324 alice ${c} +nt`);
  }
  await settle(clock, 1000);
  return { clock, sc, api, client, features, s, sf, events, storage, state: client.state, lastToast: () => client.state.toasts.at(-1)?.text };
}

test('RENAME from another operator: state, draft, memory, aliases, and a catch-up once ingested', async () => {
  const t = await boot();
  const { client, features, state, s, sc, clock } = t;
  client.setActive('#old');
  features.setDraft('#old', 'half-typed message');
  await settle(clock, 100);
  assert.equal(features.draft('#old'), 'half-typed message');
  assert.equal(features.canRename('#old').ok, true);

  s.recv('@msgid=r1;time=2026-12-29T11:00:00.000Z :bob!bob@dsc.local RENAME #old #new :tidy');
  const conv = getConversation(state, '#new');
  assert.ok(conv);
  assert.equal(state.activeKey, '#new');
  assert.equal(conv.log.items.at(-1).text, 'bob renamed #old to #new (tidy)');
  assert.equal(features.draft('#new'), 'half-typed message');
  assert.equal(features.draft('#old'), '');
  assert.equal(features.resolveChannel('#old'), '#new');
  assert.equal(features.resolveChannel('@bob'), '@bob');
  const ev = t.events.find((e) => e.type === 'renamed');
  assert.deepEqual({ ...ev }, { type: 'renamed', from: '#old', to: '#new', by: 'bob', self: false, redirect: false });
  assert.deepEqual(JSON.parse(t.storage.getItem('ircd-chat:v1:channels:alice')), ['#general', '#new']);
  assert.equal(features.moderation.description('#new'), 'The old one');

  // The sidecar lags: until it lists #new, membership is unknown, then everything reloads.
  assert.equal(state.side.members.has('#new'), false);
  await settle(clock, 400);
  sc.ingestRename('#old', '#new');
  await settle(clock, 5000);
  assert.equal(state.side.members.has('#new'), true);
  assert.ok(sc.callsTo('GET', '/v1/channels/renames').length >= 2);
  assert.equal(features.draft('#new'), 'half-typed message');
  assert.equal(features.openConversation('#old'), true, 'an old label opens the new channel');
  assert.equal(state.activeKey, '#new');
});

test('the channel-rename change hint catches up; a feed reset only reloads aliases', async () => {
  const sc = renameSidecar();
  const feed = { seq: 0, waiting: [] };
  sc.on('GET', '/v1/changes', (req) => {
    if (!req.query.get('since')) return { cursor: `b1-${feed.seq}`, changes: [] };
    return new Promise((resolve) => feed.waiting.push(resolve));
  });
  const emit = (body) => {
    feed.seq += 1;
    for (const w of feed.waiting.splice(0)) w({ cursor: `b1-${feed.seq}`, ...body });
  };
  const t = await boot({ sc });
  // Another session's sidecar ingested a rename this tab has not seen on IRC yet.
  sc.ingestRename('#old', '#new');
  const before = sc.callsTo('GET', '/v1/channels').length;
  emit({ changes: [{ topic: 'channel-rename', conv: '#new' }] });
  await settle(t.clock, 300);
  assert.ok(sc.callsTo('GET', '/v1/channels').length > before);
  assert.equal(t.features.resolveChannel('#old'), '#new');
  assert.equal(t.state.side.members.has('#new'), true);
  const renames = sc.callsTo('GET', '/v1/channels/renames').length;
  emit({ reset: true });
  await settle(t.clock, 300);
  assert.ok(sc.callsTo('GET', '/v1/channels/renames').length > renames);
});

test('own rename via renameChannel: sends RENAME, checks names, FAIL and 482 in plain words', async () => {
  const t = await boot();
  const { client, features, s, state } = t;
  const conv = getConversation(state, '#old');
  assert.deepEqual(features.renameChannel(conv, ''), { ok: false, error: RENAME_TEXT.empty });
  assert.equal(features.renameChannel(conv, '#general').ok, false, 'a channel we are in has that name');
  const res = features.renameChannel(conv, 'better name', 'reason here');
  assert.equal(res.ok, true);
  assert.equal(s.last(), `RENAME #old ${res.name} :reason here`);
  assert.equal(client.rename('#old', '#x'), true);
  assert.equal(s.last(), 'RENAME #old #x');
  assert.equal(client.rename('#old', 'bad name'), false);
  assert.equal(client.rename('nick', '#x'), false);

  s.recv(':srv FAIL RENAME CHANNEL_NAME_IN_USE #old #x :Channel name is already in use');
  assert.equal(t.lastToast(), RENAME_TEXT.taken('#x'));
  s.recv(':srv FAIL RENAME CANNOT_RENAME #old #x :Archived channels cannot be renamed');
  assert.equal(t.lastToast(), RENAME_TEXT.archived);
  client.rename('#old', '#y');
  s.recv(':srv 482 alice #old :You\'re not channel operator');
  assert.equal(t.lastToast(), 'Only channel operators can rename #old.');

  // Our own echo: "You renamed …".
  s.recv('@msgid=r2;time=2026-12-29T11:00:00.000Z :alice!alice@dsc.local RENAME #old #Fresh');
  assert.equal(getConversation(state, '#fresh').log.items.at(-1).text, 'You renamed #old to #Fresh');
  assert.equal(t.events.filter((e) => e.type === 'renamed').at(-1).self, true);
  // Case-only rename: same key, new spelling, aliases unchanged.
  s.recv(':alice!alice@dsc.local RENAME #Fresh #FRESH');
  assert.equal(getConversation(state, '#fresh').name, '#FRESH');
  assert.equal(features.resolveChannel('#fresh'), '#fresh');
  // Malformed lines are ignored.
  s.recv(':bob!bob@dsc.local RENAME nick #x');
  s.recv(':bob!bob@dsc.local RENAME #FRESH');
  assert.ok(getConversation(state, '#fresh'));
});

test('non-operators, archived channels, group DMs and servers without the cap cannot rename', async () => {
  const t = await boot();
  const { features, s, state } = t;
  s.recv(':srv MODE #old -o alice');
  assert.equal(features.canRename('#old').error, RENAME_TEXT.notOp);
  assert.equal(features.renameChannel('#old', '#x').error, RENAME_TEXT.notOp);
  s.recv(':srv MODE #old +o alice');
  s.recv(':srv MODE #old +A');
  await flush();
  assert.equal(features.canRename('#old').error, RENAME_TEXT.archived);
  assert.equal(features.canRename(null).ok, false);
  assert.ok(getConversation(state, '#general'));

  const noCap = await boot({ ls: LS.replace(` ${RENAME_CAP}`, '') });
  assert.equal(noCap.features.canRename('#old').error, RENAME_TEXT.noCap);
  assert.equal(noCap.client.rename('#old', '#x'), false);
  assert.equal(noCap.lastToast(), 'This server cannot rename channels.');
});

test('FAIL JOIN CHANNEL_RENAMED and 470 redirect remembered channels', async () => {
  const storage = memoryStorage();
  storage.setItem('ircd-chat:v1:channels:alice', JSON.stringify(['#gone']));
  const t = await boot({ storage });
  const { s, state, client } = t;
  assert.ok(s.sent.includes('JOIN #gone'));
  s.recv(':srv FAIL JOIN CHANNEL_RENAMED #gone #here :Channel has been renamed');
  assert.equal(s.last(), 'JOIN #here');
  assert.match(t.lastToast(), /#gone is now called #here/);
  assert.deepEqual(JSON.parse(storage.getItem('ircd-chat:v1:channels:alice')).includes('#here'), true);
  assert.equal(t.features.resolveChannel('#gone'), '#here');
  // Without the cap the server forwards (470) and joins us itself: no JOIN from us.
  const before = s.sent.length;
  client.join('#older');
  s.recv(':srv 470 alice #older #newer :Forwarding to another channel');
  assert.equal(s.sent.slice(before).filter((l) => l.startsWith('JOIN')).join(), 'JOIN #older');
  s.recv('@account=alice :alice!alice@dsc.local JOIN #newer');
  assert.equal(state.activeKey, '#newer', 'the pending focus follows the redirect');
  // Malformed redirects are ignored.
  s.recv(':srv FAIL JOIN CHANNEL_RENAMED #a :x');
  s.recv(':srv FAIL JOIN CHANNEL_RENAMED #a #b,#c :x');
  assert.equal(getConversation(state, '#b,#c'), null);
});

test('drafts saved under the old name on the sidecar count under the new one; 404 renames route is fine', async () => {
  const sc = renameSidecar();
  sc.renamesMissing = true;
  const t = await boot({ sc });
  t.s.recv(':bob!bob@dsc.local RENAME #old #new');
  sc.drafts.push({ account: 'alice', conv: '#old', reply_to: null, text: 'server draft', updated_at: '2026-12-29T11:00:00.000Z' });
  await settle(t.clock, 400);
  sc.renamesMissing = false;
  sc.ingestRename('#old', '#new');
  sc.drafts.push({ account: 'alice', conv: '#old', reply_to: 'r9', text: 'late', updated_at: '2026-12-29T11:00:01.000Z' });
  await settle(t.clock, 5000);
  assert.equal(t.features.draft('#new'), 'server draft');
  assert.equal(t.features.draft('#new', 'r9'), 'late');
});

test('permalinks to an earlier channel name open the current channel', async () => {
  const opened = [];
  const deps = {
    hasApi: () => true,
    resolveAlias: (l) => (l === '#old' ? '#new' : l),
    conversation: () => ({ joined: true }),
    isMember: () => true,
    waitJoined: async () => true,
    openConversation: (l) => (opened.push(l), true),
  };
  const res = await openPermalink({ conv: '#old', msgid: null, root: null }, deps);
  assert.equal(res.ok, true);
  assert.deepEqual(opened, ['#new']);
});
