// Home triage (core/triage.js): the Unreads feed with Catch Up, the
// Threads view, live updates, and their panels. The store runs against the
// real API client and the fake sidecar, with a fake clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import { makeMessage } from '../public/js/core/messages.js';
import { conversationBackView, navTab } from '../public/js/core/mobile.js';
import {
  catchupView,
  createTriage,
  feedGroup,
  REFETCH_MS,
  THREAD_PREVIEW,
  threadEntry,
  TRIAGE_TEXT,
  unreadTotals,
} from '../public/js/core/triage.js';
import { renderThreads, renderUnreads } from '../public/js/ui/panels.js';
import { createFakeClock } from './helpers/fakes.mjs';
import { apiMsg, createFakeSidecar, settle, threadItem } from './helpers/fake-sidecar.mjs';
import { installMiniDom } from './helpers/mini-dom.mjs';

function setup({ ok = true, muted = [], visible = true, sendReply = null, configure = null } = {}) {
  const clock = createFakeClock();
  const sc = createFakeSidecar();
  if (configure) configure(sc);
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch, setTimeout: clock.setTimeout });
  api.setCredentials('alice', 'pw');
  const seen = { read: [], entries: [], allRead: 0, sent: [], errors: [], toasts: [], changes: 0 };
  const env = { ok, visible, muted: new Set(muted) };
  const triage = createTriage({
    api,
    timers: clock,
    now: clock.now,
    isOk: () => env.ok,
    isMuted: (label) => env.muted.has(label),
    isVisible: () => env.visible,
    self: () => ({ nick: 'alice', account: 'alice' }),
    onConvRead: (label) => seen.read.push(label),
    onEntry: (e) => seen.entries.push(e),
    onAllRead: () => {
      seen.allRead += 1;
    },
    sendReply:
      sendReply ||
      ((label, root, text) => {
        seen.sent.push([label, root, text]);
        return 1;
      }),
    onError: (e, what) => seen.errors.push([what, e && e.status]),
    toast: (t) => seen.toasts.push(t),
    onChange: () => {
      seen.changes += 1;
    },
  });
  return { clock, sc, api, triage, seen, env, settle: (ms = 0) => settle(clock, ms) };
}

const live = (msgid, author, text, extra = {}) =>
  makeMessage({ msgid, author, account: author, text, time: Date.parse('2026-12-28T12:00:00Z'), ...extra });

// ---------------------------------------------------------------- pure helpers

test('feedGroup and threadEntry convert sidecar objects; bad ones are null', () => {
  const g = feedGroup({
    conv: '#Lab',
    unread: 2,
    mentions: 1,
    last_read: 'dsc1',
    has_more: true,
    messages: [apiMsg('dsc2', 'bob', 'hi *there*'), apiMsg('dsc3', 'bob', '', { deleted: true }), null],
  });
  assert.equal(g.key, 'channel:#lab');
  assert.deepEqual([g.unread, g.mentions, g.lastRead, g.hasMore], [2, 1, 'dsc1', true]);
  assert.deepEqual(g.messages.map((m) => [m.msgid, m.author, m.text]), [['dsc2', 'bob', 'hi *there*']], 'deleted messages are dropped');
  assert.equal(feedGroup({ conv: 'nope' }), null);
  assert.equal(feedGroup(null), null);
  const bare = feedGroup({ conv: '@Bob' });
  assert.deepEqual([bare.key, bare.unread, bare.messages.length, bare.lastRead], ['dm:bob', 0, 0, null]);

  const t = threadEntry(threadItem('#lab', apiMsg('dsc10', 'alice', 'root'), [apiMsg('dsc11', 'bob', 'a'), apiMsg('dsc12', 'carol', 'b')], { unread: 1 }));
  assert.equal(t.rootId, 'dsc10');
  assert.equal(t.root.text, 'root');
  assert.deepEqual(t.replies.map((r) => r.replyTo), ['dsc10', 'dsc10']);
  assert.deepEqual([t.replyCount, t.unreadCount, t.lastRead], [2, 1, null]);
  assert.deepEqual(t.participants, ['alice', 'bob', 'carol']);
  assert.equal(threadEntry({ conv: '#lab' }), null);
  assert.equal(threadEntry({ conv: 'x', root: apiMsg('d', 'a', 'b') }), null);
  assert.equal(threadEntry(null), null);
  const odd = threadEntry({ conv: '@bob', root: apiMsg('d1', 'bob', 'r') });
  assert.deepEqual([odd.replies, odd.participants, odd.replyCount], [[], [], 0]);
});

