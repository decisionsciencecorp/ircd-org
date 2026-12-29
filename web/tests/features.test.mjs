// Integration: features.js driving the real IRC controller (fake socket) and
// the real API client (fake sidecar), with a fake clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import { createClient } from '../public/js/core/client.js';
import {
  API_RETRY_MS,
  createFeatures,
  NOTICES,
  READ_DELAY_MS,
  RECONCILE_MS,
  SEARCH_PAGE,
  UNREAD_POLL_MS,
} from '../public/js/core/features.js';
import { threadItems } from '../public/js/core/meta.js';
import { messageActions, runMessageAction } from '../public/js/core/mobile.js';
import { createPush } from '../public/js/core/push.js';
import { getConversation } from '../public/js/core/state.js';
import { memoryStorage } from '../public/js/core/storage.js';
import { createFakeClock, socketFactory } from './helpers/fakes.mjs';
import { apiMsg, createFakeSidecar, flush, settle } from './helpers/fake-sidecar.mjs';
import { fakePushBrowser, VAPID_KEY } from './helpers/fake-push.mjs';

const HTTPS = { protocol: 'https:', host: 'chat.test' };
const LS = ':srv CAP * LS :message-tags server-time account-tag batch sasl=PLAIN draft/chathistory echo-message';
const FILE_A = 'a'.repeat(32);
const FILE_B = 'b'.repeat(32);

function historyBatch(s, target, ids, { author = 'bob' } = {}) {
  s.recv('@label=x :srv BATCH +h draft/chathistory');
  for (const i of ids) {
    const t = new Date(Date.parse('2026-12-28T09:00:00Z') + i * 1000).toISOString();
    s.recv(`@batch=h;msgid=dsc${i};time=${t};account=${author} :${author}!${author}@dsc.local PRIVMSG ${target} :history ${i}`);
  }
  s.recv(':srv BATCH -h');
}

async function boot({ apiEnabled = true, history = [1, 2, 3], setup = null, visible = true, push = null } = {}) {
  const clock = createFakeClock();
  const sc = createFakeSidecar();
  if (setup) setup(sc);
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
  const blobs = { made: [], revoked: [] };
  const logs = [];
  let isVisible = visible;
  const features = createFeatures({
    client,
    api,
    timers: clock,
    now: clock.now,
    location: HTTPS,
    isVisible: () => isVisible,
    createObjectURL: () => {
      const u = `blob:https://chat.test/${blobs.made.length + 1}`;
      blobs.made.push(u);
      return u;
    },
    revokeObjectURL: (u) => blobs.revoked.push(u),
    logger: (...a) => logs.push(a),
    push: push ? push(api, clock) : null,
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
  historyBatch(s, '#general', history);
  await settle(clock, 1000);
  const state = client.state;
  return {
    clock,
    sc,
    api,
    client,
    features,
    s,
    state,
    blobs,
    logs,
    setVisible(v) {
      isVisible = v;
      features.setVisible(v);
    },
    conv: (name) => getConversation(state, name),
    /** Server lines in, then let async work run. */
    async recv(...lines) {
      s.recv(...lines);
      await flush();
    },
  };
}

const sent = (s, from) => s.since(from);

test('sign-in opens a sidecar session and loads people, DMs, channels, unread, and Activity', async () => {
  const t = await boot({
    setup(sc) {
      sc.channels = ['#general', '#random'];
      sc.on('GET', '/v1/dms', () => ({ conversations: [{ peer: 'bob', last_msgid: 'dse-1' }] }));
      sc.on('GET', '/v1/unread', () => ({
        conversations: [
          { conv: '#general', unread: 2, mentions: 1, last_read: 'dsc1' },
          { conv: '@carol', unread: 1, mentions: 1, last_read: null },
        ],
      }));
      sc.on('GET', '/v1/activity', () => ({ items: [], unread: 3, has_more: false }));
      sc.on('GET', '/v1/channels/([^/]+)/tags', (req) => {
        assert.equal(req.params[0], '#general');
        assert.equal(req.query.get('msgids'), 'dsc1,dsc2,dsc3');
        return {
          channel: '#general',
          messages: [
            { msgid: 'dsc1', reply_to: null, reply_count: 1, reactions: [{ reaction: '👍', count: 1, accounts: ['carol'] }], edited: true, text: 'history 1 (fixed)', deleted: false, pinned: true, file: null },
            { msgid: 'dsc2', reply_to: 'dsc1', reply_count: 0, reactions: [], edited: false, deleted: false, pinned: false, file: null },
          ],
        };
      });
    },
  });
  const { state, sc, features, s } = t;
  assert.equal(state.side.status, 'ok');
  assert.equal(features.isOk(), true);
  assert.deepEqual(state.side.people, ['alice', 'bob', 'carol']);
  assert.ok(state.side.members.has('#general'));
  assert.equal(t.conv('bob').type, 'dm');
  assert.equal(t.conv('carol').unread, 1, 'DMs with unread messages appear');
  assert.ok(s.sent.includes('JOIN #random'), 'rejoins channels the sidecar knows');
  assert.equal(state.side.activityUnread, 3);

  // Tags from the sidecar decorate the CHATHISTORY replay.
  const g = t.conv('#general');
  const m1 = g.log.byMsgid.get('dsc1');
  assert.equal(m1.replyCount, 1);
  assert.equal(m1.pinned, true);
  assert.equal(m1.edited, true);
  assert.equal(m1.text, 'history 1 (fixed)');
  assert.equal(g.log.byMsgid.get('dsc2').replyTo, 'dsc1');
  assert.deepEqual(features.timeline(g).map((m) => m.msgid), ['dsc1', 'dsc3']);

  // The open conversation is marked read, after capturing the divider.
  assert.deepEqual(g.divider, { lastRead: 'dsc1', count: 2 });
  assert.equal(g.unread, 0);
  const reads = sc.callsTo('POST', '/v1/read');
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0].body, { conv: '#general' });

  // The token is only ever a header.
  for (const c of sc.calls) assert.doesNotMatch(c.url, /t1000/);
  assert.equal(sc.callsTo('POST', '/v1/session').length, 1);
});

