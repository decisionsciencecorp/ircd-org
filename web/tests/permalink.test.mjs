// Message permalinks (core/permalink.js): hash routes, building links, the
// clipboard with its fallback, opening a link with fake deps, the JOIN wait,
// and the hash router. The real features + fake sidecar path is in
// features.test.mjs ("permalinks: ...").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COPY_DONE,
  COPY_FAILED,
  copyText,
  createPermalinkRouter,
  JOIN_WAIT_MS,
  messagePermalink,
  notificationLink,
  openPermalink,
  PERMALINK_ERROR,
  parsePermalink,
  permalinkDeps,
  permalinkHash,
  waitFor,
  withoutHash,
} from '../public/js/core/permalink.js';
import { createFakeClock } from './helpers/fakes.mjs';

const LOC = { origin: 'https://chat.test', pathname: '/', search: '?x=1', hash: '' };

// ---------------------------------------------------------------- parsing

test('parse: the four routes, URL-encoded labels and ids', () => {
  assert.deepEqual(parsePermalink('#/c/%23lab'), { conv: '#lab', msgid: null, root: null });
  assert.deepEqual(parsePermalink('#/c/%23lab/'), { conv: '#lab', msgid: null, root: null });
  assert.deepEqual(parsePermalink('#/c/%40bob/m/dsc12'), { conv: '@bob', msgid: 'dsc12', root: null });
  assert.deepEqual(parsePermalink('#/c/@bob/m/dsc12'), { conv: '@bob', msgid: 'dsc12', root: null }, 'raw @ works too');
  assert.deepEqual(parsePermalink('#/c/%23lab/t/dsc1'), { conv: '#lab', msgid: null, root: 'dsc1' });
  assert.deepEqual(parsePermalink('#/c/%23lab/t/dsc1/m/dse-7'), { conv: '#lab', msgid: 'dse-7', root: 'dsc1' });
  assert.deepEqual(parsePermalink('/c/%23gdm-00aa/m/a%3Ab'), { conv: '#gdm-00aa', msgid: 'a:b', root: null }, 'no leading #');
  // The root itself as the reply: a thread link.
  assert.deepEqual(parsePermalink('#/c/%23lab/t/dsc1/m/dsc1'), { conv: '#lab', msgid: null, root: 'dsc1' });
});

test('parse: not a permalink (null) vs malformed', () => {
  for (const h of ['', '#', '#main', '#c/%23lab', null, undefined]) assert.equal(parsePermalink(h), null, String(h));
  const bad = [
    '#/',
    '#/x/%23lab',
    '#/c',
    '#/c/',
    '#/c/lab', // no # or @
    '#/c/%23', // too short
    '#/c/%E0%A4%A', // bad escape
    '#/c/%23a%20b', // space
    '#/c/%23a%2Cb', // comma
    '#/c/%23a%07', // control
    `#/c/%23${'a'.repeat(300)}`,
    '#/c/%40bad nick',
    `#/c/%40${'a'.repeat(65)}`, // nick too long
    '#/c/%23lab/m',
    '#/c/%23lab/m/',
    '#/c/%23lab/x/dsc1',
    '#/c/%23lab/m/dsc1/extra',
    '#/c/%23lab/t/dsc1/x/dsc2',
    '#/c/%23lab/t/dsc1/m',
    '#/c/%23lab/m/%E0%A4%A',
    '#/c/%23lab/m/a%2Fb', // slash in an id
    '#/c/%23lab/m/a%20b',
    `#/c/%23lab/m/${'a'.repeat(129)}`,
    '#/c/%23lab/t/<x>',
    '#/c/%23lab//',
  ];
  for (const h of bad) assert.deepEqual(parsePermalink(h), { malformed: true }, h);
});

