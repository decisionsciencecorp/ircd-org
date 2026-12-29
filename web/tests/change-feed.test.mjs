// Integration: features.js with the change feed (GET /v1/changes) on the
// fake sidecar: the cursor before the first loads, per-topic refetches,
// X-Dsc-Client on writes, pause while hidden, sign-out, reset, and the 404
// fallback of an older sidecar.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import { createClient } from '../public/js/core/client.js';
import { CHANGES_WAIT_S } from '../public/js/core/changes.js';
import { createFeatures, UNREAD_HOLD_MS } from '../public/js/core/features.js';
import { DRAFT_SYNC_MS } from '../public/js/core/drafts.js';
import { memoryStorage } from '../public/js/core/storage.js';
import { createFakeClock, socketFactory } from './helpers/fakes.mjs';
import { createFakeSidecar, flush, settle } from './helpers/fake-sidecar.mjs';

const HTTPS = { protocol: 'https:', host: 'chat.test' };
const LS = ':srv CAP * LS :message-tags server-time account-tag batch sasl=PLAIN draft/chathistory echo-message';

/** A controllable /v1/changes: long polls wait until emit() or reset(). */
function installFeed(sc, { off = false } = {}) {
  const feed = { seq: 0, boot: 'b1', waiting: [], off };
  feed.cursor = () => `${feed.boot}-${feed.seq}`;
  sc.on('GET', '/v1/changes', (req) => {
    if (feed.off) return { status: 404, body: { error: 'not found' } };
    if (!req.query.get('since')) return { cursor: feed.cursor(), changes: [] };
    return new Promise((resolve, reject) => {
      const w = { req, resolve };
      feed.waiting.push(w);
      req.init.signal?.addEventListener('abort', () => {
        feed.waiting = feed.waiting.filter((x) => x !== w);
        reject(new TypeError('aborted'));
      });
    });
  });
  feed.emit = (changes) => {
    feed.seq += 1;
    for (const w of feed.waiting.splice(0)) w.resolve({ cursor: feed.cursor(), changes });
  };
  feed.reset = () => {
    feed.boot = 'b2';
    for (const w of feed.waiting.splice(0)) w.resolve({ cursor: feed.cursor(), reset: true });
  };
  return feed;
}

async function boot({ off = false, storage = null, hidden = false } = {}) {
  const clock = createFakeClock();
  const sc = createFakeSidecar();
  const feed = installFeed(sc, { off });
  // Routes the shared fake does not have.
  sc.on('GET', '/v1/pins', (req) => ({ conv: req.query.get('conv'), pins: [] }));
  sc.on('GET', '/v1/saves', () => ({ saves: [], has_more: false }));
  sc.on('GET', '/v1/channels/details', () => ({ channels: [{ name: '#general', archived: false, description: '', is_op: true }] }));
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch, setTimeout: clock.setTimeout });
  const sf = socketFactory();
  const client = createClient({
    config: { workspace: 'Org chat', ircUrl: '/irc', apiUrl: '/api', defaultChannels: [], allowInsecure: false, apiEnabled: true },
    location: HTTPS,
    createSocket: sf.create,
    storage: memoryStorage(),
    timers: clock,
    now: clock.now,
    random: () => 1,
    pacing: { limit: 10_000 },
  });
  let isHidden = hidden;
  const logs = [];
  const features = createFeatures({
    client,
    api,
    timers: clock,
    now: clock.now,
    location: HTTPS,
    logger: (...a) => logs.push(a),
    storage,
    isHidden: () => isHidden,
    clientId: 'tab-one',
  });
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
  s.recv(':srv 005 alice CHATHISTORY=200 PREFIX=(o)@ :are supported');
  s.recv('@account=alice :alice!alice@dsc.local JOIN #general');
  s.recv(':srv 353 alice = #general :@alice bob carol');
  s.recv(':srv 366 alice #general :End of /NAMES list.');
  await settle(clock, 1000);
  return {
    clock,
    s,
    sc,
    feed,
    api,
    client,
    features,
    state: client.state,
    logs,
    count: (method, path) => sc.callsTo(method, path).length,
    setHidden(v) {
      isHidden = v;
      features.setVisible(!v);
    },
    /** Emit hints and let the refetches run. */
    async emit(changes) {
      feed.emit(changes);
      await settle(clock, 200);
    },
  };
}