test('unreadTotals and catchupView', () => {
  const groups = [
    { key: 'a', unread: 2, mentions: 1 },
    { key: 'b', unread: 1, mentions: 0 },
    { key: 'c', unread: 0, mentions: 2 },
  ];
  assert.deepEqual(unreadTotals(groups), { unread: 3, mentions: 3, conversations: 3 });
  assert.deepEqual(unreadTotals(null), { unread: 0, mentions: 0, conversations: 0 });
  let v = catchupView(groups);
  assert.deepEqual([v.current.key, v.n, v.m, v.finished, v.kept], ['a', 1, 3, false, 0]);
  // Kept "a" unread: b is next, 2 of 3.
  v = catchupView(groups, { done: 1, skipped: new Set(['a']) });
  assert.deepEqual([v.current.key, v.n, v.m, v.kept], ['b', 2, 3, 1]);
  // Read b (gone from the list): c is 3 of 3.
  v = catchupView([groups[0], groups[2]], { done: 2, skipped: new Set(['a']) });
  assert.deepEqual([v.current.key, v.n, v.m], ['c', 3, 3]);
  v = catchupView([groups[0]], { done: 3, skipped: new Set(['a']) });
  assert.deepEqual([v.current, v.n, v.m, v.finished, v.kept], [null, 3, 3, true, 1]);
  assert.equal(catchupView(null).finished, true);
});

test('mobile: Unreads and Threads are Home views; back from a conversation returns to them', () => {
  assert.equal(conversationBackView('unreads'), 'unreads');
  assert.equal(conversationBackView('threads'), 'threads');
  assert.equal(navTab({ view: 'unreads', mode: 'home' }), 'home');
  assert.equal(navTab({ view: 'threads', mode: 'home' }), 'home');
});

// ---------------------------------------------------------------- Unreads

test('unreads: the feed loads grouped, muted conversations left out', async () => {
  const t = setup({
    muted: ['#quiet'],
    configure(sc) {
      sc.feed = [
        { conv: '#lab', unread: 2, mentions: 1, messages: [apiMsg('dsc1', 'bob', 'one'), apiMsg('dsc2', 'bob', 'ping @alice')] },
        { conv: '#quiet', unread: 5, mentions: 0, messages: [apiMsg('dsc3', 'bob', 'shh')] },
        { conv: '@carol', unread: 1, mentions: 0, messages: [apiMsg('dse-1', 'carol', 'hey', { target: 'alice' })] },
        { conv: '#gdm-00000000000a', unread: 1, mentions: 0, messages: [apiMsg('dsc4', 'bob', 'group')] },
        { conv: '#muted-on-server', unread: 1, mentions: 0, muted: true, messages: [apiMsg('dsc5', 'bob', 'x')] },
      ];
    },
  });
  const p = t.triage.openUnreads();
  assert.equal(t.triage.store.unreads.loading, true);
  await p;
  const u = t.triage.store.unreads;
  assert.equal(u.loaded, true);
  assert.equal(u.fallback, false);
  assert.deepEqual(t.triage.groups().map((g) => g.conv), ['#lab', '@carol', '#gdm-00000000000a']);
  assert.deepEqual(t.triage.totals(), { unread: 4, mentions: 1, conversations: 3 });
  assert.equal(t.sc.callsTo('GET', '/v1/unreads/feed')[0].query.get('limit_per_conv'), '50');
  // Muting while open hides the group at once (client mute state).
  t.env.muted.add('@carol');
  assert.deepEqual(t.triage.groups().map((g) => g.conv), ['#lab', '#gdm-00000000000a']);
  assert.ok(t.seen.changes > 0);
});

test('unreads: live messages join their group (top), replies only when they mention you', async () => {
  const t = setup({ configure: (sc) => (sc.feed = [{ conv: '#lab', unread: 1, mentions: 0, messages: [apiMsg('dsc1', 'bob', 'one')] }]) });
  // Before the view opens nothing is collected.
  t.triage.onIncoming({ label: '#lab', msg: live('dsc0', 'bob', 'early') });
  await t.triage.openUnreads();
  t.triage.onIncoming({ label: '@carol', msg: live('dse-2', 'carol', 'new dm') });
  assert.deepEqual(t.triage.groups().map((g) => g.conv), ['@carol', '#lab']);
  t.triage.onIncoming({ label: '#lab', msg: live('dsc5', 'bob', 'two') });
  t.triage.onIncoming({ label: '#lab', msg: live('dsc5', 'bob', 'two') }); // a duplicate
  t.triage.onIncoming({ label: '#lab', msg: live('dsc6', 'bob', 'in a thread', { replyTo: 'dsc1' }) });
  t.triage.onIncoming({ label: '#lab', msg: live('dsc7', 'bob', '@alice look', { replyTo: 'dsc1' }), mention: true });
  t.triage.onIncoming({ label: '#lab', msg: live('dsc8', 'alice', 'mine'), own: true });
  t.triage.onIncoming({ label: 'bogus', msg: live('dsc9', 'bob', 'x') });
  t.triage.onIncoming({ label: '#lab', msg: null });
  t.env.muted.add('#muted');
  t.triage.onIncoming({ label: '#muted', msg: live('dsc10', 'bob', 'x') });
  const [lab, carol] = t.triage.groups();
  assert.equal(lab.conv, '#lab');
  assert.deepEqual(lab.messages.map((m) => m.msgid), ['dsc1', 'dsc5', 'dsc7']);
  assert.deepEqual([lab.unread, lab.mentions], [2, 1], 'a mentioning reply counts as a mention only');
  assert.equal(carol.unread, 1);
  assert.notEqual(lab.messages[1].id, 'x', 'live messages are copies');
  // Closed: no more live additions.
  t.triage.closeUnreads();
  t.triage.onIncoming({ label: '#lab', msg: live('dsc11', 'bob', 'later') });
  assert.equal(t.triage.groups()[0].messages.length, 3);
});

