// Forward / share a message (#9051): core/forward.js, the quote fields of
// messages.js and meta.js, client.sendForward, features.js wiring (targets,
// sending, live quote resolution), and the quote card in messages-view.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import { createClient } from '../public/js/core/client.js';
import { createFeatures } from '../public/js/core/features.js';
import {
  canForwardMessage,
  chosenTarget,
  createQuoteResolver,
  DELETED_TEXT,
  FORWARD_PLACEHOLDER,
  forwardBody,
  forwardTargets,
  isQuoteId,
  LOADING_TEXT,
  normalizeQuoted,
  QUOTE_RETRY_MS,
  QUOTE_TAG,
  quoteIdOf,
  quoteView,
  showsBody,
  UNAVAILABLE_TEXT,
} from '../public/js/core/forward.js';
import { createLog, makeMessage, reconcileEcho, addMessage } from '../public/js/core/messages.js';
import { applyDelete, applyEdit, applyInfo, fromApiMessage, mergeApiMessages } from '../public/js/core/meta.js';
import { messageActions, runMessageAction } from '../public/js/core/mobile.js';
import { getConversation } from '../public/js/core/state.js';
import { memoryStorage } from '../public/js/core/storage.js';
import { messageNode, quoteCardNode } from '../public/js/ui/messages-view.js';
import { createFakeClock, socketFactory } from './helpers/fakes.mjs';
import { apiMsg, createFakeSidecar, flush, settle } from './helpers/fake-sidecar.mjs';
import { installMiniDom } from './helpers/mini-dom.mjs';

const SECRET = 'top secret launch plan';
const visible = (extra = {}) => ({
  msgid: 'src1',
  conv: '#ops',
  account: 'bob',
  ts: '2026-12-28T10:00:00.000Z',
  text: 'the plan',
  deleted: false,
  ...extra,
});

// ---------------------------------------------------------------- pure helpers

test('forward body: the note on one line, else the neutral placeholder', () => {
  assert.equal(forwardBody(''), FORWARD_PLACEHOLDER);
  assert.equal(forwardBody(null), FORWARD_PLACEHOLDER);
  assert.equal(forwardBody(undefined), FORWARD_PLACEHOLDER);
  assert.equal(forwardBody('  \n \r\n '), FORWARD_PLACEHOLDER);
  assert.equal(forwardBody(' look at this\nplease \0'), 'look at this please');
  assert.equal(FORWARD_PLACEHOLDER, 'Forwarded a message');
});

test('quote ids: the sidecar format only', () => {
  for (const ok of ['dsc12', 'dse-1798470000000-12', 'a.b:c+d/e=f~g_h', 'x'.repeat(128)]) assert.equal(isQuoteId(ok), true, ok);
  for (const bad of ['', 'a b', 'a,b', 'é', 'x'.repeat(129), null, 7, undefined]) assert.equal(isQuoteId(bad), false, String(bad));
  assert.equal(quoteIdOf({ [QUOTE_TAG]: 'dsc9' }), 'dsc9');
  assert.equal(quoteIdOf({ [QUOTE_TAG]: 'bad id' }), null);
  assert.equal(quoteIdOf(null), null);
  assert.equal(QUOTE_TAG, '+dsc/quote');
});

test('which messages can be forwarded', () => {
  const m = (extra) => ({ msgid: 'dsc1', kind: 'privmsg', deleted: false, pending: false, failed: false, ...extra });
  assert.equal(canForwardMessage(m()), true);
  assert.equal(canForwardMessage(m({ kind: 'action' })), true);
  assert.equal(canForwardMessage(m({ kind: 'notice' })), true);
  for (const bad of [m({ kind: 'system' }), m({ deleted: true }), m({ pending: true }), m({ failed: true }), m({ msgid: null }), m({ msgid: 'a b' }), null]) {
    assert.equal(canForwardMessage(bad), false);
  }
});