test('build: hashes and full URLs round-trip; replies link into their thread', () => {
  assert.equal(permalinkHash({ conv: '#lab' }), '#/c/%23lab');
  assert.equal(permalinkHash({ conv: '@bob', msgid: 'dsc1' }), '#/c/%40bob/m/dsc1');
  assert.equal(permalinkHash({ conv: '#lab', root: 'dsc1' }), '#/c/%23lab/t/dsc1');
  assert.equal(permalinkHash({ conv: '#lab', root: 'dsc1', msgid: 'dse-2' }), '#/c/%23lab/t/dsc1/m/dse-2');
  assert.equal(permalinkHash({ conv: '#lab', root: 'dsc1', msgid: 'dsc1' }), '#/c/%23lab/t/dsc1');

  const top = messagePermalink(LOC, '#lab', { msgid: 'dsc4', replyTo: null });
  assert.equal(top, 'https://chat.test/#/c/%23lab/m/dsc4', 'query string dropped');
  const reply = messagePermalink({ origin: 'https://chat.test', pathname: '/app/' }, '#lab', { msgid: 'dse-9', replyTo: 'dsc4' });
  assert.equal(reply, 'https://chat.test/app/#/c/%23lab/t/dsc4/m/dse-9');
  assert.equal(messagePermalink({ origin: 'https://c.test' }, '@bob', { msgid: 'x1' }), 'https://c.test/#/c/%40bob/m/x1');
  // A bad replyTo falls back to a plain message link.
  assert.equal(messagePermalink(LOC, '#lab', { msgid: 'dsc4', replyTo: 'a/b' }), 'https://chat.test/#/c/%23lab/m/dsc4');
  for (const url of [top, reply]) {
    const hash = url.slice(url.indexOf('#'));
    assert.ok(!parsePermalink(hash).malformed);
  }
  assert.deepEqual(parsePermalink(new URL(reply).hash), { conv: '#lab', msgid: 'dse-9', root: 'dsc4' });
  // Nothing to link to.
  assert.equal(messagePermalink(LOC, '#lab', { msgid: '' }), null);
  assert.equal(messagePermalink(LOC, '#lab', null), null);
  assert.equal(messagePermalink(LOC, '', { msgid: 'dsc1' }), null);

  assert.equal(withoutHash({ pathname: '/', search: '?a=1', hash: '#/c/x' }), '/?a=1');
  assert.equal(withoutHash({}), '/');
});

// ---------------------------------------------------------------- clipboard

function fakeDoc({ exec = true, throws = false } = {}) {
  const doc = {
    appended: [],
    removed: 0,
    selected: 0,
    body: {
      appendChild(el) {
        doc.appended.push(el);
      },
    },
    createElement(tag) {
      const attrs = {};
      return {
        tag,
        value: '',
        style: {},
        attrs,
        setAttribute: (k, v) => {
          attrs[k] = v;
        },
        select: () => {
          doc.selected += 1;
        },
        remove: () => {
          doc.removed += 1;
        },
      };
    },
    execCommand(cmd) {
      doc.cmd = cmd;
      if (throws) throw new Error('nope');
      return exec;
    },
  };
  return doc;
}

test('copy: clipboard API first, textarea fallback, false when neither works', async () => {
  const written = [];
  assert.equal(await copyText('u1', { clipboard: { writeText: async (t) => written.push(t) } }), true);
  assert.deepEqual(written, ['u1']);

  // Clipboard refused: the fallback copies.
  let doc = fakeDoc();
  const denied = { writeText: async () => Promise.reject(new Error('denied')) };
  assert.equal(await copyText('u2', { clipboard: denied, doc }), true);
  assert.equal(doc.cmd, 'copy');
  assert.equal(doc.appended[0].value, 'u2');
  assert.equal(doc.appended[0].attrs.readonly, '');
  assert.equal(doc.selected, 1);
  assert.equal(doc.removed, 1, 'the textarea is removed');

  // No clipboard API at all (insecure context).
  doc = fakeDoc({ exec: false });
  assert.equal(await copyText('u3', { doc }), false);
  assert.equal(doc.removed, 1);
  doc = fakeDoc({ throws: true });
  assert.equal(await copyText('u4', { clipboard: {}, doc }), false);
  assert.equal(doc.removed, 1);
  assert.equal(await copyText('u5'), false);
  assert.equal(await copyText('u6', { doc: { body: null } }), false);
  assert.ok(COPY_DONE && COPY_FAILED);
});

// ---------------------------------------------------------------- opening