test('unreads: messages arriving while the feed loads are kept', async () => {
  const t = setup({ configure: (sc) => (sc.feed = [{ conv: '#lab', unread: 1, mentions: 0, messages: [apiMsg('dsc1', 'bob', 'one')] }]) });
  const p = t.triage.openUnreads();
  t.triage.onIncoming({ label: '#lab', msg: live('dsc1', 'bob', 'one') }); // already in the feed
  t.triage.onIncoming({ label: '#lab', msg: live('dsc2', 'bob', 'two') });
  await p;
  assert.deepEqual(t.triage.groups()[0].messages.map((m) => m.msgid), ['dsc1', 'dsc2']);
  assert.equal(t.triage.groups()[0].unread, 2);
});

test('unreads: mark as read posts up to the newest message shown and clears the badge', async () => {
  const t = setup({
    configure: (sc) =>
      (sc.feed = [
        { conv: '#lab', unread: 2, mentions: 0, messages: [apiMsg('dsc1', 'bob', 'one'), apiMsg('dsc2', 'bob', 'two')] },
        { conv: '@carol', unread: 1, mentions: 0, messages: [] },
      ]),
  });
  await t.triage.openUnreads();
  const lab = t.triage.groups()[0];
  assert.equal(await t.triage.markRead(lab.key), true);
  assert.deepEqual(t.seen.read, ['#lab']);
  const [post] = t.sc.callsTo('POST', '/v1/read');
  assert.deepEqual(post.body, { conv: '#lab', msgid: 'dsc2' });
  assert.equal(t.seen.entries[0].conv, '#lab');
  assert.deepEqual(t.triage.groups().map((g) => g.conv), ['@carol']);
  // A group without messages (an older sidecar) marks the whole conversation.
  await t.triage.markRead('dm:carol');
  assert.deepEqual(t.sc.callsTo('POST', '/v1/read')[1].body, { conv: '@carol' });
  assert.equal(await t.triage.markRead('dm:nobody'), false);
});

test('unreads: a live message not ingested yet is retried; a failure puts the group back', async () => {
  const t = setup({ configure: (sc) => (sc.feed = [{ conv: '#lab', unread: 1, mentions: 0, messages: [apiMsg('dsc1', 'bob', 'one')] }]) });
  await t.triage.openUnreads();
  t.triage.onIncoming({ label: '#lab', msg: live('dsc9', 'bob', 'fresh') });
  let tries = 0;
  t.sc.on('POST', '/v1/read', (req) => {
    tries += 1;
    if (tries < 2) return { status: 404, body: { error: 'not found' } };
    return { conv: req.body.conv, unread: 0, mentions: 0, last_read: req.body.msgid };
  });
  const p = t.triage.markRead('channel:#lab');
  await t.settle(500);
  assert.equal(await p, true);
  assert.equal(tries, 2);
  assert.equal(t.seen.entries[0].last_read, 'dsc9');

  t.triage.onIncoming({ label: '@carol', msg: live('dse-1', 'carol', 'hi') });
  t.triage.onIncoming({ label: '#lab', msg: live('dsc10', 'bob', 'more') });
  t.sc.on('POST', '/v1/read', () => ({ status: 500, body: { error: 'boom' } }));
  assert.equal(await t.triage.markRead('channel:#lab'), false);
  assert.deepEqual(t.triage.groups().map((g) => g.conv), ['#lab', '@carol'], 'back in its place');
  assert.match(t.seen.toasts[0], /history service/);
  assert.deepEqual(t.seen.errors.at(-1), ['read', 500]);
  // Not connected to the sidecar: nothing is sent.
  t.env.ok = false;
  assert.equal(await t.triage.markRead('channel:#lab'), false);
  assert.equal(t.seen.toasts.at(-1), TRIAGE_TEXT.needsApi);
});