test('history pages fetch tags again; joins wait for the sidecar to see the member', async () => {
  let seen = 0;
  const full = Array.from({ length: 50 }, (_, i) => i + 1);
  const t = await boot({
    history: full,
    setup(sc) {
      sc.on('GET', '/v1/channels', () => {
        seen += 1;
        // #late shows up only on the third look.
        return { channels: seen >= 3 ? ['#general', '#late'] : ['#general'] };
      });
    },
  });
  const { sc, s, client, clock } = t;
  const before = sc.callsTo('GET', '/v1/channels/.*/tags').length;
  client.loadOlder('#general');
  assert.match(s.last(), /^CHATHISTORY BEFORE #general msgid=dsc1 /);
  historyBatch(s, '#general', []);
  await flush();
  assert.equal(sc.callsTo('GET', '/v1/channels/.*/tags').length, before, 'empty page: nothing to ask');

  client.join('#late');
  await t.recv('@account=alice :alice!alice@dsc.local JOIN #late');
  historyBatch(s, '#late', [10, 11]);
  await settle(clock, 3000);
  const lateTags = sc.callsTo('GET', '/v1/channels/%23late/tags');
  assert.ok(lateTags.length >= 1);
  assert.equal(lateTags[0].query.get('msgids'), 'dsc10,dsc11');
  assert.ok(t.state.side.members.has('#late'));

  // Leaving drops the membership.
  await t.recv(':alice!alice@dsc.local PART #late');
  assert.equal(t.state.side.members.has('#late'), false);
});

test('DMs load from the sidecar, page with before=, and unknown names are not kept', async () => {
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/dms/([^/]+)/messages', (req) => {
        const before = req.query.get('before');
        if (req.params[0] === 'bob' && !before) {
          return {
            peer: 'bob',
            has_more: true,
            messages: [
              apiMsg('dse-3', 'bob', 'newest', { target: 'alice', ts: '2026-12-28T11:00:03Z' }),
              apiMsg('dse-2', 'alice', 'middle', { target: 'bob', ts: '2026-12-28T11:00:02Z' }),
            ],
          };
        }
        if (before === 'dse-2') {
          return { peer: 'bob', has_more: false, messages: [apiMsg('dse-1', 'bob', 'oldest', { target: 'alice', ts: '2026-12-28T11:00:01Z' })] };
        }
        if (!before) return { peer: req.params[0], has_more: true, messages: [] };
        return { status: 400, body: { error: 'bad cursor' } };
      });
    },
  });
  const { client, features, sc, clock } = t;
  client.openDm('bob');
  await settle(clock, READ_DELAY_MS + 100);
  const bob = t.conv('bob');
  assert.deepEqual(bob.log.items.map((m) => m.msgid).sort(), ['dse-2', 'dse-3']);
  assert.equal(bob.log.apiLoaded, true);
  assert.equal(features.canLoadOlder('bob'), true);
  assert.deepEqual(sc.callsTo('POST', '/v1/read').at(-1).body, { conv: '@bob' });

  assert.equal(features.loadOlder('bob'), true);
  assert.equal(features.loadOlder('bob'), false, 'one page at a time');
  await flush();
  assert.deepEqual(bob.log.items.map((m) => m.msgid).sort(), ['dse-1', 'dse-2', 'dse-3']);
  assert.equal(bob.log.reachedStart, true);
  assert.equal(features.canLoadOlder('bob'), false);
  assert.equal(features.loadOlder('nobody'), false);

  // A bad cursor stops paging instead of retrying forever.
  client.openDm('carol');
  await settle(clock, 100);
  const carol = t.conv('carol');
  assert.equal(carol.log.apiLoaded, true);
  client.apply({ type: 'apiPage', target: 'carol', kind: 'merge', messages: [apiMsg('dse-9', 'carol', 'x', { target: 'alice' })] });
  carol.log.reachedStart = false;
  assert.equal(features.loadOlder('carol'), true);
  await flush();
  assert.equal(carol.log.reachedStart, true);
  assert.equal(carol.log.loadingOlder, false);

  // A name the sidecar does not know: opened (the shell explains), then dropped.
  client.openDm('zed');
  await flush();
  assert.equal(sc.callsTo('GET', '/v1/dms/zed/messages').length, 0, 'never asks about unknown people');
  assert.equal(features.isPerson('zed'), false);
  client.setActive('#general');
  await flush();
  assert.equal(t.conv('zed'), null);
});

test('threads: open with ingest retry, live replies, reply composer, errors, closing', async () => {
  let threadCalls = 0;
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/threads/([^/]+)', (req) => {
        if (req.params[0] !== 'dsc1') return { status: 404, body: { error: 'not found' } };
        threadCalls += 1;
        if (threadCalls === 1) return { status: 404, body: { error: 'not found' } }; // not ingested yet
        return {
          parent: apiMsg('dsc1', 'bob', 'history 1', { ts: '2026-12-28T09:00:01Z', reply_count: 1 }),
          replies: [apiMsg('dse-5', 'carol', 'old reply', { reply_to: 'dsc1', ts: '2026-12-28T09:30:00Z' })],
          has_more: false,
        };
      });
    },
  });
  const { features, state, clock, s } = t;
  features.openThread('#general', 'dsc1');
  assert.equal(state.side.thread.loading, true);
  await settle(clock, 500);
  assert.equal(threadCalls, 2);
  const th = state.side.thread;
  assert.equal(th.loading, false);
  assert.equal(th.error, null);
  const g = t.conv('#general');
  assert.deepEqual(threadItems(g.log, 'dsc1').map((m) => m.msgid), ['dse-5']);
  assert.ok(g.log.byMsgid.get('dse-5').detached);
  assert.deepEqual(features.timeline(g).map((m) => m.msgid), ['dsc1', 'dsc2', 'dsc3']);

  // A live reply joins the thread, not the timeline.
  await t.recv('@msgid=dsc7;account=bob;+draft/reply=dsc1 :bob!bob@dsc.local PRIVMSG #general :live reply');
  assert.deepEqual(threadItems(g.log, 'dsc1').map((m) => m.msgid), ['dse-5', 'dsc7']);
  assert.equal(features.timeline(g).length, 3);

  const n = s.sent.length;
  assert.equal(features.replyInThread('from the panel'), 1);
  assert.equal(sent(s, n)[0], '@+draft/reply=dsc1 PRIVMSG #general :from the panel');

  // A missing thread shows a plain error after the bounded retry.
  features.openThread('#general', 'gone');
  await settle(clock, 6000);
  assert.equal(state.side.thread.error, 'This thread is not available.');
  assert.equal(state.side.status, 'ok', 'a 404 is not an outage');

  features.closeThread();
  assert.equal(state.side.thread, null);
  assert.equal(features.replyInThread('x'), 0);

  // Switching conversations closes the panel.
  features.openThread('#general', 'dsc1');
  t.client.openDm('bob');
  await settle(clock, 100);
  assert.equal(state.side.thread, null);
});

test('reactions, edits, and deletes go through the client for own messages only', async () => {
  const t = await boot();
  const { features, s } = t;
  await t.recv('@msgid=dsc9;account=alice :alice!alice@dsc.local PRIVMSG #general :mine');
  const g = t.conv('#general');
  const theirs = g.log.byMsgid.get('dsc2');
  const mine = g.log.byMsgid.get('dsc9');

  let n = s.sent.length;
  assert.equal(features.toggleReaction('#general', theirs, '🔥'), true);
  assert.equal(features.toggleReaction('#general', theirs, '🔥'), true);
  assert.deepEqual(sent(s, n), [
    '@+draft/react=🔥;+draft/reply=dsc2 TAGMSG #general',
    '@+draft/unreact=🔥;+draft/reply=dsc2 TAGMSG #general',
  ]);
  assert.equal(features.toggleReaction('#general', { text: 'no id' }, '🔥'), false);

  assert.equal(features.isOwn(mine), true);
  assert.equal(features.isOwn(theirs), false);
  n = s.sent.length;
  assert.equal(features.editMessage('#general', theirs, 'nope'), false);
  assert.equal(features.deleteMessage('#general', theirs), false);
  assert.equal(features.editMessage('#general', mine, 'mine, edited'), true);
  assert.equal(features.deleteMessage('#general', mine), true);
  assert.deepEqual(sent(s, n), ['@+dsc/edit=dsc9 PRIVMSG #general :mine, edited', '@+dsc/delete=dsc9 TAGMSG #general']);
  assert.equal(mine.deleted, true);
});

test('Activity counts reactions to my messages and replies in my threads', async () => {
  const t = await boot();
  const { state } = t;
  await t.recv('@msgid=dsc9;account=alice :alice!alice@dsc.local PRIVMSG #general :my root');
  const start = state.side.activityUnread;
  await t.recv('@account=bob;+draft/react=👍;+draft/reply=dsc9 :bob!bob@dsc.local TAGMSG #general');
  assert.equal(state.side.activityUnread, start + 1);
  await t.recv('@msgid=dsc10;account=bob;+draft/reply=dsc9 :bob!bob@dsc.local PRIVMSG #general :reply to you');
  assert.equal(state.side.activityUnread, start + 2);
  // A reply in someone else's thread I have not joined: nothing.
  await t.recv('@msgid=dsc11;account=bob;+draft/reply=dsc3 :bob!bob@dsc.local PRIVMSG #general :aside');
  assert.equal(state.side.activityUnread, start + 2);
  // Once I have replied there, later replies count.
  await t.recv('@msgid=dsc12;account=alice;+draft/reply=dsc3 :alice!alice@dsc.local PRIVMSG #general :me too');
  await t.recv('@msgid=dsc13;account=carol;+draft/reply=dsc3 :carol!carol@dsc.local PRIVMSG #general :and me');
  assert.equal(state.side.activityUnread, start + 3);
});