test('the placeholder body hides only under a live quote', () => {
  assert.equal(showsBody({ quoteId: 'x1', text: FORWARD_PLACEHOLDER, deleted: false }), false);
  assert.equal(showsBody({ quoteId: 'x1', text: 'my note', deleted: false }), true);
  assert.equal(showsBody({ quoteId: null, text: FORWARD_PLACEHOLDER, deleted: false }), true, 'typed by hand, no quote');
  assert.equal(showsBody({ quoteId: 'x1', text: FORWARD_PLACEHOLDER, deleted: true }), true);
  assert.equal(showsBody(null), true);
});

test('normalizeQuoted: visible, unavailable, deleted, and malformed', () => {
  assert.deepEqual(normalizeQuoted(visible()), {
    msgid: 'src1', conv: '#ops', account: 'bob', time: Date.parse('2026-12-28T10:00:00.000Z'), text: 'the plan', deleted: false,
  });
  assert.deepEqual(normalizeQuoted({ msgid: 'src1', unavailable: true }), { msgid: 'src1', unavailable: true });
  // A "visible" quote without a usable conversation counts as unavailable.
  assert.deepEqual(normalizeQuoted({ msgid: 'src1', text: 'x' }), { msgid: 'src1', unavailable: true });
  assert.deepEqual(normalizeQuoted({ ...visible(), conv: 'nope' }), { msgid: 'src1', unavailable: true });
  const del = normalizeQuoted(visible({ deleted: true, text: 'leftover', ts: 'garbage', account: '' }));
  assert.deepEqual(del, { msgid: 'src1', conv: '#ops', account: null, time: 0, text: '', deleted: true });
  for (const bad of [null, 'x', {}, { msgid: 'bad id', unavailable: true }]) assert.equal(normalizeQuoted(bad), null);
});

test('quote view: loading, unavailable, visible, deleted, action', () => {
  const title = (label) => (label === '#ops' ? 'Ops room' : label);
  assert.equal(quoteView(null), null);
  assert.equal(quoteView({ quoteId: null }), null);
  assert.equal(quoteView({ quoteId: 'src1', deleted: true }), null);
  assert.deepEqual(quoteView({ quoteId: 'src1', quoted: null }), { state: 'loading', msgid: 'src1', text: LOADING_TEXT });
  // Sidecar down: never a guess, never an endless spinner.
  assert.deepEqual(quoteView({ quoteId: 'src1', quoted: null }, { live: false }), { state: 'unavailable', msgid: 'src1', text: UNAVAILABLE_TEXT });
  assert.deepEqual(quoteView({ quoteId: 'src1', quoted: { msgid: 'src1', unavailable: true } }), {
    state: 'unavailable', msgid: 'src1', text: 'Private message unavailable',
  });
  const v = quoteView({ quoteId: 'src1', quoted: normalizeQuoted(visible()) }, { title });
  assert.deepEqual(v, {
    state: 'ok', msgid: 'src1', conv: '#ops', convTitle: 'Ops room', author: 'bob',
    time: Date.parse('2026-12-28T10:00:00.000Z'), text: 'the plan', action: false,
  });
  const act = quoteView({ quoteId: 'src1', quoted: normalizeQuoted(visible({ text: '\u0001ACTION waves\u0001', account: null })) });
  assert.equal(act.action, true);
  assert.equal(act.text, 'waves');
  assert.equal(act.author, 'Someone');
  assert.equal(act.convTitle, '#ops', 'default title is the label');
  const gone = quoteView({ quoteId: 'src1', quoted: normalizeQuoted(visible({ deleted: true })) }, { title: () => '' });
  assert.equal(gone.state, 'deleted');
  assert.equal(gone.text, DELETED_TEXT);
  assert.equal(gone.convTitle, '#ops');
});