test('unreads: mark all read, with the per-conversation fallback and a failure', async () => {
  const feed = () => [
    { conv: '#lab', unread: 1, mentions: 0, messages: [apiMsg('dsc1', 'bob', 'one')] },
    { conv: '@carol', unread: 1, mentions: 0, messages: [apiMsg('dse-1', 'carol', 'hi')] },
  ];
  const t = setup({ configure: (sc) => (sc.feed = feed()) });
  await t.triage.openUnreads();
  assert.equal(await t.triage.markAllRead(), true);
  assert.equal(t.sc.callsTo('POST', '/v1/read/all').length, 1);
  assert.equal(t.seen.allRead, 1);
  assert.deepEqual(t.triage.groups(), []);

  // An older sidecar without /v1/read/all: one POST /v1/read each.
  t.sc.feed = feed();
  await t.triage.loadUnreads();
  t.sc.on('POST', '/v1/read/all', () => ({ status: 404, body: { error: 'not found' } }));
  assert.equal(await t.triage.markAllRead(), true);
  assert.deepEqual(t.sc.callsTo('POST', '/v1/read').map((c) => c.body.conv), ['#lab', '@carol']);

  // A failure restores the list (with anything that arrived meanwhile).
  t.sc.feed = feed();
  await t.triage.loadUnreads();
  t.sc.on('POST', '/v1/read/all', () => ({ status: 503, body: { error: 'busy' } }));
  const p = t.triage.markAllRead();
  t.triage.onIncoming({ label: '#new', msg: live('dsc50', 'bob', 'x') });
  assert.equal(await p, false);
  assert.deepEqual(t.triage.groups().map((g) => g.conv), ['#lab', '@carol', '#new']);
  t.env.ok = false;
  assert.equal(await t.triage.markAllRead(), false);
});

test('unreads: an older sidecar falls back to counts; errors and no sidecar show a notice', async () => {
  const t = setup({
    configure(sc) {
      sc.triageOff = true;
      sc.on('GET', '/v1/unread', () => ({
        conversations: [
          { conv: '#lab', unread: 3, mentions: 0, last_read: 'dsc1', muted: false },
          { conv: '#quiet', unread: 3, mentions: 0, muted: true },
          { conv: '@bob', unread: 0, mentions: 0 },
          null,
        ],
      }));
    },
  });
  await t.triage.openUnreads();
  assert.equal(t.triage.store.unreads.fallback, true);
  assert.deepEqual(t.triage.groups().map((g) => [g.conv, g.unread, g.messages.length]), [['#lab', 3, 0]]);

  t.sc.on('GET', '/v1/unreads/feed', () => ({ status: 500, body: { error: 'boom' } }));
  t.sc.triageOff = false;
  await t.triage.loadUnreads();
  assert.match(t.triage.store.unreads.error, /history service had a problem/);
  assert.deepEqual(t.seen.errors.at(-1), ['unreads feed', 500]);

  t.env.ok = false;
  await t.triage.loadUnreads();
  assert.equal(t.triage.store.unreads.error, TRIAGE_TEXT.needsApi);
});

test('unreads: collapse, and the Catch Up pass (mark read, keep unread, restart)', async () => {
  const t = setup({
    configure: (sc) =>
      (sc.feed = ['#a', '#b', '#c'].map((conv, i) => ({ conv, unread: 1, mentions: 0, messages: [apiMsg(`dsc${i + 1}`, 'bob', conv)] }))),
  });
  await t.triage.openUnreads();
  t.triage.toggleCollapsed('channel:#a');
  assert.equal(t.triage.isCollapsed('channel:#a'), true);
  t.triage.toggleCollapsed('channel:#a');
  assert.equal(t.triage.isCollapsed('channel:#a'), false);

  let v = t.triage.catchup();
  assert.deepEqual([v.current.conv, v.n, v.m], ['#a', 1, 3]);
  assert.equal(t.triage.catchupNext(), true); // keep #a unread
  v = t.triage.catchup();
  assert.deepEqual([v.current.conv, v.n, v.m], ['#b', 2, 3]);
  assert.equal(await t.triage.catchupMarkRead(), true);
  v = t.triage.catchup();
  assert.deepEqual([v.current.conv, v.n, v.m], ['#c', 3, 3]);
  // A failed read stays on the same step.
  t.sc.on('POST', '/v1/read', () => ({ status: 500, body: { error: 'x' } }));
  assert.equal(await t.triage.catchupMarkRead(), false);
  v = t.triage.catchup();
  assert.deepEqual([v.current.conv, v.n, v.m], ['#c', 3, 3]);
  t.triage.catchupNext();
  v = t.triage.catchup();
  assert.deepEqual([v.finished, v.kept], [true, 2]);
  assert.equal(t.triage.catchupNext(), false);
  assert.equal(await t.triage.catchupMarkRead(), false);
  // Back from a conversation: the pass continues; from the nav it restarts.
  await t.triage.openUnreads({ restart: false });
  assert.equal(t.triage.catchup().finished, true);
  t.triage.catchupRestart();
  assert.equal(t.triage.catchup().current.conv, '#a');
  t.triage.catchupNext();
  await t.triage.openUnreads();
  assert.equal(t.triage.catchup().n, 1);
});

// ---------------------------------------------------------------- Threads

function threadsFixture(sc) {
  sc.threadList = [
    threadItem('#lab', apiMsg('dsc10', 'alice', 'root one'), [apiMsg('dsc11', 'bob', 'r1'), apiMsg('dsc12', 'bob', 'r2')], { unread: 1 }),
    threadItem('@bob', apiMsg('dse-20', 'bob', 'dm root', { target: 'alice' }), [apiMsg('dse-21', 'alice', 'mine')]),
  ];
}