test('unread: live bumps, read on open, sticky mark-unread, divider, polling, visibility', async () => {
  const t = await boot({
    setup(sc) {
      sc.channels = ['#general', '#random'];
      sc.on('POST', '/v1/unread', (req) => ({ conv: req.body.conv, unread: 3, mentions: 0, last_read: 'dsc1' }));
    },
  });
  const { sc, state, features, clock, client } = t;
  await t.recv('@account=alice :alice!alice@dsc.local JOIN #random');
  historyBatch(t.s, '#random', []);
  await settle(clock, 100);
  const random = t.conv('#random');

  await t.recv('@msgid=dsc20;account=bob :bob!bob@dsc.local PRIVMSG #random :hello all');
  await t.recv('@msgid=dsc21;account=bob :bob!bob@dsc.local PRIVMSG #random :@alice ping');
  assert.equal(random.unread, 2);
  assert.equal(random.mentions, 1);
  // Thread replies do not count as unread unless they mention me.
  await t.recv('@msgid=dsc22;account=bob;+draft/reply=dsc20 :bob!bob@dsc.local PRIVMSG #random :side note');
  assert.equal(random.unread, 2);

  // A message in the open conversation is read after a short delay.
  const reads = () => sc.callsTo('POST', '/v1/read').length;
  const r0 = reads();
  await t.recv('@msgid=dsc23;account=bob :bob!bob@dsc.local PRIVMSG #general :here');
  assert.equal(t.conv('#general').unread, 0);
  await settle(clock, READ_DELAY_MS + 100);
  assert.equal(reads(), r0 + 1);

  // Mark unread: the sidecar count shows and is not cleared by new activity.
  const g = t.conv('#general');
  assert.equal(await features.markUnread('#general', g.log.byMsgid.get('dsc2')), true);
  assert.deepEqual(sc.callsTo('POST', '/v1/unread')[0].body, { conv: '#general', msgid: 'dsc2' });
  assert.equal(g.unread, 3);
  assert.equal(g.manualUnread, true);
  await t.recv('@msgid=dsc24;account=bob :bob!bob@dsc.local PRIVMSG #general :more');
  assert.equal(g.unread, 4);
  await settle(clock, READ_DELAY_MS + 100);
  assert.equal(reads(), r0 + 1, 'mark unread is not undone');

  // Opening another conversation: divider snapshot, then read.
  client.setActive('#random');
  await flush();
  assert.equal(g.manualUnread, false);
  assert.deepEqual(random.divider, { lastRead: null, count: 2 });
  assert.equal(random.unread, 0);
  await settle(clock, READ_DELAY_MS + 100);
  assert.deepEqual(sc.callsTo('POST', '/v1/read').at(-1).body, { conv: '#random' });

  // Periodic reconciliation replaces counts from the sidecar.
  sc.on('GET', '/v1/unread', () => ({ conversations: [{ conv: '#general', unread: 7, mentions: 2, last_read: 'dsc3' }] }));
  await settle(clock, UNREAD_POLL_MS, 1000);
  assert.equal(g.unread, 7);
  assert.equal(g.mentions, 2);
  assert.equal(random.unread, 0);

  // A hidden tab does not mark read; coming back does.
  t.setVisible(false);
  await t.recv('@msgid=dsc25;account=bob :bob!bob@dsc.local PRIVMSG #random :while away');
  assert.equal(random.unread, 1);
  const r1 = reads();
  await settle(clock, READ_DELAY_MS + 100);
  assert.equal(reads(), r1);
  random.divider = null;
  t.setVisible(true);
  assert.equal(random.divider.count, 1);
  assert.equal(random.unread, 0);
  await settle(clock, READ_DELAY_MS + 100);
  assert.equal(reads(), r1 + 1);
});

test('Activity pane: open marks read, pages with before=, refreshes while open', async () => {
  const items = Array.from({ length: 5 }, (_, i) => ({
    id: 100 - i,
    kind: i % 2 ? 'reaction' : 'mention',
    conv: '#general',
    read: false,
    message: apiMsg(`dsc${i + 1}`, 'bob', `item ${i}`),
  }));
  let unread = 2;
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/activity', (req) => {
        const before = Number(req.query.get('before')) || Infinity;
        const limit = Number(req.query.get('limit'));
        const page = items.filter((x) => x.id < before).slice(0, limit === 1 ? 1 : 3);
        return { items: page, unread, has_more: items.filter((x) => x.id < before).length > page.length };
      });
      sc.on('POST', '/v1/activity/read', () => {
        unread = 0;
        return { status: 204 };
      });
    },
  });
  const { features, state, sc } = t;
  assert.equal(state.side.activityUnread, 2);
  await features.openActivity();
  assert.deepEqual(state.side.activity.items.map((x) => x.id), [100, 99, 98]);
  assert.equal(state.side.activity.hasMore, true);
  assert.equal(state.side.activityUnread, 0);
  assert.equal(sc.callsTo('POST', '/v1/activity/read').length, 1);

  await features.loadActivity({ more: true });
  assert.equal(sc.callsTo('GET', '/v1/activity').at(-1).query.get('before'), '98');
  assert.deepEqual(state.side.activity.items.map((x) => x.id), [100, 99, 98, 97, 96]);
  assert.equal(state.side.activity.hasMore, false);

  // While open, a mention reloads the list instead of bumping the badge.
  const gets = sc.callsTo('GET', '/v1/activity').length;
  await t.recv('@msgid=dsc30;account=bob :bob!bob@dsc.local PRIVMSG #general :@alice look');
  await flush();
  assert.equal(sc.callsTo('GET', '/v1/activity').length, gets + 1);
  assert.equal(state.side.activityUnread, 0);

  features.closeActivity();
  await t.recv('@msgid=dsc31;account=bob :bob!bob@dsc.local PRIVMSG #general :@alice again');
  assert.equal(state.side.activityUnread, 1);
});

test('search: results, paging by offset, plain errors, empty queries', async () => {
  const all = Array.from({ length: 25 }, (_, i) => ({
    conv: '#general',
    rank: i,
    message: apiMsg(`dsc${100 + i}`, 'bob', `deploy note ${i}`),
  }));
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/search', (req) => {
        const q = req.query.get('q');
        if (q.startsWith('in:')) return { status: q === 'in:#nope x' ? 404 : 400, body: { error: 'unknown modifier in:@' } };
        const offset = Number(req.query.get('offset')) || 0;
        const limit = Number(req.query.get('limit'));
        return { results: all.slice(offset, offset + limit), has_more: offset + limit < all.length };
      });
    },
  });
  const { features, state, sc } = t;
  await features.search('  deploy  ');
  assert.equal(state.side.search.query, 'deploy');
  assert.equal(state.side.search.results.length, SEARCH_PAGE);
  assert.equal(state.side.search.hasMore, true);
  await features.search(null, { more: true });
  assert.equal(sc.callsTo('GET', '/v1/search').at(-1).query.get('offset'), String(SEARCH_PAGE));
  assert.equal(state.side.search.results.length, 25);
  assert.equal(state.side.search.hasMore, false);

  await features.search('in:@ x');
  assert.equal(state.side.search.error, 'Search could not run: unknown modifier in:@');
  await features.search('in:#nope x');
  assert.match(state.side.search.error, /does not exist or you are not in it/);
  assert.equal(state.side.status, 'ok');
  await features.search('   ');
  assert.equal(state.side.search.error, 'Type something to search for.');
});