test('forward targets: joined channels, group DMs, DMs; filtered and sorted', () => {
  const convs = [
    { name: '#zeta', type: 'channel', joined: true },
    { name: '#Alpha', type: 'channel', joined: true },
    { name: '#left', type: 'channel', joined: false },
    { name: '#gdm-00000000000a', type: 'channel', joined: true },
    { name: 'Carol', type: 'dm' },
    { name: 'bob', type: 'dm' },
    { name: 'server', type: 'server' },
    null,
    { type: 'dm' },
  ];
  const title = (c) => (c.name.startsWith('#gdm-') ? 'bob, carol' : c.name);
  const all = forwardTargets(convs, { title });
  assert.deepEqual(all.map((t) => [t.kind, t.conv, t.title]), [
    ['channel', '#alpha', '#Alpha'],
    ['channel', '#zeta', '#zeta'],
    ['group', '#gdm-00000000000a', 'bob, carol'],
    ['dm', '@bob', 'bob'],
    ['dm', '@carol', 'Carol'],
  ]);
  assert.equal(all[0].name, '#Alpha');
  assert.deepEqual(forwardTargets(convs, { query: ' CAR', title }).map((t) => t.conv), ['#gdm-00000000000a', '@carol']);
  assert.deepEqual(forwardTargets(convs, { query: 'gdm', title }).map((t) => t.conv), ['#gdm-00000000000a'], 'name matches too');
  assert.deepEqual(forwardTargets(convs, { query: 'nobody', title }), []);
  assert.deepEqual(forwardTargets([{ name: '#a', type: 'channel', joined: true }]).map((t) => t.title), ['#a']);
  assert.deepEqual(forwardTargets(null), []);
});

test('chosen target: the pick while still listed, else a single match', () => {
  const list = [{ conv: '#a' }, { conv: '@b' }];
  assert.equal(chosenTarget(list, '@b'), '@b');
  assert.equal(chosenTarget(list, '#gone'), null);
  assert.equal(chosenTarget(list, null), null);
  assert.equal(chosenTarget([{ conv: '#a' }], null), '#a');
  assert.equal(chosenTarget([], '#a'), null);
  assert.equal(chosenTarget(null, null), null);
});

// ---------------------------------------------------------------- resolver

function resolverFixture({ answers = [], ok = true, delays = [10, 20, 30] } = {}) {
  const clock = createFakeClock();
  const calls = [];
  const results = [];
  const gaveUp = [];
  const errors = [];
  let healthy = ok;
  const r = createQuoteResolver({
    fetch: async (ids) => {
      calls.push(ids);
      const next = answers.length ? answers.shift() : [];
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(ids) : next;
    },
    timers: clock,
    delays,
    isOk: () => healthy,
    onResult: (hits) => results.push(...hits),
    onGiveUp: (list) => gaveUp.push(...list),
    onError: (e) => errors.push(e.status),
  });
  return {
    r, clock, calls, results, gaveUp, errors,
    setOk(v) {
      healthy = v;
    },
    async run(ms) {
      await settle(clock, ms, 5);
    },
  };
}

test('resolver: batches requests, retries what ingest has not reached, then gives up', async () => {
  const f = resolverFixture({
    answers: [
      [{ msgid: 'm1', quoted: { msgid: 's1', unavailable: true } }],
      [{ msgid: 'm2', quoted: null }],
      [],
    ],
  });
  assert.equal(f.r.request('#a', 'm1'), true);
  assert.equal(f.r.request('#a', 'm1'), false, 'already queued');
  assert.equal(f.r.request('@b', 'm2'), true);
  assert.equal(f.r.request('', 'm3'), false);
  assert.equal(f.r.size, 2);
  await f.run(10);
  assert.deepEqual(f.calls, [['m1', 'm2']]);
  assert.deepEqual(f.results, [{ key: '#a', item: { msgid: 'm1', quoted: { msgid: 's1', unavailable: true } } }]);
  await f.run(20);
  assert.deepEqual(f.calls[1], ['m2']);
  assert.equal(f.results[1].key, '@b');
  f.r.request('#a', 'm9');
  await f.run(100);
  assert.deepEqual(f.calls.slice(2), [['m9'], ['m9'], ['m9']]);
  assert.deepEqual(f.gaveUp, [{ key: '#a', msgid: 'm9' }]);
  assert.equal(f.r.size, 0);
});