test('threads: the list loads; unread ones are marked read while viewed and keep their dot', async () => {
  const t = setup({ configure: threadsFixture });
  await t.triage.openThreads();
  const th = t.triage.store.threads;
  assert.deepEqual(th.items.map((x) => x.rootId), ['dsc10', 'dse-20']);
  assert.equal(t.sc.callsTo('GET', '/v1/threads')[0].query.get('limit'), '20');
  await t.settle();
  assert.equal(t.sc.callsTo('POST', '/v1/threads/dsc10/read').length, 1);
  assert.equal(t.sc.callsTo('POST', '/v1/threads/dse-20/read').length, 0, 'read threads are left alone');
  assert.equal(t.triage.isUnread(th.items[0]), true);
  assert.equal(t.triage.isUnread(th.items[1]), false);
  assert.equal(t.triage.isUnread(null), false);
  // A reload (the server now says read) keeps the dot while the view stays open.
  await t.triage.loadThreads({ quiet: true });
  assert.equal(th.items[0].unreadCount, 0);
  assert.equal(t.triage.isUnread(th.items[0]), true);
  await t.settle();
  assert.equal(t.sc.callsTo('POST', '/v1/threads/dsc10/read').length, 1, 'posted once per view');
  // Reopening starts fresh: no dot any more.
  t.triage.closeThreads();
  await t.triage.openThreads();
  assert.equal(t.triage.isUnread(t.triage.store.threads.items[0]), false);
});

test('threads: a hidden tab marks nothing until it is seen; opening the pane clears the dot', async () => {
  const t = setup({ visible: false, configure: threadsFixture });
  await t.triage.openThreads();
  await t.settle();
  assert.equal(t.sc.callsTo('POST', '/v1/threads/dsc10/read').length, 0);
  assert.equal(t.triage.isUnread(t.triage.store.threads.items[0]), true);
  t.env.visible = true;
  const before = t.seen.changes;
  t.triage.seen();
  await t.settle();
  assert.equal(t.sc.callsTo('POST', '/v1/threads/dsc10/read').length, 1);
  assert.ok(t.seen.changes > before);
  t.triage.seen(); // nothing new
  t.triage.threadOpened('dsc10');
  assert.equal(t.triage.isUnread(t.triage.store.threads.items[0]), false);
  t.triage.threadOpened('dsc10'); // already read
  t.triage.threadOpened('nope');
  // A thread read the sidecar refuses with 404 is ignored; others are reported.
  t.sc.threadList[0].unread_count = 0;
  t.sc.threadList[1].unread_count = 2;
  t.sc.on('POST', '/v1/threads/([^/]+)/read', () => ({ status: 500, body: { error: 'x' } }));
  t.triage.closeThreads();
  await t.triage.openThreads();
  await t.settle();
  assert.deepEqual(t.seen.errors.at(-1), ['thread read', 500]);
});

test('threads: load more, an older sidecar, and errors', async () => {
  const t = setup({
    configure(sc) {
      sc.threadList = Array.from({ length: 25 }, (_, i) => threadItem('#lab', apiMsg(`dsc${100 + i}`, 'alice', `root ${i}`), [apiMsg(`dsc${200 + i}`, 'bob', 'r')]));
    },
  });
  await t.triage.openThreads();
  const th = t.triage.store.threads;
  assert.equal(th.items.length, 20);
  assert.equal(th.hasMore, true);
  await t.triage.loadMoreThreads();
  assert.equal(th.items.length, 25);
  assert.equal(th.hasMore, false);
  assert.equal(t.sc.callsTo('GET', '/v1/threads')[1].query.get('before'), 'dsc119');
  // The cursor thread is gone: nothing older.
  th.hasMore = true;
  t.sc.threadList.pop();
  await t.triage.loadMoreThreads();
  assert.equal(th.hasMore, false);
  // A 5xx shows an error (not for a quiet refetch).
  t.sc.on('GET', '/v1/threads', () => ({ status: 502, body: { error: 'x' } }));
  await t.triage.loadThreads({ quiet: true });
  assert.equal(th.error, null);
  await t.triage.loadThreads();
  assert.match(th.error, /history service/);
  // An older sidecar: the view says so.
  t.sc.on('GET', '/v1/threads', () => ({ status: 404, body: { error: 'not found' } }));
  await t.triage.loadThreads();
  assert.equal(th.unavailable, true);
  t.env.ok = false;
  await t.triage.loadThreads();
  assert.equal(th.error, TRIAGE_TEXT.needsApi);
  // Load more with nothing loaded does nothing.
  t.triage.reset();
  t.env.ok = true;
  const n = t.sc.calls.length;
  await t.triage.loadMoreThreads();
  assert.equal(t.sc.calls.length, n);
});