function conv(name, { joined = true, msgs = [] } = {}) {
  return { name, joined, log: { byMsgid: new Map(msgs.map((m) => [m.msgid, m])) } };
}

/** Fake deps: a world of conversations and a context table. */
function world({ api = true, convs = {}, contexts = {}, members = null, people = null, jump = true, joinLater = null } = {}) {
  const calls = [];
  const d = {
    calls,
    hasApi: () => api,
    async fetchContext(id) {
      calls.push(['context', id]);
      const c = contexts[id];
      if (!c) throw Object.assign(new Error('not found'), { status: 404 });
      if (c instanceof Error) throw c;
      return c;
    },
    conversation: (label) => convs[label.toLowerCase()] || null,
    isMember: (label) => (members ? members.includes(label.toLowerCase()) : null),
    async waitJoined(name, ms) {
      calls.push(['wait', name, ms]);
      if (joinLater && joinLater === name) {
        convs[name.toLowerCase()] = conv(name);
        return true;
      }
      return false;
    },
    knownPerson: (nick) => (people ? people.includes(nick) : null),
    openConversation(label) {
      calls.push(['open', label]);
      return true;
    },
    async jumpTo(label, msgid, opts) {
      calls.push(['jump', label, msgid, opts.quiet, Boolean(opts.context)]);
      return typeof jump === 'function' ? jump(label, msgid) : jump;
    },
    async openThread(label, root) {
      calls.push(['thread', label, root]);
    },
  };
  return d;
}

const ctx = (convLabel, msgid, extra = {}) => ({ conv: convLabel, msgid, messages: [{ msgid, reply_to: null, ...extra }] });

test('open: a conversation link selects the channel or DM', async () => {
  let d = world({ convs: { '#lab': conv('#lab') } });
  assert.deepEqual(await openPermalink(parsePermalink('#/c/%23lab'), d), { ok: true, conv: '#lab', thread: false });
  assert.deepEqual(d.calls, [['open', '#lab']]);

  d = world({ people: ['bob'] });
  assert.equal((await openPermalink(parsePermalink('#/c/%40bob'), d)).ok, true);
  assert.equal((await openPermalink(parsePermalink('#/c/%40nobody'), d)).ok, false, 'unknown person');
  // People unknown (sidecar away): try the DM.
  assert.equal((await openPermalink(parsePermalink('#/c/%40nobody'), world())).ok, true);

  // A channel that is not joined yet: wait for the JOIN.
  d = world({ joinLater: '#late' });
  assert.equal((await openPermalink(parsePermalink('#/c/%23late'), d)).ok, true);
  assert.deepEqual(d.calls[0], ['wait', '#late', JOIN_WAIT_MS]);
  // Never joined, or the sidecar says not a member: the same error.
  d = world();
  assert.deepEqual(await openPermalink(parsePermalink('#/c/%23secret'), d), { ok: false, reason: 'error' });
  d = world({ members: ['#lab'], convs: { '#x': conv('#x', { joined: false }) } });
  assert.deepEqual(await openPermalink(parsePermalink('#/c/%23x'), d), { ok: false, reason: 'error' });
  assert.ok(!d.calls.some((c) => c[0] === 'wait'), 'no wait when the sidecar says no');
  // openConversation refuses.
  d = world({ convs: { '#lab': conv('#lab') } });
  d.openConversation = () => false;
  assert.equal((await openPermalink(parsePermalink('#/c/%23lab'), d)).ok, false);
  assert.deepEqual(await openPermalink({ malformed: true }, d), { ok: false, reason: 'error' });
  assert.deepEqual(await openPermalink(null, d), { ok: false, reason: 'error' });
});

test('open: a DM message resolves its conversation from the context response (viewer-relative)', async () => {
  // alice copied #/c/@bob/m/d1; bob opens it: the sidecar says it is @alice for him.
  const d = world({ contexts: { d1: ctx('@alice', 'd1') } });
  const res = await openPermalink(parsePermalink('#/c/%40bob/m/d1'), d);
  assert.deepEqual(res, { ok: true, conv: '@alice', thread: false });
  assert.deepEqual(d.calls, [
    ['context', 'd1'],
    ['jump', '@alice', 'd1', true, true],
  ]);
});