test('the cursor is taken before the first loads; one long poll stays open', async () => {
  const t = await boot();
  const calls = t.sc.calls.map((c) => `${c.method} ${c.path}`);
  const prime = calls.indexOf('GET /v1/changes');
  assert.ok(prime >= 0, 'primed');
  assert.ok(prime < calls.indexOf('GET /v1/people'), 'before the first loads');
  const polls = t.sc.callsTo('GET', '/v1/changes');
  assert.equal(polls[0].query.get('since'), null);
  const open = polls[polls.length - 1];
  assert.equal(open.query.get('since'), 'b1-0');
  assert.equal(open.query.get('wait'), String(CHANGES_WAIT_S));
  assert.equal(open.query.get('client'), 'tab-one');
  assert.equal(t.feed.waiting.length, 1, 'exactly one poll waits');
  assert.equal(t.state.side.changeFeed, 'live');
  assert.equal(t.api.clientId, 'tab-one');

  // Writes name this tab; reads do not.
  t.features.setDraft('#general', 'typing…');
  await settle(t.clock, DRAFT_SYNC_MS + 100);
  const put = t.sc.callsTo('PUT', '/v1/drafts').pop();
  assert.equal(put.headers['x-dsc-client'], 'tab-one');
  assert.equal(t.sc.callsTo('GET', '/v1/people')[0].headers['x-dsc-client'], undefined);

  // Each answer opens the next poll from its cursor.
  await t.emit([]);
  const last = t.sc.callsTo('GET', '/v1/changes').pop();
  assert.equal(last.query.get('since'), 'b1-1');
  assert.equal(t.feed.waiting.length, 1);
});

test('each topic refetches only its own data', async () => {
  const t = await boot();
  const seen = [];
  const off = t.features.onChanges((g) => seen.push([...g.keys()]));
  const expect = [
    ['profiles', 'GET', '/v1/profiles'],
    ['presence-dnd', 'GET', '/v1/people'],
    ['channel-meta', 'GET', '/v1/channels/details'],
    ['groups', 'GET', '/v1/groups'],
    ['notify-levels', 'GET', '/v1/notify-levels'],
    ['follows', 'GET', '/v1/threads/following'],
    ['sections', 'GET', '/v1/sidebar/sections'],
    ['read', 'GET', '/v1/unread'],
    ['read', 'GET', '/v1/activity'],
    ['mutes', 'GET', '/v1/mutes'],
    ['prefs', 'GET', '/v1/preferences/notifications'],
    ['drafts', 'GET', '/v1/drafts'],
  ];
  for (const [topic, method, path] of expect) {
    const before = t.count(method, path);
    const profilesBefore = t.count('GET', '/v1/profiles');
    await t.emit([{ topic }]);
    assert.equal(t.count(method, path), before + 1, `${topic} -> ${method} ${path}`);
    if (topic !== 'profiles') assert.equal(t.count('GET', '/v1/profiles'), profilesBefore, `${topic} leaves profiles alone`);
  }
  assert.deepEqual(seen[0], ['profiles'], 'listeners get every batch');
  off();
  await t.emit([{ topic: 'emoji' }]);
  assert.equal(seen.length, expect.length, 'unsubscribed');

  // Nothing open for these: no request.
  const saves = t.count('GET', '/v1/saves');
  const gdms = t.count('GET', '/v1/group-dms');
  await t.emit([{ topic: 'saves' }, { topic: 'group-dms', conv: '#gdm-x' }, { topic: 'scheduled' }]);
  assert.equal(t.count('GET', '/v1/saves'), saves);
  assert.equal(t.count('GET', '/v1/group-dms'), gdms);
  // Saved open: reloaded.
  await t.features.loadSaves();
  await t.emit([{ topic: 'saves' }]);
  assert.equal(t.count('GET', '/v1/saves'), saves + 2);
});