test('threads: live replies join their thread; unknown roots refetch after the ingest lag', async () => {
  const t = setup({ configure: threadsFixture });
  t.triage.onIncoming({ label: '#lab', msg: live('dsc13', 'bob', 'ignored', { replyTo: 'dsc10' }) }); // view closed
  await t.triage.openThreads();
  await t.settle();
  const th = t.triage.store.threads;
  // A reply in the DM thread from bob: it moves to the top with a dot and is marked read.
  t.triage.onIncoming({ label: '@bob', msg: live('dse-22', 'bob', 'new reply', { replyTo: 'dse-20' }) });
  assert.deepEqual(th.items.map((x) => x.rootId), ['dse-20', 'dsc10']);
  const dm = th.items[0];
  assert.deepEqual([dm.replyCount, dm.unreadCount], [2, 1]);
  assert.equal(t.triage.isUnread(dm), true);
  await t.settle();
  assert.equal(t.sc.callsTo('POST', '/v1/threads/dse-20/read').length, 1);
  await t.settle(REFETCH_MS[0] + 50);
  assert.equal(t.sc.callsTo('POST', '/v1/threads/dse-20/read').length, 2, 'posted again after the ingest lag');
  // Duplicates, the root itself, and a same-msgid root in another conversation are ignored.
  t.triage.onIncoming({ label: '@bob', msg: live('dse-22', 'bob', 'new reply', { replyTo: 'dse-20' }) });
  assert.equal(dm.replyCount, 2);
  // Only the newest THREAD_PREVIEW replies are kept.
  for (let i = 0; i < 4; i++) t.triage.onIncoming({ label: '#lab', msg: live(`dsc3${i}`, 'carol', `r${i}`, { replyTo: 'dsc10' }) });
  const lab = th.items[0];
  assert.equal(lab.rootId, 'dsc10');
  assert.equal(lab.replies.length, THREAD_PREVIEW);
  assert.equal(lab.replyCount, 6);
  // Your own reply from elsewhere: no dot bump.
  const unread = lab.unreadCount;
  t.triage.onIncoming({ label: '#lab', msg: live('dsc40', 'alice', 'me', { replyTo: 'dsc10' }), own: true });
  assert.equal(lab.unreadCount, unread);
  // A reply to a thread the list does not have: refetch after REFETCH_MS.
  t.sc.threadList.unshift(threadItem('#lab', apiMsg('dsc50', 'alice', 'my old message'), [apiMsg('dsc51', 'bob', 'first reply')], { unread: 1 }));
  const gets = t.sc.callsTo('GET', '/v1/threads').length;
  t.triage.onIncoming({ label: '#lab', msg: live('dsc51', 'bob', 'first reply', { replyTo: 'dsc50' }) });
  t.triage.onIncoming({ label: '#lab', msg: live('dsc52', 'bob', 'second', { replyTo: 'dsc50' }) }); // restarts the delays
  await t.settle(REFETCH_MS[0] - 100);
  assert.equal(t.sc.callsTo('GET', '/v1/threads').length, gets);
  await t.settle(200);
  assert.equal(t.sc.callsTo('GET', '/v1/threads').length, gets + 1);
  assert.equal(th.items[0].rootId, 'dsc50');
  assert.equal(th.items.length, 3, 'a refetch keeps the threads it did not return');
  await t.settle(REFETCH_MS[1] + 100);
  assert.equal(t.sc.callsTo('GET', '/v1/threads').length, gets + 2, 'one more try for a slow ingest');
  await t.settle(10_000);
  assert.equal(t.sc.callsTo('GET', '/v1/threads').length, gets + 2);
});

test('threads: inline reply sends to the root, shows at once, and refetches', async () => {
  const t = setup({ configure: threadsFixture });
  await t.triage.openThreads();
  assert.equal(t.triage.reply('dsc10', '   '), false);
  assert.equal(t.triage.reply('nope', 'hi'), false);
  assert.equal(t.triage.reply('dsc10', 'on it'), true);
  assert.deepEqual(t.seen.sent, [['#lab', 'dsc10', 'on it']]);
  const it = t.triage.store.threads.items[0];
  assert.equal(it.replies.at(-1).text, 'on it');
  assert.equal(it.replies.at(-1).author, 'alice');
  assert.equal(it.replyCount, 3);
  const gets = t.sc.callsTo('GET', '/v1/threads').length;
  await t.settle(REFETCH_MS[0] + 50);
  assert.equal(t.sc.callsTo('GET', '/v1/threads').length, gets + 1);
  // Closing the view cancels the second refetch.
  t.triage.closeThreads();
  await t.settle(REFETCH_MS[1] + 50);
  assert.equal(t.sc.callsTo('GET', '/v1/threads').length, gets + 1);

  const refused = setup({ configure: threadsFixture, sendReply: () => 0 });
  await refused.triage.openThreads();
  assert.equal(refused.triage.reply('dsc10', 'hi'), false);
  assert.equal(refused.triage.store.threads.items[0].replyCount, 2);
});