test('open: replies open their thread; thread links open the pane on the root', async () => {
  let d = world({ convs: { '#lab': conv('#lab') }, contexts: { r2: ctx('#lab', 'r2', { reply_to: 'r1' }) } });
  assert.deepEqual(await openPermalink(parsePermalink('#/c/%23lab/t/r1/m/r2'), d), { ok: true, conv: '#lab', thread: true });
  assert.deepEqual(d.calls.at(-1), ['jump', '#lab', 'r2', true, true]);

  d = world({ convs: { '#lab': conv('#lab') }, contexts: { r1: ctx('#lab', 'r1') } });
  assert.deepEqual(await openPermalink(parsePermalink('#/c/%23lab/t/r1'), d), { ok: true, conv: '#lab', thread: true });
  assert.deepEqual(d.calls.slice(-2), [
    ['jump', '#lab', 'r1', true, true],
    ['thread', '#lab', 'r1'],
  ]);

  // A top-level message already loaded.
  d = world({ convs: { '#lab': conv('#lab') }, contexts: { m1: ctx('#lab', 'm1') } });
  assert.deepEqual(await openPermalink(parsePermalink('#/c/%23lab/m/m1'), d), { ok: true, conv: '#lab', thread: false });
});

test('open: missing, forbidden, foreign, and broken responses all give the same error', async () => {
  const cases = [
    world({ convs: { '#lab': conv('#lab') } }), // 404
    world({ contexts: { m1: Object.assign(new Error('x'), { status: 403 }) } }),
    world({ contexts: { m1: ctx('#lab', 'other') } }), // anchor missing from the window
    world({ contexts: { m1: { conv: 'nope', messages: [{ msgid: 'm1' }] } } }),
    world({ contexts: { m1: { conv: '#lab' } } }),
    world({ contexts: { m1: ctx('#lab', 'm1') } }), // not joined and never will be
    world({ convs: { '#lab': conv('#lab') }, contexts: { m1: ctx('#lab', 'm1') }, jump: false }),
  ];
  for (const d of cases) assert.deepEqual(await openPermalink(parsePermalink('#/c/%23lab/m/m1'), d), { ok: false, reason: 'error' });
  // Whatever the hash said, the answer is the same.
  for (const h of ['#/c/%23secret/m/m1', '#/c/%40ghost/m/m1', '#/c/%23lab/t/m1']) {
    assert.deepEqual(await openPermalink(parsePermalink(h), world()), { ok: false, reason: 'error' }, h);
  }
  assert.ok(PERMALINK_ERROR.length > 0);
  assert.doesNotMatch(PERMALINK_ERROR, /#|@/, 'never names the conversation');
});

test('open: without the sidecar only a loaded message opens; otherwise "needs the API"', async () => {
  const loaded = conv('#lab', { msgs: [{ msgid: 'm1' }, { msgid: 'm2', detached: true }, { msgid: 'r1', replyTo: 'm1' }] });
  let d = world({ api: false, convs: { '#lab': loaded } });
  assert.deepEqual(await openPermalink(parsePermalink('#/c/%23lab/m/m1'), d), { ok: true, conv: '#lab', thread: false });
  assert.deepEqual(d.calls, [['jump', '#lab', 'm1', true, false]]);
  assert.deepEqual(await openPermalink(parsePermalink('#/c/%23lab/t/m1/m/r1'), d), { ok: true, conv: '#lab', thread: true });
  assert.deepEqual(await openPermalink(parsePermalink('#/c/%23lab/m/m2'), d), { ok: false, reason: 'needs-api' });
  assert.deepEqual(await openPermalink(parsePermalink('#/c/%23lab/m/zz'), d), { ok: false, reason: 'needs-api' });
  d = world({ api: false });
  assert.deepEqual(await openPermalink(parsePermalink('#/c/%40bob/m/m1'), d), { ok: false, reason: 'needs-api' });
  assert.deepEqual(d.calls, [], 'nothing opened');
});

// ---------------------------------------------------------------- waiting

function fakeSubject() {
  const fns = new Set();
  return {
    subscribe(fn) {
      fns.add(fn);
      return () => fns.delete(fn);
    },
    emit() {
      for (const fn of [...fns]) fn();
    },
    get size() {
      return fns.size;
    },
  };
}

test('waitFor: now, on a change, aborted, or timed out; always unsubscribes', async () => {
  const clock = createFakeClock();
  const sub = fakeSubject();
  assert.equal(await waitFor({ subscribe: sub.subscribe, test: () => true, ms: 10, timers: clock }), true);

  let ok = false;
  let p = waitFor({ subscribe: sub.subscribe, test: () => ok, ms: 1000, timers: clock });
  sub.emit();
  ok = true;
  sub.emit();
  sub.emit();
  assert.equal(await p, true);
  assert.equal(sub.size, 0);

  let gone = false;
  p = waitFor({ subscribe: sub.subscribe, test: () => false, abort: () => gone, ms: 1000, timers: clock });
  gone = true;
  sub.emit();
  assert.equal(await p, false);
  assert.equal(sub.size, 0);

  p = waitFor({ subscribe: sub.subscribe, test: () => false, ms: 500, timers: clock });
  clock.advance(499);
  sub.emit();
  clock.advance(1);
  assert.equal(await p, false);
  assert.equal(sub.size, 0);
});

// ---------------------------------------------------------------- real deps

test('permalinkDeps: wires features and the client state', async () => {
  const clock = createFakeClock();
  const sub = fakeSubject();
  const lab = { name: '#Lab', joined: true, log: { byMsgid: new Map() } };
  const state = {
    registeredOnce: true,
    conversations: new Map([['#lab', lab]]),
    side: { members: new Set(['#lab']), people: ['Bob', 'carol'] },
  };
  let up = true;
  const calls = [];
  const features = {
    isOk: () => up,
    messageContext: async (id) => ({ conv: '#lab', msgid: id, messages: [] }),
    openConversation: (label) => calls.push(['open', label]) > 0,
    jumpTo: async (label, id, opts) => calls.push(['jump', label, id, opts]) > 0,
  };
  const client = { state, subscribe: sub.subscribe };
  const d = permalinkDeps({ features, client, openThread: (c, root) => calls.push(['thread', c.name, root]), timers: clock });
  assert.equal(d.hasApi(), true);
  assert.deepEqual(await d.fetchContext('m1'), { conv: '#lab', msgid: 'm1', messages: [] });
  assert.equal(d.conversation('#LAB'), lab);
  assert.equal(d.conversation('nope'), null);
  assert.equal(d.conversation('#other'), null);
  assert.equal(d.isMember('#lab'), true);
  assert.equal(d.isMember('#other'), false);
  assert.equal(d.isMember('bad'), null);
  assert.equal(d.knownPerson('bob'), true);
  assert.equal(d.knownPerson('dave'), false);
  assert.equal(d.openConversation('#lab'), true);
  assert.equal(await d.jumpTo('#lab', 'm1', { quiet: true }), true);
  d.openThread('#lab', 'r1');
  d.openThread('#gone', 'r1');
  assert.deepEqual(calls, [
    ['open', '#lab'],
    ['jump', '#lab', 'm1', { quiet: true }],
    ['thread', '#Lab', 'r1'],
  ]);

  // The JOIN wait follows the client state.
  assert.equal(await d.waitJoined('#lab', 100), true);
  let p = d.waitJoined('#late', 1000);
  state.conversations.set('#late', { name: '#late', joined: true });
  sub.emit();
  assert.equal(await p, true);
  p = d.waitJoined('#never', 1000);
  state.registeredOnce = false;
  sub.emit();
  assert.equal(await p, false, 'signed out while waiting');

  up = false;
  assert.equal(d.isMember('#lab'), null);
  assert.equal(d.knownPerson('bob'), null);
  up = true;
  state.side.people = [];
  assert.equal(d.knownPerson('bob'), null);
});

// ---------------------------------------------------------------- router

function routerWorld(hash = '') {
  const w = {
    hash,
    ready: false,
    cleared: 0,
    opened: [],
    release: null,
  };
  w.router = createPermalinkRouter({
    readHash: () => w.hash,
    clearHash: () => {
      w.cleared += 1;
      w.hash = '';
    },
    isReady: () => w.ready,
    open: (link) => {
      w.opened.push(link);
      if (link.conv === '#slow') return new Promise((r) => (w.release = r));
      if (link.conv === '#throws') throw new Error('boom');
      return Promise.resolve();
    },
  });
  return w;
}

test('router: waits until ready, clears the hash, opens once', async () => {
  const w = routerWorld('#/c/%23lab/m/m1');
  assert.deepEqual(w.router.capture(), { conv: '#lab', msgid: 'm1', root: null });
  assert.equal(w.opened.length, 0, 'not ready: waits');
  assert.equal(w.cleared, 0, 'the hash stays until it is handled (survives the login screen)');
  assert.equal(w.router.tick(), false);
  w.ready = true;
  await w.router.tick();
  assert.deepEqual(w.opened, [{ conv: '#lab', msgid: 'm1', root: null }]);
  assert.equal(w.cleared, 1);
  assert.equal(w.hash, '');
  assert.equal(w.router.pending, null);
  // Later state changes do not reopen it.
  assert.equal(w.router.tick(), false);
  assert.equal(w.opened.length, 1);
});

test('router: ignores other hashes; malformed links still go to open (it shows the error)', async () => {
  const w = routerWorld('#main');
  w.ready = true;
  assert.equal(w.router.capture(), null);
  assert.equal(w.cleared, 0);
  w.hash = '#/c/nope';
  w.router.capture();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.opened, [{ malformed: true }]);
  assert.equal(w.cleared, 1);
  // open() throwing does not wedge the router.
  w.hash = '#/c/%23throws';
  w.router.capture();
  await new Promise((r) => setImmediate(r));
  assert.equal(w.router.busy, false);
  w.hash = '#/c/%23ok';
  w.router.capture();
  await new Promise((r) => setImmediate(r));
  assert.equal(w.opened.at(-1).conv, '#ok');
});