test('resolver: an older sidecar (404) gives up at once, now and later', async () => {
  const err = Object.assign(new Error('nf'), { status: 404 });
  const f = resolverFixture({ answers: [err] });
  f.r.request('#a', 'm1');
  await f.run(10);
  assert.deepEqual(f.gaveUp, [{ key: '#a', msgid: 'm1' }]);
  assert.equal(f.r.request('#a', 'm2'), false);
  assert.deepEqual(f.gaveUp[1], { key: '#a', msgid: 'm2' });
  assert.equal(f.calls.length, 1);
  f.r.reset();
  assert.equal(f.r.request('#a', 'm3'), true, 'a new session tries again');
});

test('resolver: other failures are reported and retried; a stopped session is dropped', async () => {
  const err = Object.assign(new Error('boom'), { status: 503 });
  const f = resolverFixture({ answers: [err, [{ msgid: 'm1', quoted: null }]] });
  f.r.request('#a', 'm1');
  await f.run(10);
  assert.deepEqual(f.errors, [503]);
  await f.run(20);
  assert.equal(f.results.length, 1);

  // Sidecar down at flush time: nothing is fetched or given up.
  f.setOk(false);
  f.r.request('#a', 'm2');
  await f.run(50);
  assert.equal(f.calls.length, 2);
  assert.equal(f.gaveUp.length, 0);

  // reset() while a request is in flight drops its late answer.
  f.setOk(true);
  let release;
  const slow = createQuoteResolver({
    fetch: () => new Promise((res) => {
      release = res;
    }),
    timers: f.clock,
    delays: [5],
    onResult: () => assert.fail('late answer applied'),
    onGiveUp: () => assert.fail('late give-up applied'),
  });
  slow.request('#a', 'm1');
  await settle(f.clock, 5, 5);
  slow.reset();
  release([{ msgid: 'm1', quoted: null }]);
  await flush();
  // A late failure is dropped too.
  const slowFail = createQuoteResolver({
    fetch: () => Promise.reject(Object.assign(new Error('x'), { status: 500 })),
    timers: f.clock,
    delays: [5],
    onError: () => assert.fail('late error applied'),
  });
  slowFail.request('#a', 'm1');
  f.clock.advance(5);
  slowFail.reset();
  await flush();
  // Defaults: no callbacks given, and reset() with nothing scheduled.
  const quiet = createQuoteResolver({ fetch: async () => [], timers: f.clock, delays: [5] });
  quiet.request('#a', 'm1');
  quiet.reset();
  quiet.reset();
  await quiet.flush();
  const q2 = createQuoteResolver({ fetch: async () => [{ msgid: 'm1', quoted: null }], timers: f.clock });
  q2.request('#a', 'm1');
  await settle(f.clock, QUOTE_RETRY_MS[0], 50);
  assert.equal(q2.size, 0);
  const q3 = createQuoteResolver({ fetch: async () => { throw Object.assign(new Error('x'), { status: 0 }); }, timers: f.clock, delays: [5] });
  q3.request('#a', 'm1');
  await settle(f.clock, 5, 5);
  assert.equal(q3.size, 0, 'one attempt, then given up quietly');
});

// ---------------------------------------------------------------- message model

test('messages carry quoteId from tags; deleted and notices never do', () => {
  assert.equal(makeMessage({ tags: { [QUOTE_TAG]: 'src1' } }).quoteId, 'src1');
  assert.equal(makeMessage({ tags: { [QUOTE_TAG]: 'src1' }, kind: 'action' }).quoteId, 'src1');
  assert.equal(makeMessage({ tags: { [QUOTE_TAG]: 'src1' }, kind: 'notice' }).quoteId, null);
  assert.equal(makeMessage({ tags: { [QUOTE_TAG]: 'src1' }, deleted: true }).quoteId, null);
  assert.equal(makeMessage({ quoteId: 'src2', tags: { [QUOTE_TAG]: 'src1' } }).quoteId, 'src2');
  assert.equal(makeMessage({ quoteId: 'bad id' }).quoteId, null);
  assert.equal(makeMessage({}).quoted, null);

  // An echo carries the tag onto the pending local copy.
  const log = createLog();
  addMessage(log, { id: 'l1', text: FORWARD_PLACEHOLDER, pending: true, author: 'alice' });
  const hit = reconcileEcho(log, { text: FORWARD_PLACEHOLDER, msgid: 'dsc5', tags: { [QUOTE_TAG]: 'src1' } });
  assert.equal(hit.quoteId, 'src1');
  assert.equal(hit.msgid, 'dsc5');
});