test('jumpTo: loaded messages, thread replies, contiguous and detached context, failures', async () => {
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/messages/([^/]+)/context', (req) => {
        const id = req.params[0];
        if (id === 'dsc4') {
          return { messages: [apiMsg('dsc3', 'bob', 'history 3', { ts: '2026-12-28T09:00:03Z' }), apiMsg('dsc4', 'bob', 'next', { ts: '2026-12-28T09:00:04Z' })] };
        }
        if (id === 'dsc900') {
          return {
            messages: [899, 900, 901].map((n) => apiMsg(`dsc${n}`, 'bob', `old ${n}`, { ts: new Date(Date.parse('2026-12-01T00:00:00Z') + n * 1000).toISOString() })),
          };
        }
        if (id === 'dse-7') return { messages: [apiMsg('dse-7', 'carol', 'in a thread', { reply_to: 'dsc1' })] };
        if (id === 'dse-40') return { messages: [apiMsg('dse-40', 'bob', 'dm text', { target: 'alice' })] };
        return { status: 404, body: { error: 'not found' } };
      });
      sc.on('GET', '/v1/threads/([^/]+)', () => ({ parent: apiMsg('dsc1', 'bob', 'history 1'), replies: [], has_more: false }));
    },
  });
  const { features, state, clock, client } = t;
  const g = t.conv('#general');

  assert.equal(await features.jumpTo('#general', 'dsc2'), true);
  assert.deepEqual({ ...state.side.highlight, seq: 0 }, { key: '#general', msgid: 'dsc2', where: 'main', seq: 0 });

  assert.equal(await features.jumpTo('#general', 'dsc4'), true);
  assert.equal(g.log.byMsgid.get('dsc4').detached, false, 'contiguous with what is loaded');
  assert.equal(g.contextView, null);

  assert.equal(await features.jumpTo('#general', 'dsc900'), true);
  assert.equal(g.log.byMsgid.get('dsc900').detached, true);
  assert.deepEqual(g.contextView, { anchor: 'dsc900', msgids: ['dsc899', 'dsc900', 'dsc901'] });
  assert.ok(!features.timeline(g).some((m) => m.msgid === 'dsc900'));
  features.jumpToLatest('#general');
  assert.equal(g.contextView, null);
  assert.equal(state.side.highlight, null);

  assert.equal(await features.jumpTo('#general', 'dse-7'), true);
  assert.equal(state.side.thread.root, 'dsc1');
  assert.equal(state.side.highlight.where, 'thread');
  // Now loaded: a second jump goes straight to the thread.
  features.closeThread();
  assert.equal(await features.jumpTo('#general', 'dse-7'), true);
  assert.equal(state.side.thread.root, 'dsc1');

  assert.equal(await features.jumpTo('@bob', 'dse-40'), true);
  assert.equal(state.activeKey, 'bob');
  assert.ok(t.conv('bob').log.byMsgid.has('dse-40'));

  const toasts = state.toasts.length;
  assert.equal(await features.jumpTo('#elsewhere', 'dsc1'), false);
  assert.match(state.toasts.at(-1).text, /not in #elsewhere/);
  const p = features.jumpTo('#general', 'dsc-gone');
  await settle(clock, 6000);
  assert.equal(await p, false);
  assert.equal(state.toasts.at(-1).text, 'That message is no longer available.');
  assert.ok(state.toasts.length > toasts);
  assert.equal(await features.jumpTo('bogus', 'x'), false);
  client.setActive('#general');
});

test('files: upload then post, 413, live file resolution, inline blobs, Files tab, delete', async () => {
  let uploads = 0;
  let listed = [];
  let listCalls = 0;
  const info = (id, extra = {}) => ({
    id,
    conv: '#general',
    uploader: 'alice',
    name: 'cat.png',
    mime: 'image/png',
    size: 3,
    ts: '2026-12-28T12:00:00Z',
    msgid: null,
    url: `/v1/files/${id}`,
    ...extra,
  });
  const t = await boot({
    setup(sc) {
      sc.on('POST', '/v1/files', (req) => {
        uploads += 1;
        if (req.query.get('name') === 'big.bin') return { status: 413, body: { error: 'too large' } };
        if (uploads === 1) return { status: 404, body: { error: 'not found' } }; // join not ingested yet
        return info(FILE_A);
      });
      sc.on('GET', '/v1/files', () => {
        listCalls += 1;
        return { conv: '#general', files: listed, has_more: false };
      });
      sc.on('GET', '/v1/files/([0-9a-f]{32})', (req) => ({ status: 200, body: { blob: req.params[0] } }));
      sc.on('DELETE', '/v1/files/([0-9a-f]{32})', (req) => (req.params[0] === FILE_B ? { status: 403, body: { error: 'forbidden' } } : { status: 204 }));
    },
  });
  const { features, state, sc, s, clock, blobs } = t;
  const g = t.conv('#general');

  const bytes = { name: 'cat.png', size: 3, type: 'image/png' };
  const n = s.sent.length;
  const p = features.uploadFiles('#general', [bytes]);
  await flush();
  assert.equal(state.side.uploads[0].status, 'uploading');
  await settle(clock, 500);
  const [out] = await p;
  assert.equal(out.id, FILE_A);
  const up = sc.callsTo('POST', '/v1/files').at(-1);
  assert.equal(up.query.get('conv'), '#general');
  assert.equal(up.query.get('name'), 'cat.png');
  assert.equal(up.body, bytes);
  assert.equal(up.headers['content-type'], 'application/octet-stream');
  assert.deepEqual(sent(s, n), [`@+dsc/file=${FILE_A} PRIVMSG #general :https://chat.test/api/v1/files/${FILE_A}`]);
  assert.equal(state.side.uploads.length, 0);
  assert.equal(g.log.items.at(-1).file.id, FILE_A);

  const [big] = await features.uploadFiles('#general', [{ name: 'big.bin', size: 1e9, type: '' }]);
  assert.equal(big, null);
  assert.equal(state.side.uploads[0].error, '"big.bin" is too large to upload.');
  assert.equal(state.side.status, 'ok');
  features.dismissUpload(state.side.uploads[0].id);
  assert.equal(state.side.uploads.length, 0);

  // Someone else's file message resolves once the sidecar lists it.
  listed = [];
  await t.recv(`@msgid=dsc40;account=bob;+dsc/file=${FILE_B} :bob!bob@dsc.local PRIVMSG #general :https://chat.test/api/v1/files/${FILE_B}`);
  const live = g.log.byMsgid.get('dsc40');
  assert.equal(live.fileId, FILE_B);
  assert.equal(live.file, null);
  listed = [info(FILE_B, { uploader: 'bob', name: 'notes.txt', mime: 'text/plain' })];
  await settle(clock, 500);
  assert.equal(live.file.name, 'notes.txt');
  assert.ok(listCalls >= 2);

  // Inline images: fetched with the bearer header, then an object URL.
  assert.equal(features.blobUrl(live.file), null);
  await flush();
  const url = features.blobUrl(live.file);
  assert.equal(url, 'blob:https://chat.test/1');
  const fetched = sc.callsTo('GET', `/v1/files/${FILE_B}`)[0];
  assert.match(fetched.headers.authorization, /^Bearer /);
  assert.equal(fetched.url.includes('Bearer'), false);
  assert.equal(features.blobFailed(live.file), false);
  assert.deepEqual(await features.fetchFile(live.file), { blob: FILE_B });

  // Files tab.
  features.setTab('#general', 'files');
  await flush();
  assert.equal(state.side.files.key, '#general');
  assert.equal(state.side.files.loaded, true);
  assert.equal(state.side.files.items[0].id, FILE_B);
  // Reconciling reloads the open tab quietly.
  const before = listCalls;
  await settle(clock, RECONCILE_MS, 1000);
  assert.ok(listCalls > before);

  // Delete: only the uploader.
  assert.equal(await features.deleteFile(listed[0]), false);
  assert.equal(state.toasts.at(-1).text, 'Only the person who uploaded a file can delete it.');
  assert.equal(await features.deleteFile(info(FILE_A)), true);
  assert.equal(g.log.items.find((m) => m.fileId === FILE_A), undefined);

  // Sign-out revokes object URLs.
  features.signOut();
  assert.deepEqual(blobs.revoked, ['blob:https://chat.test/1']);
});