test('reset drops late results and timers of the old session', async () => {
  const t = setup({ configure: threadsFixture });
  t.sc.feed = [{ conv: '#lab', unread: 1, mentions: 0, messages: [apiMsg('dsc1', 'bob', 'one')] }];
  const a = t.triage.openUnreads();
  const b = t.triage.openThreads();
  t.triage.reset();
  await Promise.all([a, b]);
  assert.equal(t.triage.store.unreads.loaded, false);
  assert.equal(t.triage.store.threads.loaded, false);
  await t.triage.openThreads();
  t.triage.reply('dsc10', 'x');
  t.triage.reset();
  const gets = t.sc.callsTo('GET', '/v1/threads').length;
  await t.settle(10_000);
  assert.equal(t.sc.callsTo('GET', '/v1/threads').length, gets);
  // A failure after reset is dropped too.
  await t.triage.openUnreads();
  t.sc.on('POST', '/v1/read', () => ({ status: 500, body: {} }));
  const p = t.triage.markRead('channel:#lab');
  t.triage.reset();
  assert.equal(await p, false);
  assert.deepEqual(t.triage.groups(), []);
});

test('createTriage has working defaults', () => {
  const t = createTriage();
  assert.equal(t.rev, 0);
  assert.deepEqual(t.groups(), []);
  t.onIncoming({ label: '#x', msg: live('a', 'b', 'c') });
  assert.equal(t.reply('x', 'y'), false);
});

// ---------------------------------------------------------------- panels

function stubMsgs(calls) {
  return (el, items, label) => {
    calls.push([label, items.map((m) => m.msgid)]);
    for (const m of items) el.appendChild(document.createElement('div')).dataset.testid = 'message';
  };
}

test('panels: Unreads list, Catch Up, empty, fallback, error, loading', () => {
  const uninstall = installMiniDom();
  try {
    const box = document.createElement('div');
    const calls = [];
    const did = [];
    const handlers = {
      title: (label) => (label.startsWith('#gdm-') ? 'Ann, Bob' : label.replace(/^@/, '')),
      renderMsgs: stubMsgs(calls),
      onMarkRead: (g) => did.push(['read', g.conv]),
      onToggle: (g) => did.push(['toggle', g.conv]),
      onJump: (g) => did.push(['jump', g.conv]),
      onMarkAll: () => did.push(['all']),
      onNext: (g) => did.push(['next', g.conv]),
      onRestart: () => did.push(['restart']),
    };
    const groups = [
      feedGroup({ conv: '#gdm-00000000000a', unread: 2, mentions: 1, has_more: true, messages: [apiMsg('dsc1', 'bob', 'a'), apiMsg('dsc2', 'bob', 'b')] }),
      feedGroup({ conv: '@carol', unread: 1, mentions: 0, messages: [] }),
      feedGroup({ conv: '#lab', unread: 1, mentions: 0, messages: [apiMsg('dsc3', 'bob', 'c')] }),
    ];
    const u = { loaded: true, loading: false, error: null, fallback: false };
    renderUnreads(box, { u, groups, totals: unreadTotals(groups), isCollapsed: (k) => k === 'channel:#lab' }, handlers);
    const view = box.byTestid('unreads-view')[0];
    assert.equal(view.dataset.mode, 'list');
    const rows = box.byTestid('unreads-group');
    assert.deepEqual(rows.map((r) => [r.dataset.conv, r.dataset.collapsed]), [
      ['#gdm-00000000000a', 'false'],
      ['@carol', 'false'],
      ['#lab', 'true'],
    ]);
    assert.equal(rows[0].byTestid('triage-conv-name')[0].textContent, 'Ann, Bob', 'group DMs show their label');
    assert.ok(!rows[0].textContent.includes('#gdm-'));
    assert.match(rows[0].textContent, /2 new messages · 1 mention/);
    assert.match(rows[0].textContent, /Older unread messages/);
    assert.match(rows[1].textContent, /Direct message/);
    assert.match(rows[1].textContent, /Open the conversation/);
    assert.deepEqual(calls, [['#gdm-00000000000a', ['dsc1', 'dsc2']]], 'collapsed groups draw no messages');
    assert.match(box.byTestid('unreads-summary')[0].textContent, /4 new messages in 3 conversations/);
    rows[0].byTestid('unreads-mark-read')[0].click();
    rows[1].byTestid('unreads-jump')[0].click();
    rows[2].byTestid('unreads-collapse')[0].click();
    assert.equal(rows[2].byTestid('unreads-collapse')[0].getAttribute('aria-expanded'), 'false');
    box.byTestid('unreads-mark-all')[0].click();
    assert.deepEqual(did, [['read', '#gdm-00000000000a'], ['jump', '@carol'], ['toggle', '#lab'], ['all']]);

    // Catch Up: one at a time, with progress and Keep unread.
    did.length = 0;
    renderUnreads(box, { u, groups, totals: unreadTotals(groups), catchup: catchupView(groups, { done: 1, skipped: new Set(['x']) }) }, handlers);
    assert.equal(box.byTestid('unreads-view')[0].dataset.mode, 'catchup');
    assert.equal(box.byTestid('catchup-progress')[0].textContent, '2 of 4');
    assert.equal(box.byTestid('unreads-group').length, 1);
    assert.equal(box.byTestid('unreads-collapse').length, 0);
    box.byTestid('catchup-next')[0].click();
    box.byTestid('unreads-mark-read')[0].click();
    assert.deepEqual(did, [['next', '#gdm-00000000000a'], ['read', '#gdm-00000000000a']]);
    renderUnreads(box, { u, groups, totals: unreadTotals(groups), catchup: catchupView(groups, { done: 3, skipped: new Set(groups.map((g) => g.key)) }) }, handlers);
    assert.match(box.byTestid('catchup-done')[0].textContent, /kept 3 conversations unread/);
    box.byTestid('catchup-restart')[0].click();
    assert.deepEqual(did.at(-1), ['restart']);

    // Empty: all caught up (list and Catch Up alike); no Mark all.
    for (const catchup of [null, catchupView([])]) {
      renderUnreads(box, { u, groups: [], totals: unreadTotals([]), catchup }, handlers);
      assert.equal(box.byTestid('unreads-empty')[0].textContent, "You're all caught up");
      assert.equal(box.byTestid('unreads-mark-all').length, 0);
    }
    renderUnreads(box, { u: { ...u, fallback: true }, groups, totals: unreadTotals(groups) }, handlers);
    assert.equal(box.byTestid('unreads-fallback').length, 1);
    renderUnreads(box, { u: { ...u, error: 'nope' }, groups: [], totals: unreadTotals([]) }, handlers);
    assert.equal(box.byTestid('unreads-error')[0].textContent, 'nope');
    assert.equal(box.byTestid('unreads-empty').length, 0);
    renderUnreads(box, { u: { loaded: false, loading: true }, groups: [], totals: unreadTotals([]) }, handlers);
    assert.equal(box.byTestid('unreads-loading').length, 1);
  } finally {
    uninstall();
  }
});