test('sidecar objects: quoted, unavailable, missing (older sidecar), deleted', () => {
  const f = fromApiMessage(apiMsg('f1', 'bob', FORWARD_PLACEHOLDER, { tags: { [QUOTE_TAG]: 'src1' }, quoted: visible() }));
  assert.equal(f.quoteId, 'src1');
  assert.equal(f.quoted.text, 'the plan');
  const u = fromApiMessage(apiMsg('f2', 'bob', 'x', { tags: { [QUOTE_TAG]: 'src1' }, quoted: { msgid: 'src1', unavailable: true } }));
  assert.deepEqual(u.quoted, { msgid: 'src1', unavailable: true });
  const old = fromApiMessage(apiMsg('f3', 'bob', 'x', { tags: { [QUOTE_TAG]: 'src1' } }));
  assert.equal(old.quoteId, 'src1');
  assert.equal(old.quoted, null);
  const del = fromApiMessage(apiMsg('f4', 'bob', '', { tags: { [QUOTE_TAG]: 'src1' }, deleted: true }));
  assert.equal(del.quoteId, null);
  assert.equal(del.quoted, null);
  const plain = fromApiMessage(apiMsg('p1', 'bob', 'hi'));
  assert.equal(plain.quoteId, null);

  // Merging and tag info.
  const log = createLog();
  mergeApiMessages(log, [apiMsg('f3', 'bob', 'x', { tags: { [QUOTE_TAG]: 'src1' } })]);
  const m = log.byMsgid.get('f3');
  assert.equal(m.quoted, null);
  applyInfo(m, { msgid: 'f3', reply_count: 0 });
  assert.equal(m.quoted, null, 'tag info without quoted leaves it alone');
  applyInfo(m, { msgid: 'f3', quoted: visible() });
  assert.equal(m.quoted.conv, '#ops');
  applyInfo(m, { msgid: 'f3', quoted: { msgid: 'src1', unavailable: true } });
  assert.equal(m.quoted.unavailable, true, 'visibility can be lost');
  applyInfo(m, { msgid: 'f3', quoted: 'garbage' });
  assert.equal(m.quoted, null);
  assert.equal(m.quoteId, 'src1');
  applyInfo(m, { msgid: 'f3', quoted: null });
  assert.equal(m.quoteId, null, 'null: quotes nothing');

  // Edits keep the quote; deletes drop it.
  const log2 = createLog();
  addMessage(log2, { msgid: 'f5', author: 'bob', account: 'bob', text: 'note', tags: { [QUOTE_TAG]: 'src1' } });
  applyEdit(log2, 'f5', 'better note', { account: 'bob' });
  assert.equal(log2.byMsgid.get('f5').quoteId, 'src1');
  applyDelete(log2, 'f5', { account: 'bob' });
  assert.equal(log2.byMsgid.get('f5').quoteId, null);
  const log3 = createLog();
  addMessage(log3, { msgid: 'f6', author: 'bob', text: 'n', tags: { [QUOTE_TAG]: 'src1' } });
  applyInfo(log3.byMsgid.get('f6'), { msgid: 'f6', deleted: true, quoted: visible() });
  assert.equal(log3.byMsgid.get('f6').quoted, null);
});

// ---------------------------------------------------------------- menus

test('Forward is in the menu and sheet only when offered, and opens the dialog', () => {
  const ids = (l) => l.map((a) => a.id);
  assert.deepEqual(ids(messageActions({ own: true, sheet: true, forward: true })), ['react', 'reply', 'edit', 'pin', 'save', 'unread', 'copy-link', 'forward', 'delete']);
  assert.deepEqual(ids(messageActions({ where: 'thread', forward: true })), ['pin', 'save', 'copy-link', 'forward']);
  assert.ok(!ids(messageActions({ own: true, sheet: true })).includes('forward'), 'off by default (no sidecar)');
  assert.deepEqual(messageActions({ forward: true }).find((a) => a.id === 'forward'), { id: 'forward', label: 'Forward', icon: 'forward' });
  assert.equal(runMessageAction('forward', { features: {}, conv: '#a', msg: {}, ui: { forward: () => 'f' } }), 'f');
  assert.equal(runMessageAction('forward', { features: {}, conv: '#a', msg: {} }), false);
});