test('pins and saves', async () => {
  const saves = [];
  const t = await boot({
    setup(sc) {
      sc.on('PUT', '/v1/pins/([^/]+)', () => ({ status: 204 }));
      sc.on('DELETE', '/v1/pins/([^/]+)', () => ({ status: 204 }));
      sc.on('GET', '/v1/pins', () => ({
        conv: '#general',
        pins: [{ message: apiMsg('dsc3', 'bob', 'history 3'), pinned_by: 'alice', pinned_at: '2026-12-28T12:00:00Z' }],
      }));
      sc.on('PUT', '/v1/saves/([^/]+)', (req) => {
        const msgid = req.params[0];
        let item = saves.find((x) => x.message.msgid === msgid);
        if (!item) {
          item = { id: saves.length + 1, conv: '#general', done: false, message: apiMsg(msgid, 'bob', 'saved') };
          saves.unshift(item);
        }
        if (req.body && typeof req.body.done === 'boolean') item.done = req.body.done;
        return { ...item };
      });
      sc.on('DELETE', '/v1/saves/([^/]+)', () => ({ status: 204 }));
      sc.on('GET', '/v1/saves', (req) => {
        const before = Number(req.query.get('before')) || Infinity;
        const page = saves.filter((x) => x.id < before).slice(0, 1);
        return { saves: page.map((x) => ({ ...x })), has_more: saves.filter((x) => x.id < before).length > 1 };
      });
    },
  });
  const { features, state, sc } = t;
  const g = t.conv('#general');
  const m2 = g.log.byMsgid.get('dsc2');

  assert.equal(await features.setPinned('#general', m2, true), true);
  assert.equal(m2.pinned, true);
  assert.equal(sc.callsTo('PUT', '/v1/pins/dsc2').length, 1);
  features.setTab('#general', 'pins');
  await flush();
  assert.equal(state.side.pins.items[0].message.msgid, 'dsc3');
  assert.equal(g.log.byMsgid.get('dsc3').pinned, true);
  assert.equal(await features.setPinned('#general', m2, false), true);
  assert.equal(m2.pinned, false);
  assert.equal(await features.setPinned('#nope', m2, true), false);

  assert.equal(await features.saveForLater(m2), true);
  assert.equal(state.toasts.at(-1).text, 'Saved for later.');
  assert.equal(await features.saveForLater(g.log.byMsgid.get('dsc3')), true);
  await features.loadSaves();
  assert.deepEqual(state.side.saves.items.map((x) => x.id), [2]);
  assert.equal(state.side.saves.hasMore, true);
  await features.loadSaves({ more: true });
  assert.equal(sc.callsTo('GET', '/v1/saves').at(-1).query.get('before'), '2');
  assert.deepEqual(state.side.saves.items.map((x) => x.id), [2, 1]);

  const item = state.side.saves.items[0];
  assert.equal(await features.setSaveDone(item, true), true);
  assert.equal(item.done, true);
  assert.deepEqual(sc.callsTo('PUT', '/v1/saves/dsc3').at(-1).body, { done: true });
  assert.equal(await features.removeSave(item), true);
  assert.deepEqual(state.side.saves.items.map((x) => x.id), [1]);
});

test('saves: changes made while the list reloads are kept', async () => {
  let saves = [
    { id: 2, conv: '#general', done: false, message: apiMsg('dsc3', 'bob', 'two') },
    { id: 1, conv: '#general', done: false, message: apiMsg('dsc2', 'bob', 'one') },
  ];
  let hold = null;
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/saves', async () => {
        const snapshot = saves.map((x) => ({ ...x }));
        if (hold) await hold;
        return { saves: snapshot, has_more: false };
      });
      sc.on('PUT', '/v1/saves/([^/]+)', (req) => {
        const item = saves.find((x) => x.message.msgid === req.params[0]);
        item.done = req.body.done;
        return { ...item };
      });
      sc.on('DELETE', '/v1/saves/([^/]+)', (req) => {
        saves = saves.filter((x) => x.message.msgid !== req.params[0]);
        return { status: 204 };
      });
    },
  });
  const { features, state } = t;
  await features.loadSaves();
  const [stale2, stale1] = state.side.saves.items;
  await features.loadSaves();
  assert.equal(await features.setSaveDone(stale2, true), true);
  assert.equal(state.side.saves.items[0].done, true);

  let release;
  hold = new Promise((r) => (release = r));
  const reload = features.loadSaves();
  await flush();
  assert.equal(await features.removeSave(stale1), true);
  hold = null;
  release();
  await reload;
  await flush();
  assert.deepEqual(state.side.saves.items.map((x) => x.id), [2]);
  assert.equal(state.side.saves.loading, false);
});

test('sidecar down: visible status, inline replies, notices, and recovery', async () => {
  let down = true;
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/people', () => (down ? { status: 503, body: { error: 'unavailable' } } : { people: ['alice', 'bob', 'carol'] }));
    },
  });
  const { features, state, clock, client } = t;
  assert.equal(state.side.status, 'down');
  assert.equal(features.isOk(), false);
  assert.equal(features.threadsOn(), false);
  await t.recv('@msgid=dsc50;account=bob;+draft/reply=dsc1 :bob!bob@dsc.local PRIVMSG #general :reply shows inline');
  assert.ok(features.timeline(t.conv('#general')).some((m) => m.msgid === 'dsc50'));

  await features.search('anything');
  assert.equal(state.side.search.error, NOTICES.needsApi);
  features.openThread('#general', 'dsc1');
  assert.equal(state.side.thread.error, NOTICES.needsApi);
  assert.equal(await features.setPinned('#general', t.conv('#general').log.byMsgid.get('dsc1'), true), false);
  assert.equal(state.toasts.at(-1).text, NOTICES.needsApi);
  assert.deepEqual(await features.uploadFiles('#general', [{ name: 'x', size: 1 }]), []);
  features.setTab('#general', 'files');
  assert.equal(state.side.files.error, NOTICES.needsApi);
  assert.equal(features.blobUrl({ id: FILE_A }), null);
  await features.loadActivity();
  await features.loadSaves();
  assert.equal(state.side.activity.loaded, false);

  down = false;
  await settle(clock, API_RETRY_MS + 100, 1000);
  assert.equal(state.side.status, 'ok');
  assert.equal(features.threadsOn(), true);

  // A network failure mid-session marks it down again.
  t.sc.down = true;
  client.setActive('#general');
  await features.search('again');
  assert.equal(state.side.status, 'down');
  assert.equal(state.side.search.error, 'The history service could not be reached.');
});

test('token expiry re-logs in once; pageHide and sign-out revoke the session', async () => {
  const t = await boot({ setup: (sc) => sc.on('GET', '/v1/search', () => ({ results: [], has_more: false })) });
  const { sc, features, api, state } = t;
  sc.expireTokens();
  await features.search('hello');
  assert.equal(sc.callsTo('POST', '/v1/session').length, 2);
  assert.equal(state.side.search.error, null);

  features.pageHide();
  await flush();
  const del = sc.callsTo('DELETE', '/v1/session');
  assert.equal(del.length, 1);
  assert.equal(del[0].init.keepalive, true);
  assert.equal(api.hasToken(), false);

  features.signOut();
  await flush();
  assert.equal(state.connection.status, 'idle');
  assert.equal(features._debug.running, false);
  assert.equal(api.hasToken(), false);
});

test('sign-out with a live token sends DELETE /v1/session; IRC failure drops the API session', async () => {
  const t = await boot();
  t.features.signOut();
  await flush();
  assert.equal(t.sc.callsTo('DELETE', '/v1/session').length, 1);

  const u = await boot();
  // A hard failure (for example a rejected password) ends the API session too.
  u.client.apply({ type: 'connection', status: 'failed', error: 'x' });
  await flush();
  assert.equal(u.features._debug.running, false);
  assert.equal(u.api.hasToken(), false);
});