test('conversation topics refetch only the open conversation', async () => {
  const t = await boot();
  t.client.setActive('#general');
  await settle(t.clock, 2000);
  const bookmarks = t.count('GET', '/v1/bookmarks');
  assert.ok(bookmarks >= 1, 'the bar loaded');
  const tags = t.count('GET', '/v1/channels/([^/]+)/tags');
  await t.emit([{ topic: 'bookmarks', conv: '#random' }, { topic: 'pins', conv: '@bob' }]);
  assert.equal(t.count('GET', '/v1/bookmarks'), bookmarks, 'another conversation');
  assert.equal(t.count('GET', '/v1/channels/([^/]+)/tags'), tags);
  await t.emit([{ topic: 'bookmarks', conv: '#General' }, { topic: 'pins', conv: '#general' }]);
  assert.equal(t.count('GET', '/v1/bookmarks'), bookmarks + 1);
  // Pins: the message pin marks; the Pins tab too once it is open.
  const pins = t.count('GET', '/v1/pins');
  await t.features.loadPins('#general');
  await t.emit([{ topic: 'pins', conv: '#general' }]);
  assert.equal(t.count('GET', '/v1/pins'), pins + 2);
});

test('a prefs hint never rewrites quiet_tz (no ping-pong between devices)', async () => {
  const t = await boot();
  await t.api.putNotificationPrefs({ quiet_start: '22:00', quiet_end: '07:00', quiet_tz: '+13:45' });
  const puts = t.count('PUT', '/v1/preferences/notifications');
  await t.emit([{ topic: 'prefs' }]);
  assert.equal(t.count('PUT', '/v1/preferences/notifications'), puts);
  assert.equal(t.state.side.notify.prefs.quiet_tz, '+13:45');
});

test('drafts from another tab merge in; unsent local edits win and nothing is sent back', async () => {
  const t = await boot({ storage: memoryStorage() });
  t.sc.drafts.push({ account: 'alice', conv: '@bob', reply_to: null, text: 'from the laptop', updated_at: '2026-12-28T12:00:00.000Z' });
  const puts = t.count('PUT', '/v1/drafts');
  await t.emit([{ topic: 'drafts' }]);
  assert.equal(t.features.draft('@bob'), 'from the laptop');
  assert.equal(t.count('PUT', '/v1/drafts'), puts, 'no echo write');
  // An edit here that is not sent yet survives a hint.
  t.features.setDraft('@bob', 'mine, newer');
  t.sc.drafts[0].text = 'older elsewhere';
  await t.emit([{ topic: 'drafts' }]);
  assert.equal(t.features.draft('@bob'), 'mine, newer');
  // Sent, then the same list again: nothing changes, nothing re-renders.
  await settle(t.clock, DRAFT_SYNC_MS + 100);
  assert.equal(t.sc.drafts[0].text, 'mine, newer');
  await t.emit([{ topic: 'drafts' }]); // takes the sidecar's timestamp
  const rev = t.state.side.draftsRev;
  const puts2 = t.count('PUT', '/v1/drafts');
  await t.emit([{ topic: 'drafts' }]);
  assert.equal(t.state.side.draftsRev, rev);
  assert.equal(t.count('PUT', '/v1/drafts'), puts2);
  assert.equal(t.features.draft('@bob'), 'mine, newer');
});

test('a reset refetches everything', async () => {
  const t = await boot();
  const before = ['/v1/profiles', '/v1/people', '/v1/groups', '/v1/unread', '/v1/drafts'].map((p) => t.count('GET', p));
  t.feed.reset();
  await settle(t.clock, 200);
  const after = ['/v1/profiles', '/v1/people', '/v1/groups', '/v1/unread', '/v1/drafts'].map((p) => t.count('GET', p));
  after.forEach((n, i) => assert.ok(n > before[i], `refetched #${i}`));
  const last = t.sc.callsTo('GET', '/v1/changes').pop();
  assert.equal(last.query.get('since'), 'b2-0', 'polls on from the new cursor');
});

test('a hidden page closes its poll and resumes from the same cursor', async () => {
  const t = await boot();
  const open = t.feed.waiting[0];
  t.setHidden(true);
  await settle(t.clock, 100);
  assert.equal(open.req.init.signal.aborted, true);
  assert.equal(t.feed.waiting.length, 0);
  assert.equal(t.state.side.changeFeed, 'paused');
  const n = t.count('GET', '/v1/changes');
  await settle(t.clock, 60_000);
  assert.equal(t.count('GET', '/v1/changes'), n, 'nothing while hidden');
  t.setHidden(false);
  await settle(t.clock, 100);
  assert.equal(t.feed.waiting.length, 1);
  assert.equal(t.feed.waiting[0].req.query.get('since'), 'b1-0');
  assert.equal(t.state.side.changeFeed, 'live');
});