// ---------------------------------------------------------------- client + features

const LS = ':srv CAP * LS :message-tags server-time account-tag batch sasl=PLAIN draft/chathistory echo-message';

async function boot({ setup = null, apiEnabled = true } = {}) {
  const clock = createFakeClock();
  const sc = createFakeSidecar();
  sc.channels = ['#general', '#ops'];
  if (setup) setup(sc);
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch, setTimeout: clock.setTimeout });
  const sf = socketFactory();
  const client = createClient({
    config: { workspace: 'Org chat', ircUrl: '/irc', apiUrl: '/api', defaultChannels: [], allowInsecure: false, apiEnabled },
    location: { protocol: 'https:', host: 'chat.test' },
    createSocket: sf.create,
    storage: memoryStorage(),
    timers: clock,
    now: clock.now,
    random: () => 1,
    pacing: { limit: 10_000 },
  });
  const features = createFeatures({ client, api, timers: clock, now: clock.now, location: { protocol: 'https:', host: 'chat.test' } });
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
  for (const ch of ['#general', '#ops']) {
    s.recv(`@account=alice :alice!alice@dsc.local JOIN ${ch}`);
    s.recv(`:srv 366 alice ${ch} :End of /NAMES list.`);
  }
  s.recv('@msgid=src1;account=bob;time=2026-12-28T11:00:00.000Z :bob!bob@dsc.local PRIVMSG #ops :' + SECRET);
  await settle(clock, 1000);
  return { clock, sc, client, features, s, state: client.state, conv: (n) => getConversation(client.state, n) };
}

test('outgoing forward: one PRIVMSG with only the msgid tag, never the quoted text', async () => {
  const t = await boot();
  const src = t.conv('#ops').log.byMsgid.get('src1');
  assert.equal(t.features.canForward(src), true);
  const targets = t.features.forwardTargets().map((x) => x.conv);
  assert.ok(targets.includes('#general') && targets.includes('#ops'), targets.join());
  assert.ok(targets.includes('@bob') && !targets.includes('@alice'), targets.join());

  let from = t.s.sent.length;
  assert.deepEqual(t.features.forward(src, '#general'), { ok: true, title: '#general' });
  let out = t.s.since(from);
  assert.deepEqual(out, ['@+dsc/quote=src1 PRIVMSG #general :Forwarded a message']);
  for (const line of out) {
    assert.ok(!line.includes('top secret') && !line.includes('#ops') && !line.includes('bob'), line);
  }
  // The local copy waits for the sidecar: a neutral loading card.
  const local = t.conv('#general').log.items.at(-1);
  assert.equal(local.quoteId, 'src1');
  assert.equal(local.quoted, null);
  assert.equal(quoteView(local).state, 'loading');

  from = t.s.sent.length;
  assert.equal(t.features.forward(src, '@bob', ' have a look\nat this ').ok, true);
  out = t.s.since(from);
  assert.deepEqual(out, ['@+dsc/quote=src1 PRIVMSG bob :have a look at this']);
  assert.ok(!out[0].includes('top secret'));

  // Refusals.
  assert.match(t.features.forward(src, '#nowhere').error, /not in/);
  assert.match(t.features.forward(src, 'bogus').error, /Pick/);
  assert.match(t.features.forward({ ...src, deleted: true }, '#general').error, /cannot be forwarded/);
  assert.equal(t.client.sendForward('#general', 'bad id'), false);
  assert.equal(t.client.sendForward('', 'src1'), false);
});