test('without the sidecar the shell behaves as before', async () => {
  const t = await boot({ apiEnabled: false });
  const { sc, features, state, client } = t;
  assert.equal(features.enabled, false);
  assert.equal(sc.calls.length, 0);
  assert.equal(features.threadsOn(), false);
  await t.recv('@msgid=dsc60;account=bob;+draft/reply=dsc1 :bob!bob@dsc.local PRIVMSG #general :inline');
  assert.ok(features.timeline(t.conv('#general')).some((m) => m.msgid === 'dsc60'));
  client.openDm('bob');
  await flush();
  assert.equal(features.canLoadOlder('bob'), false);
  assert.equal(features.loadOlder('bob'), false);
  assert.equal(features.canLoadOlder('#general'), client.canLoadOlder('#general'));
  await features.search('x');
  assert.equal(state.side.search.error, NOTICES.needsApi);
  features.pageHide();
  features.signOut();
  assert.equal(sc.calls.length, 0);
});

test('presence is swept with WHO * on sign-in and on each visible poll', async () => {
  const t = await boot();
  const { s, state, clock } = t;
  assert.ok(s.sent.includes('WHO *'));
  s.recv(':srv 352 alice * dave dsc.local srv dave H :0 realname');
  s.recv(':srv 315 alice * :End of /WHO list');
  assert.equal(state.users.get('dave').offline, false);
  assert.equal(state.users.get('bob').offline, true);
  s.recv(':srv 352 alice * bob dsc.local srv bob H :0 realname');
  s.recv(':srv 315 alice bob :End of /WHO list');
  assert.equal(state.users.get('bob').offline, false);
  s.recv(':srv 315 alice 0 :End of /WHO list');
  assert.equal(state.users.get('dave').offline, true);
  const n = s.sent.length;
  await settle(clock, UNREAD_POLL_MS + 10);
  assert.ok(sent(s, n).includes('WHO *'));
});

test('mobile action sheet: offers the right actions and runs them through the sidecar', async () => {
  const t = await boot({
    setup(sc) {
      sc.on('PUT', '/v1/pins/([^/]+)', () => ({ status: 204 }));
      sc.on('DELETE', '/v1/pins/([^/]+)', () => ({ status: 204 }));
      sc.on('PUT', '/v1/saves/([^/]+)', (req) => ({ id: 1, conv: '#general', done: false, message: apiMsg(req.params[0], 'bob', 'saved') }));
      sc.on('POST', '/v1/unread', (req) => ({ conv: req.body.conv, unread: 2, mentions: 0, last_read: 'dsc1' }));
    },
  });
  const { features, sc, s } = t;
  await t.recv('@msgid=dsc9;account=alice :alice!alice@dsc.local PRIVMSG #general :mine');
  const g = t.conv('#general');
  const theirs = g.log.byMsgid.get('dsc2');
  const mine = g.log.byMsgid.get('dsc9');
  // The same inputs app.js passes for a tap on a message.
  const sheetFor = (msg, where) => messageActions({ own: features.isOwn(msg), where, pinned: msg.pinned, threads: features.threadsOn(), sheet: true });
  const ids = (list) => list.map((a) => a.id);

  assert.deepEqual(ids(sheetFor(theirs, 'main')), ['react', 'reply', 'pin', 'save', 'unread']);
  assert.deepEqual(ids(sheetFor(mine, 'main')), ['react', 'reply', 'edit', 'pin', 'save', 'unread', 'delete']);
  assert.deepEqual(ids(sheetFor(mine, 'thread')), ['react', 'edit', 'pin', 'save', 'delete']);
  for (const a of [...sheetFor(mine, 'main'), ...sheetFor(theirs, 'thread')]) assert.doesNotMatch(a.id, /copy|forward/);

  // React from the sheet's emoji row.
  let n = s.sent.length;
  assert.equal(features.toggleReaction('#general', theirs, '🎉'), true);
  assert.deepEqual(sent(s, n), ['@+draft/react=🎉;+draft/reply=dsc2 TAGMSG #general']);

  // Pin toggles by the message's current state; save and mark unread hit the sidecar.
  const run = (id, msg, ui) => runMessageAction(id, { features, conv: '#general', msg, ui });
  assert.equal(await run('pin', theirs), true);
  assert.equal(theirs.pinned, true);
  assert.equal(sheetFor(theirs, 'main').find((a) => a.id === 'pin').label, 'Unpin from conversation');
  assert.equal(await run('pin', theirs), true);
  assert.equal(theirs.pinned, false);
  assert.equal(sc.callsTo('PUT', '/v1/pins/dsc2').length, 1);
  assert.equal(sc.callsTo('DELETE', '/v1/pins/dsc2').length, 1);
  assert.equal(await run('save', theirs), true);
  assert.equal(sc.callsTo('PUT', '/v1/saves/dsc2').length, 1);
  assert.equal(await run('unread', theirs), true);
  assert.deepEqual(sc.callsTo('POST', '/v1/unread').at(-1).body, { conv: '#general', msgid: 'dsc2' });

  // Reply, edit, and delete open screens; the ui hooks then use features.
  let opened = null;
  assert.equal(run('reply', theirs, { reply: () => (opened = theirs.msgid) }), 'dsc2');
  assert.equal(opened, 'dsc2');
  n = s.sent.length;
  run('edit', mine, { edit: () => features.editMessage('#general', mine, 'mine, fixed') });
  run('delete', mine, { remove: () => features.deleteMessage('#general', mine) });
  assert.deepEqual(sent(s, n), ['@+dsc/edit=dsc9 PRIVMSG #general :mine, fixed', '@+dsc/delete=dsc9 TAGMSG #general']);
});

test('mobile action sheet: with the sidecar down there is no Reply in thread', async () => {
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/people', () => ({ status: 503, body: { error: 'unavailable' } }));
    },
  });
  const { features } = t;
  assert.equal(features.threadsOn(), false);
  const msg = t.conv('#general').log.byMsgid.get('dsc2');
  const list = messageActions({ own: features.isOwn(msg), where: 'main', pinned: msg.pinned, threads: features.threadsOn(), sheet: true });
  assert.deepEqual(list.map((a) => a.id), ['react', 'pin', 'save', 'unread']);
});

// ---------------------------------------------------------------- Web Push