test('panels: Threads items, dot, earlier replies, reply box, more, and states', () => {
  const uninstall = installMiniDom();
  try {
    const box = document.createElement('div');
    const calls = [];
    const did = [];
    const forms = new Map();
    const replyBox = (it) => {
      if (!forms.has(it.rootId)) forms.set(it.rootId, document.createElement('form'));
      return forms.get(it.rootId);
    };
    const items = [
      threadEntry(threadItem('#lab', apiMsg('dsc10', 'alice', 'root'), [1, 2, 3, 4, 5].map((i) => apiMsg(`dsc1${i}`, 'bob', `r${i}`)), { unread: 2 })),
      threadEntry(threadItem('@bob', apiMsg('dse-1', 'bob', 'dm root'), [apiMsg('dse-2', 'alice', 'one')])),
    ];
    const opts = {
      title: (l) => l,
      isUnread: (it) => it.unreadCount > 0,
      renderMsgs: stubMsgs(calls),
      replyBox,
      onOpen: (it) => did.push(['open', it.rootId]),
      onMore: () => did.push(['more']),
    };
    renderThreads(box, { items, hasMore: true, loaded: true, loading: false, error: null, unavailable: false }, opts);
    const rows = box.byTestid('threads-item');
    assert.deepEqual(rows.map((r) => [r.dataset.root, r.dataset.unread]), [['dsc10', 'true'], ['dse-1', 'false']]);
    assert.equal(rows[0].byTestid('threads-unread').length, 1);
    assert.equal(rows[1].byTestid('threads-unread').length, 0);
    assert.equal(rows[0].byTestid('threads-count')[0].textContent, '5 replies');
    assert.equal(rows[1].byTestid('threads-count')[0].textContent, '1 reply');
    assert.equal(rows[0].byTestid('threads-earlier')[0].textContent, '2 earlier replies');
    assert.deepEqual(calls[0], ['#lab', ['dsc10', 'dsc13', 'dsc14', 'dsc15']], 'root and the latest replies');
    rows[0].byTestid('threads-open')[0].click();
    rows[0].byTestid('threads-earlier')[0].click();
    box.byTestid('threads-more')[0].click();
    assert.deepEqual(did, [['open', 'dsc10'], ['open', 'dsc10'], ['more']]);
    const form = forms.get('dsc10');
    renderThreads(box, { items, hasMore: false, loaded: true }, opts);
    assert.equal(form.parentNode, box.byTestid('threads-item')[0], 'the same reply form is reused');
    assert.equal(box.byTestid('threads-more').length, 0);
    renderThreads(box, { items: [], loaded: true }, opts);
    assert.equal(box.byTestid('threads-empty').length, 1);
    renderThreads(box, { items: [], loading: true }, opts);
    assert.equal(box.byTestid('threads-loading').length, 1);
    renderThreads(box, { items: [], error: 'bad' }, opts);
    assert.equal(box.byTestid('threads-error')[0].textContent, 'bad');
    renderThreads(box, { items: [], unavailable: true, hasMore: true }, opts);
    assert.equal(box.byTestid('threads-unavailable').length, 1);
    assert.equal(box.byTestid('threads-more').length, 0);
  } finally {
    uninstall();
  }
});