test('starting hidden waits for the page to show', async () => {
  const t = await boot({ hidden: true });
  assert.equal(t.feed.waiting.length, 0);
  assert.equal(t.state.side.changeFeed, 'paused');
  t.setHidden(false);
  await settle(t.clock, 100);
  assert.equal(t.feed.waiting.length, 1);
});

test('sign-out ends the poll and drops the client id', async () => {
  const t = await boot();
  const open = t.feed.waiting[0];
  t.features.signOut();
  await settle(t.clock, 100);
  assert.equal(open.req.init.signal.aborted, true);
  assert.equal(t.state.side.changeFeed, 'off');
  assert.equal(t.api.clientId, null);
  const n = t.count('GET', '/v1/changes');
  await settle(t.clock, 60_000);
  assert.equal(t.count('GET', '/v1/changes'), n);
});

test('hints are ignored while the sidecar is down', async () => {
  const t = await boot();
  t.client.apply({ type: 'mutate', fn: (s) => { s.side.status = 'down'; } });
  const n = t.count('GET', '/v1/profiles');
  await t.emit([{ topic: 'profiles' }]);
  assert.equal(t.count('GET', '/v1/profiles'), n);
});

test('an older sidecar (404): no feed, no client header, the periodic polls stay', async () => {
  const t = await boot({ off: true });
  assert.equal(t.count('GET', '/v1/changes'), 1, 'asked once');
  assert.equal(t.state.side.changeFeed, 'off');
  assert.equal(t.api.clientId, null);
  t.features.setDraft('#general', 'x');
  await settle(t.clock, DRAFT_SYNC_MS + 100);
  assert.equal(t.sc.callsTo('PUT', '/v1/drafts').pop().headers['x-dsc-client'], undefined);
  const unread = t.count('GET', '/v1/unread');
  await settle(t.clock, 31_000);
  assert.ok(t.count('GET', '/v1/unread') > unread, 'the unread poll still runs');
  assert.equal(t.count('GET', '/v1/changes'), 1);
  assert.ok(t.logs.some((l) => String(l[0]).includes('change feed unavailable')));
});

test('api.changes passes since, wait, client, and the abort signal', async () => {
  const sc = createFakeSidecar();
  installFeed(sc);
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch });
  api.setCredentials('alice', 'pw');
  await api.login();
  const data = await api.changes({});
  assert.deepEqual(data, { cursor: 'b1-0', changes: [] });
  const ac = new AbortController();
  const p = api.changes({ since: 'b1-0', wait: 25, client: 'c1', signal: ac.signal });
  await flush();
  const call = sc.callsTo('GET', '/v1/changes').pop();
  assert.equal(call.query.get('wait'), '25');
  assert.equal(call.query.get('client'), 'c1');
  ac.abort();
  await assert.rejects(p, (e) => e.status === 0);
  api.setClientId('bad id!');
  assert.equal(api.clientId, null);
  api.setClientId('ok_1');
  assert.equal(api.clientId, 'ok_1');
  api.clear();
  assert.equal(api.clientId, null);
});

test('a read hint does not erase a live unread the sidecar has not ingested yet', async () => {
  const t = await boot();
  t.s.recv('@account=alice :alice!alice@dsc.local JOIN #other');
  t.client.setActive('#general');
  await settle(t.clock, 1000);
  const other = [...t.state.conversations.values()].find((c) => c.name === '#other');
  t.s.recv('@msgid=dsc90;account=bob :bob!bob@dsc.local PRIVMSG #other :news');
  await flush();
  assert.equal(other.unread, 1);
  await t.emit([{ topic: 'read' }]);
  assert.equal(other.unread, 1, 'missing entry keeps the live count');
  t.sc.on('GET', '/v1/unread', () => ({ conversations: [{ conv: '#other', unread: 0, mentions: 0, last_read: null }] }));
  await t.emit([{ topic: 'read' }]);
  assert.equal(other.unread, 1, 'lower entry keeps the live count');
  t.sc.on('GET', '/v1/unread', () => ({ conversations: [{ conv: '#other', unread: 2, mentions: 0, last_read: null }] }));
  await t.emit([{ topic: 'read' }]);
  assert.equal(other.unread, 2);
  t.sc.on('GET', '/v1/unread', () => ({ conversations: [] }));
  await settle(t.clock, UNREAD_HOLD_MS + 500);
  assert.equal(other.unread, 0, 'the sidecar settles it afterwards');
});