function pushFor(env) {
  return (api, clock) =>
    createPush({
      api,
      serviceWorker: env.serviceWorker,
      Notification: env.Notification,
      hasPushManager: true,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
}

test('Web Push: subscribes after sign-in when already allowed; sign-out drops it with the old token', async () => {
  const env = fakePushBrowser({ permission: 'granted' });
  const t = await boot({ setup: (sc) => (sc.pushKey = VAPID_KEY), push: pushFor(env) });
  const { sc, state, features, api } = t;
  assert.equal(state.side.push, 'on');
  assert.equal(features.pushStatus(), 'on');
  assert.equal(env.calls.requestPermission, 0, 'never a prompt on sign-in');
  assert.equal(sc.pushSubs.length, 1);
  assert.equal(sc.pushSubs[0].account, 'alice');

  // The browser replaced its subscription (service worker message).
  assert.equal(await features.resyncPush(), 'on');
  assert.equal(sc.pushSubs.length, 1, 'same browser, same subscription');

  const id = sc.pushSubs[0].id;
  const token = [...sc.tokens.keys()][0];
  features.signOut();
  assert.equal(api.hasToken(), false, 'the token is forgotten at once');
  await flush();
  assert.equal(sc.pushSubs.length, 0);
  const del = sc.callsTo('DELETE', `/v1/push/subscribe/${id}`);
  assert.equal(del.length, 1);
  assert.equal(del[0].headers.authorization, `Bearer ${token}`);
  assert.equal(sc.callsTo('DELETE', '/v1/session').length, 1);
  assert.ok(sc.calls.indexOf(del[0]) < sc.calls.indexOf(sc.callsTo('DELETE', '/v1/session')[0]), 'unsubscribe, then revoke');
  assert.equal(sc.callsTo('POST', '/v1/session').length, 1, 'no re-login for the cleanup');
  assert.deepEqual(env.calls.unsubscribed, ['https://push.example.com/sub/1']);
  assert.equal(features.pushStatus(), null);
});

test('Web Push: no prompt until Enable; a sidecar without push reports off', async () => {
  const env = fakePushBrowser({ permission: 'default', answer: 'granted' });
  const t = await boot({ setup: (sc) => (sc.pushKey = VAPID_KEY), push: pushFor(env) });
  assert.equal(t.state.side.push, 'prompt');
  assert.equal(env.calls.requestPermission, 0);
  assert.equal(t.sc.callsTo('GET', '/v1/push/vapid-public-key').length, 0);
  assert.equal(await t.features.enablePush(), 'on');
  assert.equal(env.calls.requestPermission, 1);
  assert.equal(t.state.side.push, 'on');

  const off = fakePushBrowser({ permission: 'granted' });
  const u = await boot({ push: pushFor(off) });
  assert.equal(u.state.side.push, 'off');
  // Sign-out with push not on goes straight to the revoke.
  u.features.signOut();
  await flush();
  assert.equal(u.sc.callsTo('GET', '/v1/push/subscriptions').length, 0);
  assert.equal(u.sc.callsTo('DELETE', '/v1/session').length, 1);
});

test('Web Push: without push, and a push helper that throws', async () => {
  const t = await boot();
  assert.equal(t.features.pushStatus(), null);
  assert.equal(await t.features.enablePush(), null);
  assert.equal(await t.features.resyncPush(), null);

  const u = await boot({
    push: () => ({
      sync: async () => {
        throw new Error('broken');
      },
      disable: async () => {},
    }),
  });
  assert.equal(u.state.side.push, 'error');
  assert.ok(u.logs.some((l) => l[0] === 'push sync failed'));

  // Before the sidecar session is up, Enable does nothing yet.
  const v = await boot({ setup: (sc) => (sc.down = true), push: pushFor(fakePushBrowser({ permission: 'default' })) });
  assert.equal(v.state.side.status, 'down');
  assert.equal(await v.features.enablePush(), null);
});

test('a notification click opens its conversation by label', async () => {
  const t = await boot();
  const { features, state } = t;
  assert.equal(features.openConversation('@bob'), true);
  assert.equal(state.activeKey, 'bob');
  assert.equal(features.openConversation('#general'), true);
  assert.equal(state.activeKey, '#general');
  assert.equal(features.openConversation('#elsewhere'), false, 'not joined (yet)');
  assert.equal(features.openConversation('general'), false);
  assert.equal(features.openConversation(''), false);
  assert.equal(features.openConversation('@bad nick!'), false);
});

// ---------------------------------------------------------------- group DMs

const GDM = '#gdm-0000000000aa';
const joinGdm = (t, conv = GDM, others = ['bob', 'carol']) =>
  t.recv(
    `@account=alice :alice!alice@dsc.local JOIN ${conv}`,
    `:srv 353 alice @ ${conv} :@alice ${others.join(' ')}`,
    `:srv 366 alice ${conv} :End of /NAMES list.`,
  );

test('group DMs: rejoined from /v1/group-dms on sign-in and labelled, never by #gdm-', async () => {
  const t = await boot({
    setup(sc) {
      sc.addGroupDm({ conv: GDM, members: ['alice', 'bob', 'carol'] });
      sc.on('GET', '/v1/unread', () => ({ conversations: [{ conv: GDM, unread: 4, mentions: 1, last_read: null }] }));
    },
  });
  const { s, state, features, sc } = t;
  assert.ok(s.sent.includes(`JOIN ${GDM}`), 'JOINs each listed group DM');
  assert.ok(state.side.groupDms.has(GDM));
  await joinGdm(t);
  const conv = t.conv(GDM);
  assert.deepEqual(features.groupDmList(), [conv]);
  const info = features.groupDmInfo(conv);
  assert.deepEqual(info, { label: 'bob, carol', people: ['bob', 'carol'], count: 3, named: false });
  assert.equal(features.title(conv), 'bob, carol');
  assert.doesNotMatch(features.title(GDM), /#gdm/);
  // A plain IRC +i channel underneath.
  await t.recv(`:srv 324 alice ${GDM} +int`);
  assert.ok(conv.modes.has('i'));

  // Unread counts land on the group DM (badges in the sidebar read from it).
  await features._debug.refreshUnread();
  assert.equal(conv.unread, 4);
  assert.equal(conv.mentions, 1);

  // Its membership comes from /v1/group-dms (GET /v1/channels hides it).
  assert.equal(await features._debug.waitMember(GDM), true);
  t.client.setActive(GDM);
  await settle(t.clock, READ_DELAY_MS + 100);
  assert.ok(sc.callsTo('POST', '/v1/read').some((c) => c.body.conv === GDM));
});

test('group DMs: one person opens a 1:1 DM; two or more create, JOIN +i, and INVITE at once', async () => {
  const t = await boot();
  const { s, sc, features, state } = t;

  assert.deepEqual(await features.startConversation([]), { ok: false, error: 'Pick someone to message.' });
  assert.deepEqual(await features.startConversation(['alice']), { ok: false, error: 'Pick someone to message.' }, 'yourself is ignored');
  const many = Array.from({ length: 9 }, (_, i) => `p${i}`);
  assert.match((await features.startConversation(many)).error, /up to 8/);

  // One person: the existing 1:1 DM, no sidecar call.
  assert.deepEqual(await features.startConversation(['@Bob', 'alice']), { ok: true, name: 'Bob', group: false });
  assert.equal(t.conv('bob').type, 'dm');
  assert.equal(state.activeKey, 'bob');
  assert.equal(sc.callsTo('POST', '/v1/group-dms').length, 0);

  // Two people: POST (without yourself), JOIN with +i, INVITE each.
  const from = s.sent.length;
  const res = await features.startConversation(['bob', 'carol', 'bob']);
  assert.equal(res.ok, true);
  assert.equal(res.group, true);
  assert.match(res.name, /^#gdm-[0-9a-f]{12}$/);
  assert.deepEqual(sc.callsTo('POST', '/v1/group-dms')[0].body, { members: ['bob', 'carol'] });
  assert.deepEqual(sent(s, from), [`JOIN ${res.name}`, `INVITE bob ${res.name}`, `INVITE carol ${res.name}`]);
  assert.equal(features.title(res.name), 'bob, carol', 'labelled from the metadata before the JOIN lands');

  const at = s.sent.length;
  await t.recv(`@account=alice :alice!alice@dsc.local JOIN ${res.name}`);
  assert.ok(sent(s, at).includes(`MODE ${res.name} +i`), 'made private once joined');
  assert.equal(state.activeKey, res.name);
  assert.equal(features.title(t.conv(res.name)), 'bob, carol');

  // Same people again: the same group DM, focused; only people not in it are invited.
  await t.recv(`@account=bob :bob!bob@dsc.local JOIN ${res.name}`);
  t.client.setActive('#general');
  const again = s.sent.length;
  const res2 = await features.startConversation(['carol', 'bob']);
  assert.equal(res2.name, res.name);
  assert.equal(state.activeKey, res.name);
  assert.deepEqual(sent(s, again), [`INVITE carol ${res.name}`]);

  // A sidecar refusal shows its reason.
  const bad = await features.startConversation(['bob', 'zed']);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /unknown account/);

  // A named group DM is always new.
  const named = await features.startConversation(['bob', 'carol'], { displayName: 'Launch crew' });
  assert.notEqual(named.name, res.name);
  assert.equal(features.title(named.name), 'Launch crew');
});

test('group DMs: need the sidecar to create, and say so when it is down', async () => {
  const t = await boot();
  t.sc.on('POST', '/v1/group-dms', () => ({ status: 503, body: { error: 'busy' } }));
  const r = await t.features.startConversation(['bob', 'carol']);
  assert.equal(r.ok, false);
  assert.match(r.error, /history service had a problem/);
  assert.equal(t.state.side.status, 'down');
  assert.deepEqual(await t.features.startConversation(['bob', 'carol']), { ok: false, error: NOTICES.needsApi });
  // One person still works without the sidecar.
  assert.equal((await t.features.startConversation(['carol'])).ok, true);
});

test('group DMs: rename, clear back to names, and pick up renames by others', async () => {
  const t = await boot({ setup: (sc) => sc.addGroupDm({ conv: GDM, members: ['alice', 'bob', 'carol'] }) });
  const { features, sc } = t;
  await joinGdm(t);
  assert.deepEqual(await features.renameGroupDm(GDM, '  Launch crew '), { ok: true });
  assert.deepEqual(sc.callsTo('PATCH', '/v1/group-dms/.+')[0].body, { display_name: 'Launch crew' });
  assert.equal(features.title(GDM), 'Launch crew');
  assert.equal(features.groupDmInfo(GDM).named, true);

  const long = await features.renameGroupDm(GDM, 'x'.repeat(81));
  assert.equal(long.ok, false);
  assert.equal(features.title(GDM), 'Launch crew');
  assert.equal(t.state.side.status, 'ok', 'a 400 does not mark the sidecar down');

  assert.deepEqual(await features.renameGroupDm(GDM, ''), { ok: true });
  assert.equal(features.title(GDM), 'bob, carol');
  assert.equal((await features.renameGroupDm('#general', 'x')).ok, false);

  // Someone else renames it: the next poll shows the new name.
  sc.groupDms[0].display_name = 'Ops';
  await settle(t.clock, UNREAD_POLL_MS + 100, 1000);
  assert.equal(features.title(GDM), 'Ops');
});

test('group DMs: add people invites them; members joined later count in the label', async () => {
  const t = await boot({ setup: (sc) => sc.addGroupDm({ conv: GDM, members: ['alice', 'bob', 'carol'] }) });
  const { features, s } = t;
  assert.equal(features.addToGroupDm(GDM, ['dave']), 0, 'not joined yet');
  await joinGdm(t, GDM, ['bob']);
  const from = s.sent.length;
  assert.equal(features.addToGroupDm(GDM, ['@dave', 'bob', 'alice', '']), 1, 'skips yourself and people already in');
  assert.deepEqual(sent(s, from), [`INVITE dave ${GDM}`]);
  assert.equal(features.addToGroupDm('#general', ['dave']), 0, 'only group DMs');
  await t.recv(`@account=dave :dave!dave@dsc.local JOIN ${GDM}`);
  assert.equal(features.title(GDM), 'bob, carol, dave');
  assert.equal(features.groupDmInfo(GDM).count, 4);

  // Not an op on the +i channel: the error never shows the raw channel name.
  await t.recv(`:srv 482 alice ${GDM} :You're not channel operator`);
  const toast = t.state.toasts.at(-1).text;
  assert.match(toast, /this group message/);
  assert.doesNotMatch(toast, /#gdm/);
});

test('group DMs: leaving PARTs and removes it from the sidebar', async () => {
  const t = await boot({ setup: (sc) => sc.addGroupDm({ conv: GDM, members: ['alice', 'bob', 'carol'] }) });
  const { features, s, state } = t;
  await joinGdm(t);
  t.client.setActive(GDM);
  t.client.leave(GDM);
  assert.equal(s.last(), `PART ${GDM}`);
  await t.recv(`:alice!alice@dsc.local PART ${GDM}`);
  assert.equal(t.conv(GDM), null);
  assert.deepEqual(features.groupDmList(), []);
  assert.equal(state.side.groupDms.has(GDM), false);
  assert.notEqual(state.activeKey, GDM);
  assert.equal(t.features.title(GDM), 'Group message');
});

test('group DMs: an INVITE joins without an accept step and loads the label', async () => {
  const t = await boot();
  const { sc, s, state, features } = t;
  sc.addGroupDm({ conv: GDM, members: ['alice', 'bob', 'carol'], display_name: 'Launch crew', joined: ['bob', 'carol'] });
  await t.recv(`:bob!bob@dsc.local INVITE alice :${GDM}`);
  assert.equal(s.last(), `JOIN ${GDM}`);
  assert.deepEqual(state.invites, []);
  assert.equal(features.title(GDM), 'Group message', 'no metadata yet: never the raw name');
  sc.groupDms[0].joined.add('alice'); // the sidecar ingests the JOIN
  await joinGdm(t);
  await settle(t.clock, 2000);
  assert.equal(features.title(GDM), 'Launch crew');
  assert.notEqual(state.activeKey, GDM, 'joining quietly does not steal focus');
  // Other invites still ask first.
  await t.recv(':bob!bob@dsc.local INVITE alice :#secret');
  assert.equal(state.invites.length, 1);
});

test('group DMs: Activity, Later, search, and jump name them by label', async () => {
  const t = await boot({
    setup(sc) {
      sc.addGroupDm({ conv: GDM, members: ['alice', 'bob', 'carol'], display_name: 'Launch crew' });
      sc.on('GET', '/v1/activity', () => ({
        items: [{ id: 1, kind: 'mention', conv: GDM, msgid: 'dsc9', actor: 'bob', read: false, ts: '2026-12-28T11:00:00.000Z' }],
        unread: 1,
        has_more: false,
      }));
      sc.on('GET', '/v1/search', () => ({ results: [{ conv: GDM, message: apiMsg('dsc9', 'bob', 'hi', { target: GDM }) }], has_more: false }));
      sc.on('GET', '/v1/saves', () => ({ saves: [{ id: 1, conv: GDM, done: false, message: apiMsg('dsc9', 'bob', 'hi', { target: GDM }) }], has_more: false }));
    },
  });
  const { features, state } = t;
  await features.loadActivity();
  await features.search('hi');
  await features.loadSaves();
  for (const label of [state.side.activity.items[0].conv, state.side.search.results[0].conv, state.side.saves.items[0].conv]) {
    assert.equal(features.title(label), 'Launch crew');
  }
  assert.equal(features.title('@bob'), 'bob');
  assert.equal(features.title('#general'), '#general');
  assert.equal(features.title('#gdm-00000000ffff'), 'Group message');
  assert.equal(features.title(''), '');
  assert.equal(features.title('x'), 'x');

  // Jumping to a group DM you are not in names it by label too.
  t.client.leave(GDM);
  assert.equal(await features.jumpTo(GDM, 'dsc9'), false);
  const toast = state.toasts.at(-1).text;
  assert.equal(toast, 'You are not in Launch crew.');
});

test('group DMs: a sidecar without group-DM routes still signs in; a failing metadata fetch is quiet', async () => {
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/group-dms', () => ({ status: 404, body: { error: 'not found' } }));
      sc.on('GET', '/v1/group-dms/([^/]+)', () => ({ status: 404, body: { error: 'not found' } }));
    },
  });
  assert.equal(t.state.side.status, 'ok');
  assert.equal(t.state.side.groupDms.size, 0);
  // Invited anyway: joined, labelled generically, and the 404 does not mark the sidecar down.
  await t.recv(`:bob!bob@dsc.local INVITE alice :${GDM}`);
  await joinGdm(t);
  await settle(t.clock, 6000, 100);
  assert.equal(t.features.title(GDM), 'bob, carol', 'falls back to who is joined');
  assert.equal(t.state.side.status, 'ok');
  // Membership is never confirmed (the retries run out on the fake clock).
  const member = t.features._debug.waitMember(GDM);
  await settle(t.clock, 6000, 100);
  assert.equal(await member, false);
});