test('router: one link at a time; a newer hash replaces a waiting one; drop forgets it', async () => {
  const w = routerWorld('#/c/%23slow');
  w.ready = true;
  w.router.capture();
  await new Promise((r) => setImmediate(r));
  assert.equal(w.router.busy, true);
  w.hash = '#/c/%23a';
  w.router.capture();
  w.hash = '#/c/%23b';
  w.router.capture();
  assert.equal(w.router.pending.conv, '#b');
  assert.equal(w.opened.length, 1);
  w.release();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.opened.map((l) => l.conv), ['#slow', '#b']);

  w.ready = false;
  w.hash = '#/c/%23c';
  w.router.capture();
  w.router.drop();
  w.ready = true;
  assert.equal(w.router.tick(), false);
  assert.equal(w.opened.length, 2);
});

test('notification: opens the message, or its conversation when the message is gone', async () => {
  const link = notificationLink('#lab', 'm1');
  assert.deepEqual(link, { conv: '#lab', msgid: 'm1', root: null, notification: true });
  for (const [c, id] of [['', 'm1'], [null, 'm1'], ['#lab', ''], ['#lab', undefined], ['#lab', 'a/b'], ['nope', 'm1']]) {
    assert.equal(notificationLink(c, id), null);
  }

  let d = world({ convs: { '#lab': conv('#lab') }, contexts: { m1: ctx('#lab', 'm1', { reply_to: 'r1' }) } });
  assert.deepEqual(await openPermalink(link, d), { ok: true, conv: '#lab', thread: true });

  d = world({ convs: { '#lab': conv('#lab') } });
  assert.deepEqual(await openPermalink(link, d), { ok: true, conv: '#lab', thread: false });
  assert.deepEqual(d.calls, [['context', 'm1'], ['open', '#lab']]);

  d = world({ members: [] });
  assert.deepEqual(await openPermalink(link, d), { ok: false, reason: 'error' });

  const w = routerWorld('');
  w.router.queue(link);
  assert.equal(w.router.pending, link);
  w.ready = true;
  await w.router.tick();
  assert.deepEqual(w.opened, [link]);
});