test('live forwards: own echo and incoming lines resolve through GET /v1/quotes', async () => {
  const t = await boot({
    setup(sc) {
      // The sidecar decides per caller; alice cannot see #secret.
      sc.quotes.set('dsc50', () => visible());
      sc.quotes.set('dsc51', () => ({ msgid: 'hidden1', unavailable: true }));
    },
  });
  const src = t.conv('#ops').log.byMsgid.get('src1');
  t.features.forward(src, '#general');
  t.s.recv('@msgid=dsc50;account=alice;+dsc/quote=src1;time=2026-12-28T12:00:01.000Z :alice!alice@dsc.local PRIVMSG #general :Forwarded a message');
  t.s.recv('@msgid=dsc51;account=bob;+dsc/quote=hidden1;time=2026-12-28T12:00:02.000Z :bob!bob@dsc.local PRIVMSG #general :Forwarded a message');
  const g = t.conv('#general');
  const mine = g.log.byMsgid.get('dsc50');
  const theirs = g.log.byMsgid.get('dsc51');
  assert.equal(mine.pending, false, 'the echo reconciled the local copy');
  assert.equal(quoteView(mine).state, 'loading');
  assert.equal(quoteView(theirs).state, 'loading', 'never guessed from local data');
  await settle(t.clock, QUOTE_RETRY_MS[0] + 100);
  const calls = t.sc.callsTo('GET', '/v1/quotes');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query.get('msgids'), 'dsc50,dsc51');
  assert.equal(quoteView(mine, { title: t.features.title }).text, 'the plan');
  assert.deepEqual(quoteView(theirs), { state: 'unavailable', msgid: 'hidden1', text: UNAVAILABLE_TEXT });

  // Not ingested yet: retried, then shown as unavailable (never a guess).
  t.s.recv('@msgid=dsc52;account=bob;+dsc/quote=src1 :bob!bob@dsc.local PRIVMSG #general :Forwarded a message');
  await settle(t.clock, QUOTE_RETRY_MS.reduce((a, b) => a + b, 0) + 500);
  assert.equal(t.sc.callsTo('GET', '/v1/quotes').length, 1 + QUOTE_RETRY_MS.length);
  assert.deepEqual(g.log.byMsgid.get('dsc52').quoted, { msgid: 'src1', unavailable: true });

  // An ordinary line asks for nothing.
  t.s.recv('@msgid=dsc53;account=bob :bob!bob@dsc.local PRIVMSG #general :hello');
  await settle(t.clock, 5000);
  assert.equal(t.sc.callsTo('GET', '/v1/quotes').length, 1 + QUOTE_RETRY_MS.length);
});

test('channel tags and DM pages carry quoted; leftovers are resolved after reconcile', async () => {
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/channels/([^/]+)/tags', (req) => ({
        channel: req.params[0],
        messages: (req.query.get('msgids') || '').split(',').map((id) => (id === 'dsc70' ? { msgid: id, reply_count: 0, quoted: { msgid: 'zz1', unavailable: true } } : { msgid: id, reply_count: 0 })),
      }));
      sc.on('GET', '/v1/dms/([^/]+)/messages', (req) => ({
        peer: req.params[0],
        messages: [apiMsg('dm1', 'bob', FORWARD_PLACEHOLDER, { target: 'alice', tags: { [QUOTE_TAG]: 'src1' }, quoted: visible() })],
        has_more: false,
      }));
      sc.on('GET', '/v1/dms', () => ({ conversations: [{ peer: 'bob' }] }));
    },
  });
  // History of #general with a forward: tags resolve it.
  t.s.recv('@label=x :srv BATCH +h draft/chathistory');
  t.s.recv('@batch=h;msgid=dsc70;account=bob;+dsc/quote=zz1;time=2026-12-28T09:00:00.000Z :bob!bob@dsc.local PRIVMSG #general :Forwarded a message');
  t.s.recv(':srv BATCH -h');
  await settle(t.clock, 500);
  assert.deepEqual(t.conv('#general').log.byMsgid.get('dsc70').quoted, { msgid: 'zz1', unavailable: true });
  assert.equal(t.sc.callsTo('GET', '/v1/quotes').length, 0, 'tags were enough');

  t.client.setActive('bob');
  await settle(t.clock, 500);
  const dm = t.conv('bob').log.byMsgid.get('dm1');
  assert.equal(dm.quoted.text, 'the plan');
  assert.equal(showsBody(dm), false);
});

test('Forward is hidden without the sidecar; quotes read as unavailable', async () => {
  const t = await boot({ apiEnabled: false });
  const src = t.conv('#ops').log.byMsgid.get('src1');
  assert.equal(t.features.canForward(src), false);
  assert.match(t.features.forward(src, '#general').error, /history service/);
  t.s.recv('@msgid=dsc80;account=bob;+dsc/quote=src1 :bob!bob@dsc.local PRIVMSG #general :Forwarded a message');
  await flush();
  const m = t.conv('#general').log.byMsgid.get('dsc80');
  assert.equal(quoteView(m, { live: t.features.isOk() }).state, 'unavailable');
});

// ---------------------------------------------------------------- quote card

test('quote card: author, conversation, time, text; click jumps; unavailable is inert', () => {
  const uninstall = installMiniDom();
  try {
    const opened = [];
    const base = {
      id: 'm1', msgid: 'f1', author: 'bob', account: 'bob', text: FORWARD_PLACEHOLDER, time: Date.parse('2026-12-28T12:00:00Z'),
      kind: 'privmsg', tags: {}, pending: false, failed: false, edited: false, deleted: false, pinned: false, replyCount: 0, reactions: [],
      quoteId: 'src1', quoted: normalizeQuoted(visible()),
    };
    const opts = { selfNick: 'alice', actions: { openQuote: (v) => opened.push([v.conv, v.msgid]) }, convTitle: (l) => (l === '#ops' ? 'Ops' : l) };
    const el = messageNode(base, true, opts);
    assert.equal(el.dataset.forward, 'true');
    assert.equal(el.byTestid('message-text').length, 0, 'placeholder hidden');
    const card = el.byTestid('quote-card')[0];
    assert.equal(card.tagName, 'BUTTON');
    assert.equal(card.dataset.conv, '#ops');
    assert.equal(card.byTestid('quote-author')[0].textContent, 'bob');
    assert.equal(card.byTestid('quote-conv')[0].textContent, 'Ops');
    assert.equal(card.byTestid('quote-text')[0].textContent, 'the plan');
    assert.equal(card.byTestid('quote-time').length, 1);
    card.click();
    assert.deepEqual(opened, [['#ops', 'src1']]);

    // With a note: the note shows above the card.
    const noted = messageNode({ ...base, text: 'see this', edited: true }, true, opts);
    assert.equal(noted.byTestid('message-text')[0].textContent.startsWith('see this'), true);
    // Edited bare forward keeps the edited marker.
    assert.equal(messageNode({ ...base, edited: true }, true, opts).byTestid('message-edited').length, 1);

    const un = messageNode({ ...base, quoted: { msgid: 'src1', unavailable: true } }, true, opts);
    const box = un.byTestid('quote-unavailable')[0];
    assert.equal(box.tagName, 'DIV');
    assert.equal(box.textContent, 'Private message unavailable');
    assert.equal(un.byTestid('quote-card').length, 0);
    assert.ok(!un.textContent.includes('the plan'));

    const loading = messageNode({ ...base, quoted: null }, true, opts);
    assert.equal(loading.byTestid('quote-loading')[0].textContent, LOADING_TEXT);
    const offline = messageNode({ ...base, quoted: null }, true, { ...opts, quotesLive: false });
    assert.equal(offline.byTestid('quote-unavailable').length, 1);

    const gone = quoteCardNode(quoteView({ quoteId: 'src1', quoted: normalizeQuoted(visible({ deleted: true, ts: 'x' })) }), {});
    assert.equal(gone.dataset.state, 'deleted');
    assert.equal(gone.byTestid('quote-time').length, 0);
    gone.click(); // no openQuote: nothing happens

    const plain = messageNode({ ...base, quoteId: null, quoted: null, text: 'hello' }, true, { selfNick: 'alice' });
    assert.equal(plain.dataset.forward, 'false');
    assert.equal(plain.byTestid('quote-card').length + plain.byTestid('quote-loading').length, 0);
    const deleted = messageNode({ ...base, deleted: true, text: '' }, true, opts);
    assert.equal(deleted.byTestid('quote-card').length, 0);
  } finally {
    uninstall();
  }
});
