// Integration: features.js driving the real IRC controller (fake socket) and
// the real API client (fake sidecar), with a fake clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi, SESSION_KEY } from '../public/js/core/api.js';
import { createClient } from '../public/js/core/client.js';
import {
  API_RETRY_MS,
  createFeatures,
  NOTICES,
  READ_DELAY_MS,
  RECONCILE_MS,
  SEARCH_PAGE,
  THREAD_READ_DELAY_MS,
  UNREAD_POLL_MS,
} from '../public/js/core/features.js';
import { threadItems } from '../public/js/core/meta.js';
import { messageActions, runMessageAction } from '../public/js/core/mobile.js';
import { openPermalink, parsePermalink, permalinkDeps } from '../public/js/core/permalink.js';
import { createPush } from '../public/js/core/push.js';
import { getConversation } from '../public/js/core/state.js';
import { byteLength, createDraftStore, DRAFT_SYNC_MS, draftKey } from '../public/js/core/drafts.js';
import { draftPencil, DRAFTS_TABS, renderActivity, renderDraftsSent } from '../public/js/ui/panels.js';
import { createComposer } from '../public/js/ui/composer.js';
import { messageNode } from '../public/js/ui/messages-view.js';
import { groupIndex, mentionOptions } from '../public/js/core/text.js';
import { installMiniDom } from './helpers/mini-dom.mjs';
import { memoryStorage } from '../public/js/core/storage.js';
import { createFakeClock, socketFactory } from './helpers/fakes.mjs';
import { apiMsg, createFakeSidecar, flush, settle, threadItem } from './helpers/fake-sidecar.mjs';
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

async function boot({
  apiEnabled = true,
  history = [1, 2, 3],
  setup = null,
  visible = true,
  push = null,
  // Session tickets: a sidecar with session_secret_file, the page's Web
  // Storage, "Stay signed in", and a reload (resume instead of a password).
  tickets = false,
  stores = null,
  remember = false,
  resume = false,
  sidecar = null,
  // Web Storage for composer drafts (localStorage in the browser).
  storage = null,
  account = 'alice',
  password = 'pw',
  // Desktop notifications: a fake Notification constructor and tab state.
  Notification = null,
  hidden = false,
  // The Android app's delivery bridge (webpush-shim.js window.chatAppPush), or null.
  appPush = null,
} = {}) {
  const clock = createFakeClock();
  const sc = sidecar || createFakeSidecar();
  if (tickets) sc.tickets = true;
  if (setup) setup(sc);
  const api = createApi({
    baseUrl: '/api',
    fetch: sc.fetch,
    setTimeout: clock.setTimeout,
    sessionStorage: stores?.short || null,
    localStorage: stores?.long || null,
  });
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
  let isHidden = hidden;
  const focus = { count: 0, opened: [] };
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
    storage,
    Notification,
    isHidden: () => isHidden,
    focusWindow: () => {
      focus.count += 1;
    },
    onNotificationOpen: (target, opened) => focus.opened.push([target.conv, opened]),
    appPush,
  });
  if (resume) assert.equal(await features.resume(), true);
  else assert.equal(features.signIn(account, password, { remember }), true);
  const s = sf.sockets[0];
  s.open();
  s.recv(LS);
  const req = s.sent.find((l) => l.startsWith('CAP REQ'));
  s.recv(`:srv CAP * ACK :${req.slice('CAP REQ :'.length)}`);
  s.recv('AUTHENTICATE +');
  const me = account;
  s.recv(`:srv 900 * ${me}!${me}@dsc.local ${me} :You are now logged in as ${me}`);
  s.recv(':srv 903 * :SASL authentication successful');
  s.recv(`:srv 001 ${me} :Welcome`);
  s.recv(`:srv 005 ${me} CHATHISTORY=200 PREFIX=(o)@ :are supported`);
  s.recv(`@account=${me} :${me}!${me}@dsc.local JOIN #general`);
  s.recv(`:srv 353 ${me} = #general :@alice bob carol`);
  s.recv(`:srv 366 ${me} #general :End of /NAMES list.`);
  historyBatch(s, '#general', history);
  await settle(clock, 1000);
  const state = client.state;
  return {
    sf,
    clock,
    sc,
    api,
    client,
    features,
    s,
    state,
    blobs,
    logs,
    focus,
    setVisible(v) {
      isVisible = v;
      features.setVisible(v);
    },
    setHidden(v) {
      isHidden = v;
      if (!v) features.clearTabAlert();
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

  // has: filters go to the sidecar as typed; only has: is a valid query.
  const n = sc.callsTo('GET', '/v1/search').length;
  await features.search('has:link has:pin');
  assert.equal(sc.callsTo('GET', '/v1/search').at(-1).query.get('q'), 'has:link has:pin');
  assert.equal(state.side.search.error, null);
  assert.equal(state.side.search.results.length, SEARCH_PAGE);
  // An unknown has: value is named without a request (the sidecar would say 400).
  await features.search('deploy has:image');
  assert.equal(sc.callsTo('GET', '/v1/search').length, n + 1);
  assert.equal(state.side.search.error, 'has:image is not a search filter. Use has:file, has:link, has:pin, has:reaction.');
  assert.deepEqual(state.side.search.results, []);
  assert.equal(state.side.search.loading, false);
});

test('bookmarks: loaded when a conversation opens, refreshed by reconcile, reset on sign-out', async () => {
  const t = await boot({
    setup(sc) {
      sc.bookmarks.push({ id: 7, key: '#general', title: 'Runbook', url: 'https://wiki.example/run', added_by: 'bob', created_at: '2026-12-28T12:00:00.000Z' });
    },
  });
  const { features, state, sc, clock, client } = t;
  assert.equal(state.activeKey, '#general');
  const bm = features.bookmarks;
  let v = bm.view('#general');
  assert.deepEqual(v.items.map((b) => [b.title, b.href, b.canDelete]), [['Runbook', 'https://wiki.example/run', false]]);
  assert.ok(state.side.bookmarksRev > 0, 'changes re-render the app');

  // Another member adds one; the reconcile poll picks it up.
  sc.bookmarks.push({ id: 8, key: '#general', title: 'Board', url: 'javascript:alert(1)', added_by: 'carol', created_at: '2026-12-28T12:00:00.000Z' });
  await settle(clock, RECONCILE_MS + 100);
  v = bm.view('#general');
  assert.deepEqual(v.items.map((b) => [b.title, b.href]), [['Runbook', 'https://wiki.example/run'], ['Board', null]]);

  // Add and remove through the store.
  const res = await bm.add('Docs', 'docs.example');
  assert.equal(res.ok, true);
  assert.equal(sc.callsTo('POST', '/v1/bookmarks').at(-1).body.conv, '#general');
  assert.equal((await bm.remove(res.bookmark.id)).ok, true);
  assert.equal((await bm.remove(7)).ok, false, "bob's, and alice is no operator");

  // Opening a DM follows it; back again reloads the channel.
  client.openDm('bob');
  await flush();
  assert.equal(state.activeKey, 'bob');
  assert.equal(bm.key, 'bob');
  assert.equal(sc.callsTo('GET', '/v1/bookmarks').at(-1).query.get('conv'), '@bob');
  assert.deepEqual(bm.view('bob').items, []);
  assert.equal(bm.view('#general'), null);
  assert.equal(features.openConversation('#general'), true);
  await flush();
  assert.equal(bm.view('#general').items.length, 2);

  // Sidecar down: hidden; back up: shown again.
  sc.down = true;
  await settle(clock, RECONCILE_MS + 100);
  assert.equal(state.side.status, 'down');
  assert.equal(bm.view('#general'), null);

  features.signOut();
  assert.equal(bm.key, null);
});

test('bookmarks: an older sidecar without the route hides the bar', async () => {
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/bookmarks', () => ({ status: 404, body: { error: 'not found' } }));
    },
  });
  const { features, state } = t;
  assert.equal(features.bookmarks.status, 'hidden');
  assert.equal(features.bookmarks.view('#general'), null);
  assert.equal(state.side.status, 'ok', 'a 404 does not mark the sidecar down');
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

test('permalinks: real features resolve DM links for the other side, open threads, fail quietly', async () => {
  // bob opens links alice copied: her `@bob` is his `@alice`.
  const t = await boot({
    account: 'bob',
    password: 'pw2',
    setup(sc) {
      sc.on('GET', '/v1/messages/([^/]+)/context', (req) => {
        const id = req.params[0];
        if (id === 'dse-40') {
          return { conv: '@alice', msgid: id, messages: [apiMsg('dse-40', 'alice', 'dm text', { target: 'bob' })], has_older: false, has_newer: false };
        }
        if (id === 'dse-7') return { conv: '#general', msgid: id, messages: [apiMsg('dse-7', 'carol', 'in a thread', { reply_to: 'dsc1' })] };
        if (id === 'dsc1') return { conv: '#general', msgid: id, messages: [apiMsg('dsc1', 'bob', 'history 1')] };
        if (id === 'dsc-boom') return { status: 500, body: { error: 'x' } };
        return { status: 404, body: { error: 'not found' } };
      });
      sc.on('GET', '/v1/threads/([^/]+)', () => ({ parent: apiMsg('dsc1', 'bob', 'history 1'), replies: [], has_more: false }));
    },
  });
  const { features, state, client, sc } = t;
  const threads = [];
  const deps = permalinkDeps({
    features,
    client,
    openThread: (conv, root) => {
      threads.push(root);
      features.openThread(conv.name, root);
    },
  });
  const open = (hash) => openPermalink(parsePermalink(hash), deps);

  const toasts = state.toasts.length;
  assert.deepEqual(await open('#/c/%40bob/m/dse-40'), { ok: true, conv: '@alice', thread: false });
  assert.equal(state.activeKey, 'alice');
  assert.equal(state.side.highlight.msgid, 'dse-40');
  assert.equal(sc.callsTo('GET', '/v1/messages/dse-40/context').length, 1, 'the context fetched for the link is reused');

  assert.deepEqual(await open('#/c/%23general/t/dsc1/m/dse-7'), { ok: true, conv: '#general', thread: true });
  assert.equal(state.activeKey, '#general');
  assert.equal(state.side.thread.root, 'dsc1');
  assert.deepEqual({ msgid: state.side.highlight.msgid, where: state.side.highlight.where }, { msgid: 'dse-7', where: 'thread' });

  features.closeThread();
  assert.deepEqual(await open('#/c/%23general/t/dsc1'), { ok: true, conv: '#general', thread: true });
  assert.deepEqual(threads, ['dsc1']);
  assert.equal(state.side.thread.root, 'dsc1');
  assert.equal(state.side.highlight.where, 'main');

  // A missing message: one request (no ingest retries), no toast from features.
  const n = sc.callsTo('GET', '/v1/messages/dsc-gone/context').length;
  assert.deepEqual(await open('#/c/%23general/m/dsc-gone'), { ok: false, reason: 'error' });
  assert.equal(sc.callsTo('GET', '/v1/messages/dsc-gone/context').length, n + 1);
  assert.deepEqual(await open('#/c/%23secret'), { ok: false, reason: 'error' });
  assert.equal(state.toasts.length, toasts, 'features stayed quiet; the app shows one error');
  // A sidecar failure is still the same answer for the link.
  assert.deepEqual(await open('#/c/%23general/m/dsc-boom'), { ok: false, reason: 'error' });

  // jumpTo quiet: no "You are not in" toast either.
  assert.equal(await features.jumpTo('#elsewhere', 'dsc1', { quiet: true }), false);
  assert.equal(state.toasts.length, toasts);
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
  assert.equal(features.bookmarks.view('#general'), null);
  assert.equal(features.bookmarks.key, null);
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
  const sheetFor = (msg, where) =>
    messageActions({ own: features.isOwn(msg), where, pinned: msg.pinned, threads: features.threadsOn(), sheet: true, forward: features.canForward(msg) });
  const ids = (list) => list.map((a) => a.id);

  assert.deepEqual(ids(sheetFor(theirs, 'main')), ['react', 'reply', 'pin', 'save', 'unread', 'copy-link', 'forward']);
  assert.deepEqual(ids(sheetFor(mine, 'main')), ['react', 'reply', 'edit', 'pin', 'save', 'unread', 'copy-link', 'forward', 'delete']);
  assert.deepEqual(ids(sheetFor(mine, 'thread')), ['react', 'edit', 'pin', 'save', 'copy-link', 'forward', 'delete']);
  // Forward needs the sidecar and a sent message.
  assert.equal(features.canForward({ ...mine, pending: true }), false);
  assert.equal(features.canForward({ ...theirs, deleted: true }), false);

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
  assert.deepEqual(list.map((a) => a.id), ['react', 'pin', 'save', 'unread', 'copy-link']);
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

// ------------------------------------------------------------ session tickets

/** Decode the SASL PLAIN payload the client sent on socket `s`. */
function saslPlain(s) {
  const line = s.sent.find((l) => l.startsWith('AUTHENTICATE ') && l !== 'AUTHENTICATE PLAIN');
  const [, authzid, authcid, secret] = Buffer.from(line.slice('AUTHENTICATE '.length), 'base64').toString('utf8').match(/^([^\0]*)\0([^\0]*)\0(.*)$/s);
  return { authzid, authcid, secret };
}

function pageStores() {
  return { short: memoryStorage(), long: memoryStorage() };
}

function dumpStores({ short, long }) {
  return [short, long].map((st) => st.keys().map((k) => `${k}=${st.getItem(k)}`).join('\n')).join('\n');
}

/** Advance the clock until socket number `n` exists (or `ms` pass). */
async function untilSockets(t, n, ms = 120_000) {
  await flush();
  for (let i = 0; i < ms && t.sf.sockets.length < n; i += 50) {
    t.clock.advance(50);
    await flush();
  }
}

/** Drive a fresh socket through registration (after a reconnect). */
async function register(t, s) {
  s.open();
  s.recv(LS);
  const req = s.sent.find((l) => l.startsWith('CAP REQ'));
  s.recv(`:srv CAP * ACK :${req.slice('CAP REQ :'.length)}`);
  s.recv('AUTHENTICATE +');
  s.recv(':srv 903 * :SASL authentication successful');
  s.recv(':srv 001 alice :Welcome');
  await settle(t.clock, 1000);
}

test('tickets: after sign-in the password is gone and storage holds only the bearer token', async () => {
  const stores = pageStores();
  const t = await boot({ tickets: true, stores });
  assert.equal(t.state.side.status, 'ok');
  assert.equal(saslPlain(t.s).secret, 'pw', 'first IRC sign-in used the password');
  assert.equal(t.api.ticketMode, true);
  assert.equal(t.api.hasPassword(), false, 'API client dropped the password');
  assert.equal(t.client.hasPassword(), false, 'IRC client dropped the password');
  assert.equal(t.client.usesTickets(), true);
  const all = dumpStores(stores);
  assert.ok(!all.includes('pw"') && !all.includes('password'), `no password in storage: ${all}`);
  assert.equal(stores.long.size, 0, 'sessionStorage unless Stay signed in');
  const saved = JSON.parse(stores.short.getItem(SESSION_KEY));
  assert.deepEqual(Object.keys(saved).sort(), ['account', 'token', 'v']);
  assert.ok(t.sc.tokens.has(saved.token));

  // A reconnect asks the sidecar for a fresh ticket; no password is sent.
  t.s.serverClose();
  await untilSockets(t, 2);
  const s2 = t.sf.sockets[1];
  assert.ok(s2, 'reconnected');
  await register(t, s2);
  assert.equal(t.sc.callsTo('POST', '/v1/session/irc-ticket').length, 1);
  assert.equal(saslPlain(s2).secret, t.sc.minted.at(-1));
  assert.match(saslPlain(s2).secret, /^dsc-t1\.alice\./);
  assert.equal(t.client.hasPassword(), false);
  assert.equal(t.sc.callsTo('POST', '/v1/session').length, 1, 'no password re-login');
});

test('tickets: Stay signed in uses localStorage; pageHide keeps the stored session', async () => {
  const stores = pageStores();
  const t = await boot({ tickets: true, stores, remember: true });
  assert.deepEqual(t.sc.callsTo('POST', '/v1/session')[0].body, { account: 'alice', password: 'pw', remember: true });
  assert.equal(stores.short.size, 0);
  assert.equal(stores.long.size, 1);
  assert.ok(!dumpStores(stores).includes('pw"'));
  t.features.pageHide();
  await flush();
  assert.equal(t.sc.callsTo('DELETE', '/v1/session').length, 0, 'a reload must be able to resume');
  assert.equal(t.api.hasToken(), true);
});

test('tickets: reload resumes with /v1/session/irc-ticket and no password', async () => {
  const stores = pageStores();
  const first = await boot({ tickets: true, stores });
  first.features.pageHide();
  const sidecar = first.sc;
  const before = sidecar.callsTo('POST', '/v1/session').length;

  // The reloaded page: new client, new API, same storage and sidecar.
  const t = await boot({ tickets: true, stores, sidecar, resume: true });
  assert.equal(sidecar.callsTo('POST', '/v1/session').length, before, 'no password login on reload');
  const ticketCalls = sidecar.callsTo('POST', '/v1/session/irc-ticket');
  assert.equal(ticketCalls.length, 1);
  const stored = JSON.parse(stores.short.getItem(SESSION_KEY));
  assert.equal(ticketCalls[0].headers.authorization, `Bearer ${stored.token}`);
  const sasl = saslPlain(t.s);
  assert.equal(sasl.authcid, 'alice');
  assert.equal(sasl.secret, sidecar.minted.at(-1), 'SASL used the fresh ticket');
  assert.equal(t.state.registeredOnce, true);
  assert.equal(t.state.side.status, 'ok', 'the stored token serves the sidecar too');
  assert.equal(t.client.hasPassword(), false);
  assert.equal(t.api.hasPassword(), false);
  assert.ok(!dumpStores(stores).includes('pw"'));
});

test('tickets: sign-out clears storage and revokes; the next reload shows the login form', async () => {
  const stores = pageStores();
  const t = await boot({ tickets: true, stores, remember: true });
  const token = JSON.parse(stores.long.getItem(SESSION_KEY)).token;
  t.features.signOut();
  await flush();
  assert.equal(stores.short.size + stores.long.size, 0, 'storage cleared');
  const del = t.sc.callsTo('DELETE', '/v1/session');
  assert.equal(del.length, 1);
  assert.equal(del[0].headers.authorization, `Bearer ${token}`);
  assert.equal(t.sc.tokens.has(token), false, 'revoked');
  assert.equal(t.state.connection.status, 'idle');

  // Reload: nothing to resume.
  const sf = socketFactory();
  const clock = createFakeClock();
  const api = createApi({ baseUrl: '/api', fetch: t.sc.fetch, setTimeout: clock.setTimeout, sessionStorage: stores.short, localStorage: stores.long });
  const client = createClient({
    config: { workspace: 'Org chat', ircUrl: '/irc', apiUrl: '/api', defaultChannels: [], allowInsecure: false, apiEnabled: true },
    location: HTTPS,
    createSocket: sf.create,
    storage: memoryStorage(),
    timers: clock,
    now: clock.now,
  });
  const features = createFeatures({ client, api, timers: clock, now: clock.now, location: HTTPS });
  assert.equal(await features.resume(), false);
  assert.equal(sf.sockets.length, 0, 'no IRC connection without a stored session');
});

test('tickets: a revoked session on reconnect ends the sign-in and forgets storage', async () => {
  const stores = pageStores();
  const t = await boot({ tickets: true, stores });
  t.sc.expireTokens(); // revoked elsewhere, or expired
  t.s.serverClose();
  await settle(t.clock, 60_000);
  assert.equal(t.sf.sockets.length, 1, 'no reconnect without a ticket');
  assert.equal(t.state.connection.status, 'failed');
  assert.match(t.state.connection.error, /saved sign-in has ended/);
  assert.equal(stores.short.size, 0);
  assert.equal(t.client.hasCredentials(), false);
});

test('tickets: an IRC 904 for a ticket forgets and revokes the stored session', async () => {
  const stores = pageStores();
  const first = await boot({ tickets: true, stores });
  const sidecar = first.sc;
  const clock = createFakeClock();
  const sf = socketFactory();
  const api = createApi({ baseUrl: '/api', fetch: sidecar.fetch, setTimeout: clock.setTimeout, sessionStorage: stores.short, localStorage: stores.long });
  const client = createClient({
    config: { workspace: 'Org chat', ircUrl: '/irc', apiUrl: '/api', defaultChannels: [], allowInsecure: false, apiEnabled: true },
    location: HTTPS,
    createSocket: sf.create,
    storage: memoryStorage(),
    timers: clock,
    now: clock.now,
    random: () => 1,
  });
  const features = createFeatures({ client, api, timers: clock, now: clock.now, location: HTTPS });
  assert.equal(await features.resume(), true);
  const s = sf.sockets[0];
  s.open();
  s.recv(LS);
  const req = s.sent.find((l) => l.startsWith('CAP REQ'));
  s.recv(`:srv CAP * ACK :${req.slice('CAP REQ :'.length)}`);
  s.recv('AUTHENTICATE +');
  s.recv(':srv 904 * :SASL authentication failed');
  await settle(clock, 1000);
  assert.equal(client.state.connection.status, 'failed');
  assert.match(client.state.connection.error, /saved sign-in has ended/);
  assert.equal(stores.short.size + stores.long.size, 0);
  assert.ok(sidecar.callsTo('DELETE', '/v1/session').length >= 1, 'revoked');
});

test('without a secret on the sidecar, sign-in is password-only and nothing is stored', async () => {
  const stores = pageStores();
  const t = await boot({ stores, remember: true });
  assert.equal(t.state.side.status, 'ok');
  assert.equal(t.api.ticketMode, false);
  assert.equal(t.client.usesTickets(), false);
  assert.equal(t.client.hasPassword(), true, 'v1: IRC reconnects still use the in-memory password');
  assert.equal(stores.short.size + stores.long.size, 0);
  assert.equal(t.sc.callsTo('POST', '/v1/session/irc-ticket').length, 0);
  // v1 pageHide still revokes at once.
  t.features.pageHide();
  await flush();
  assert.equal(t.sc.callsTo('DELETE', '/v1/session').length, 1);
});

// ---------------------------------------------------------------- drafts and Drafts & sent

const DRAFTS_KEY = 'ircd-chat.drafts.alice';
const storedDrafts = (st, key = DRAFTS_KEY) => JSON.parse(st.getItem(key) || '[]');

test('drafts: Web Storage at once, one debounced PUT, restored after a reload', async () => {
  const storage = memoryStorage();
  const t = await boot({ storage });
  const { features, sc, clock } = t;
  assert.equal(features.draft('#general'), '');

  assert.equal(features.setDraft('#general', 'hel'), true);
  // Saved locally before any request.
  assert.deepEqual(storedDrafts(storage).map((d) => [d.conv, d.text, d.dirty]), [['#general', 'hel', true]]);
  assert.equal(sc.callsTo('PUT', '/v1/drafts').length, 0);
  await settle(clock, DRAFT_SYNC_MS - 200);
  features.setDraft('#general', 'hello');
  await settle(clock, DRAFT_SYNC_MS - 200);
  assert.equal(sc.callsTo('PUT', '/v1/drafts').length, 0, 'still typing: no request yet');
  await settle(clock, 400);
  const puts = sc.callsTo('PUT', '/v1/drafts');
  assert.equal(puts.length, 1, 'one PUT after ~800ms of quiet');
  assert.deepEqual(puts[0].body, { conv: '#general', text: 'hello' });
  assert.deepEqual(sc.drafts.map((d) => [d.account, d.conv, d.text]), [['alice', '#general', 'hello']]);
  assert.equal(storedDrafts(storage)[0].dirty, false, 'synced');
  assert.equal(features.hasDraft('#general'), true);
  assert.equal(features.hasDraft(t.conv('#general')), true);

  // Thread reply boxes are their own drafts (reply_to).
  features.setDraft('#general', 'in the thread', 'dsc1');
  await settle(clock, DRAFT_SYNC_MS + 100);
  assert.deepEqual(sc.callsTo('PUT', '/v1/drafts').at(-1).body, { conv: '#general', reply_to: 'dsc1', text: 'in the thread' });
  assert.equal(features.draft('#general'), 'hello');
  assert.equal(features.draft('#general', 'dsc1'), 'in the thread');

  // Reload in this browser: restored from Web Storage as soon as sign-in starts.
  const again = await boot({ storage, sidecar: sc });
  assert.equal(again.features.draft('#general'), 'hello');
  assert.equal(again.features.draft('#general', 'dsc1'), 'in the thread');

  // Another browser (empty storage): restored from GET /v1/drafts.
  const elsewhere = await boot({ storage: memoryStorage(), sidecar: sc });
  assert.equal(elsewhere.features.draft('#general'), 'hello');
  assert.equal(elsewhere.features.draft(elsewhere.conv('#general'), 'dsc1'), 'in the thread');
  assert.equal(elsewhere.state.side.drafts.length, 2);
});

test('drafts: erasing or sending deletes; a draft cleared while the sidecar is down stays cleared', async () => {
  const storage = memoryStorage();
  const t = await boot({ storage });
  const { features, sc, clock } = t;
  features.setDraft('#general', 'temporary');
  await settle(clock, DRAFT_SYNC_MS + 100);
  assert.equal(sc.drafts.length, 1);

  // The composer reports '' after a send (or the text was erased).
  features.setDraft('#general', '');
  assert.equal(features.draft('#general'), '');
  assert.equal(features.hasDraft('#general'), false);
  await settle(clock, DRAFT_SYNC_MS + 100);
  const dels = sc.callsTo('DELETE', '/v1/drafts');
  assert.equal(dels.length, 1);
  assert.equal(dels[0].query.get('conv'), '#general');
  assert.equal(sc.drafts.length, 0);
  assert.equal(storage.getItem(DRAFTS_KEY), null, 'nothing left in storage');

  // Whitespace only counts as empty.
  features.setDraft('#general', 'x');
  features.setDraft('#general', '   ');
  assert.equal(features.hasDraft('#general'), false);
  await settle(clock, DRAFT_SYNC_MS + 100);

  // Sidecar copy exists, then the text is cleared while the sidecar is down:
  // the next session start must not bring it back.
  features.setDraft('@bob', 'keep me?');
  await settle(clock, DRAFT_SYNC_MS + 100);
  assert.equal(sc.drafts.filter((d) => d.conv === '@bob').length, 1);
  sc.down = true;
  features.setDraft('@bob', '');
  await settle(clock, DRAFT_SYNC_MS + 100);
  assert.equal(storedDrafts(storage).find((d) => d.conv === '@bob').dirty, true, 'pending delete kept');
  sc.down = false;
  const reload = await boot({ storage, sidecar: sc });
  assert.equal(reload.features.draft('@bob'), '', 'not restored from the stale sidecar copy');
  await settle(reload.clock, 100);
  assert.equal(sc.drafts.filter((d) => d.conv === '@bob').length, 0, 'the pending delete was sent');
});

test('drafts: private per account on a shared browser; sign-out keeps nothing already synced', async () => {
  const storage = memoryStorage();
  const t = await boot({ storage });
  t.features.setDraft('#general', 'alice private draft');
  await settle(t.clock, DRAFT_SYNC_MS + 100);
  t.features.signOut();
  await flush();
  assert.equal(storage.getItem(DRAFTS_KEY), null, 'synced drafts leave this browser on sign-out');
  assert.equal(t.features.draft('#general'), '');

  // Bob on the same browser and the same sidecar sees none of alice's drafts.
  const bob = await boot({ storage, sidecar: t.sc, account: 'bob', password: 'pw2' });
  assert.equal(bob.state.side.status, 'ok');
  assert.equal(bob.features.draft('#general'), '');
  assert.deepEqual(bob.features.draftList(), []);
  const gets = t.sc.callsTo('GET', '/v1/drafts');
  assert.equal(gets.at(-1).account, 'bob');
  bob.features.setDraft('#general', 'bob draft');
  await settle(bob.clock, DRAFT_SYNC_MS + 100);
  assert.deepEqual(
    t.sc.drafts.map((d) => [d.account, d.text]).sort(),
    [['alice', 'alice private draft'], ['bob', 'bob draft']],
  );
  assert.ok(!storage.keys().some((k) => k.endsWith('alice') && storage.getItem(k).includes('alice private')));
  assert.ok(!(storage.getItem('ircd-chat.drafts.bob') || '').includes('alice'));
  // Alice signs in again elsewhere: her draft is back, bob's is not.
  const alice = await boot({ storage: memoryStorage(), sidecar: t.sc });
  assert.equal(alice.features.draft('#general'), 'alice private draft');
  assert.ok(!alice.features.draftList().some((d) => d.text === 'bob draft'));
  // No credentials in draft storage.
  for (const k of storage.keys()) assert.doesNotMatch(storage.getItem(k), /pw2?"|password|token/);
});

test('drafts: an older sidecar without /v1/drafts keeps drafts local and still signs in', async () => {
  const storage = memoryStorage();
  const t = await boot({
    storage,
    setup(sc) {
      sc.on('GET', '/v1/drafts', () => ({ status: 404, body: { error: 'not found' } }));
      sc.on('PUT', '/v1/drafts', () => ({ status: 404, body: { error: 'not found' } }));
    },
  });
  assert.equal(t.state.side.status, 'ok');
  t.features.setDraft('#general', 'local only');
  await settle(t.clock, DRAFT_SYNC_MS + 100);
  assert.equal(t.state.side.status, 'ok', 'a 404 does not mark the sidecar down');
  assert.equal(t.features.draft('#general'), 'local only');
});

test('pencil: hasDraft drives the sidebar marker', async () => {
  const uninstall = installMiniDom();
  try {
    const t = await boot({ storage: memoryStorage() });
    const revBefore = t.state.side.draftsRev;
    assert.equal(draftPencil(t.features.hasDraft('#general')), null);
    t.features.setDraft('#general', 'a');
    assert.equal(t.state.side.draftsRev, revBefore + 1, 'the sidebar re-renders when a draft appears');
    t.features.setDraft('#general', 'ab');
    assert.equal(t.state.side.draftsRev, revBefore + 1, 'not on every keystroke');
    const pencil = draftPencil(t.features.hasDraft('#general'));
    assert.equal(pencil.dataset.testid, 'draft-pencil');
    assert.equal(pencil.getAttribute('aria-label'), 'Draft');
    assert.equal(draftPencil(t.features.hasDraft('@bob')), null);
    t.features.setDraft('#general', '');
    assert.equal(t.state.side.draftsRev, revBefore + 2);
    assert.equal(draftPencil(t.features.hasDraft('#general')), null);
  } finally {
    uninstall();
  }
});

test('Drafts & sent: open a draft focused, delete it, jump to a sent message', async () => {
  const t = await boot({
    storage: memoryStorage(),
    setup(sc) {
      sc.sent.push(
        { id: 7, account: 'alice', conv: '#general', message: apiMsg('dsc2', 'alice', 'history 2') },
        { id: 9, account: 'bob', conv: '#general', message: apiMsg('dsc3', 'bob', 'not mine') },
      );
      sc.on('GET', '/v1/threads/([^/]+)', (req) => ({ parent: apiMsg(req.params[0], 'bob', 'root'), replies: [], has_more: false }));
    },
  });
  const { features, sc, state, clock } = t;
  await t.recv("@account=bob :bob!bob@dsc.local PRIVMSG alice :hi");
  features.setDraft('@bob', 'to bob');
  features.setDraft('#general', 'reply draft', 'dsc1');
  await settle(clock, DRAFT_SYNC_MS + 100);
  const list = features.draftList();
  assert.deepEqual(list.map((d) => [d.conv, d.replyTo, d.text]).sort(), [['#general', 'dsc1', 'reply draft'], ['@bob', null, 'to bob']]);

  // Open: the DM becomes active; a thread draft opens its thread.
  assert.equal(features.openDraft(list.find((d) => d.conv === '@bob')), true);
  assert.equal(state.activeKey, 'bob');
  assert.equal(features.openDraft(list.find((d) => d.replyTo === 'dsc1')), true);
  await flush();
  assert.equal(state.activeKey, '#general');
  assert.deepEqual([state.side.thread.key, state.side.thread.root], ['#general', 'dsc1']);
  assert.equal(features.openDraft({ conv: '#nowhere', replyTo: null, text: 'x' }), false);

  // Delete: DELETE /v1/drafts at once, gone from the list and the pencil.
  assert.equal(await features.deleteDraft(list.find((d) => d.conv === '@bob')), true);
  const del = sc.callsTo('DELETE', '/v1/drafts').at(-1);
  assert.equal(del.query.get('conv'), '@bob');
  assert.equal(del.query.get('reply_to'), null);
  assert.equal(features.hasDraft('@bob'), false);
  assert.deepEqual(features.draftList().map((d) => d.conv), ['#general']);
  assert.deepEqual(sc.drafts.map((d) => d.conv), ['#general']);
  await features.deleteDraft(features.draftList()[0]);
  assert.equal(sc.callsTo('DELETE', '/v1/drafts').at(-1).query.get('reply_to'), 'dsc1');
  assert.equal(sc.drafts.length, 0);

  // Sent: only the caller's own rows; jumping opens the conversation at the message.
  await features.loadSent();
  assert.equal(state.side.sent.loaded, true);
  assert.deepEqual(state.side.sent.items.map((i) => i.message.msgid), ['dsc2']);
  const item = state.side.sent.items[0];
  assert.equal(await features.jumpTo(item.conv, item.message.msgid), true);
  assert.equal(state.side.highlight.msgid, 'dsc2');
});

test('Drafts & sent view: tabs, open/delete/jump handlers, Scheduled empty state', () => {
  const uninstall = installMiniDom();
  try {
    const calls = [];
    const drafts = [
      { key: '#general\u001f', conv: '#general', replyTo: null, text: 'line one\nline two', ts: '2026-12-28T12:00:00.000Z' },
      { key: '@bob\u001fm1', conv: '@bob', replyTo: 'm1', text: '<img src=x onerror=alert(1)>', ts: '2026-12-28T11:00:00.000Z' },
    ];
    const sent = { items: [{ id: 4, conv: '#general', message: apiMsg('s1', 'alice', 'shipped it') }], hasMore: true, loading: false, error: null, loaded: true };
    const handlers = {
      now: Date.parse('2026-12-28T13:00:00Z'),
      title: (l) => (l === '@bob' ? 'bob' : l),
      onTab: (tab) => calls.push(['tab', tab]),
      onOpen: (d) => calls.push(['open', d.conv, d.replyTo]),
      onDelete: (d) => calls.push(['delete', d.conv]),
      onJump: (it) => calls.push(['jump', it.conv, it.message.msgid]),
      onMore: () => calls.push(['more']),
    };
    const box = document.createElement('div');
    renderDraftsSent(box, { tab: 'drafts', drafts, sent }, handlers);
    const tabs = box.byTestid('drafts-tabs')[0];
    assert.deepEqual(tabs.children.map((b) => b.dataset.tab), DRAFTS_TABS.map((x) => x.id));
    assert.equal(box.byTestid('drafts-tab-drafts')[0].getAttribute('aria-pressed'), 'true');
    assert.equal(box.byTestid('drafts-tab-drafts')[0].textContent, 'Drafts (2)');
    const items = box.byTestid('draft-item');
    assert.equal(items.length, 2);
    assert.equal(box.byTestid('draft-text')[0].textContent, 'line one line two');
    // Markup in a draft stays text.
    assert.equal(box.byTestid('draft-text')[1].textContent, '<img src=x onerror=alert(1)>');
    assert.equal(box.findAll((e) => e.tagName === 'IMG').length, 0);
    assert.match(items[1].textContent, /To bob \(thread reply\)/);
    box.byTestid('draft-open')[1].click();
    box.byTestid('draft-delete')[0].click();
    box.byTestid('drafts-tab-sent')[0].click();
    assert.deepEqual(calls, [['open', '@bob', 'm1'], ['delete', '#general'], ['tab', 'sent']]);

    calls.length = 0;
    renderDraftsSent(box, { tab: 'scheduled', drafts, sent }, handlers);
    const empty = box.byTestid('scheduled-empty');
    assert.equal(empty.length, 1);
    assert.match(empty[0].textContent, /No scheduled messages/);
    assert.equal(box.byTestid('draft-item').length, 0);

    renderDraftsSent(box, { tab: 'sent', drafts, sent }, handlers);
    assert.equal(box.byTestid('sent-text')[0].textContent, 'shipped it');
    box.byTestid('sent-item')[0].click();
    box.byTestid('sent-more')[0].click();
    assert.deepEqual(calls, [['jump', '#general', 's1'], ['more']]);

    renderDraftsSent(box, { tab: 'drafts', drafts: [], sent: { ...sent, items: [], hasMore: false } }, handlers);
    assert.equal(box.byTestid('drafts-empty').length, 1);
    renderDraftsSent(box, { tab: 'sent', drafts: [], sent: { items: [], hasMore: false, loading: false, error: null, loaded: true } }, handlers);
    assert.equal(box.byTestid('sent-empty').length, 1);
  } finally {
    uninstall();
  }
});

test('draft store: tombstones, merge keeps unsynced edits, bad storage is ignored', () => {
  const st = memoryStorage();
  const store = createDraftStore({ storage: st, now: () => Date.parse('2026-12-28T12:00:00Z') });
  store.load('Alice');
  const a = store.set('#Lab', null, 'one');
  assert.deepEqual([a.changed, a.had, a.has], [true, false, true]);
  assert.equal(store.text('#lab'), 'one', 'labels are casefolded');
  store.synced(a.key, 'one');
  store.set('@bob', 'm1', 'reply');
  // Server says: #lab changed elsewhere, @bob unknown, #new appeared.
  const changed = store.merge([
    { conv: '#lab', reply_to: null, text: 'one (edited elsewhere)', updated_at: '2026-12-28T12:05:00Z' },
    { conv: '#new', reply_to: null, text: 'fresh', updated_at: '2026-12-28T12:06:00Z' },
    { conv: '#blank', reply_to: null, text: '   ' },
  ]);
  assert.equal(changed, true);
  assert.equal(store.text('#lab'), 'one (edited elsewhere)', 'synced entries follow the sidecar');
  assert.equal(store.text('@bob', 'm1'), 'reply', 'unsynced edits win');
  assert.equal(store.text('#new'), 'fresh');
  assert.equal(store.text('#blank'), '');
  assert.deepEqual(store.list().map((d) => d.conv), ['#new', '#lab', '@bob']);
  // Clear a synced one: tombstone until synced, survives a merge.
  store.set('#new', null, '');
  store.merge([{ conv: '#new', reply_to: null, text: 'fresh' }]);
  assert.equal(store.text('#new'), '');
  assert.ok(store.dirtyKeys().includes(draftKey('#new')));
  store.synced(draftKey('#new'), '');
  assert.ok(!store.dirtyKeys().includes(draftKey('#new')));
  // Per account keys; garbage in storage is ignored.
  assert.ok(st.getItem('ircd-chat.drafts.alice'));
  st.setItem('ircd-chat.drafts.bob', '{not json');
  store.load('bob');
  assert.deepEqual(store.list(), []);
  st.setItem('ircd-chat.drafts.bob', JSON.stringify([{ conv: 5 }, { conv: '#ok', text: 'ok', replyTo: null }]));
  store.load('bob');
  assert.deepEqual(store.list().map((d) => d.text), ['ok']);
  assert.equal(byteLength('é😀'), 6);
});

// ---------------------------------------------------------------- broadcasts and user groups

test('broadcasts: groups load on sign-in; @channel, @here, and my groups count as mentions', async () => {
  const t = await boot({
    setup(sc) {
      sc.groupAdmins = ['alice'];
      sc.broadcastConfirmThreshold = 3;
      sc.groups = [
        { handle: 'design', description: 'UI folks', members: ['alice', 'bob'], source: 'api' },
        { handle: 'ops', description: '', members: ['carol'], source: 'config' },
      ];
    },
  });
  const { state, features } = t;
  assert.equal(state.side.groups.loaded, true);
  assert.equal(state.side.groups.canManage, true);
  assert.deepEqual(features.groups().map((g) => g.handle), ['design', 'ops']);
  assert.ok(features.groupIndex().get('design').members.has('alice'));
  assert.equal(features.broadcastConfirmThreshold(), 3);

  const start = state.side.activityUnread;
  const mentions = [];
  t.client.subscribe((_s, ev) => {
    if (ev.type === 'mention') mentions.push(ev.message.text);
  });
  await t.recv('@msgid=dsc20;account=bob :bob!bob@dsc.local PRIVMSG #general :@channel deploy at 5');
  await t.recv('@msgid=dsc21;account=bob :bob!bob@dsc.local PRIVMSG #general :@here standup');
  await t.recv('@msgid=dsc22;account=bob :bob!bob@dsc.local PRIVMSG #general :@design review please');
  // Not for me: another group, a NOTICE, an email-like address, my own broadcast.
  await t.recv('@msgid=dsc23;account=bob :bob!bob@dsc.local PRIVMSG #general :@ops pager');
  await t.recv('@msgid=dsc24;account=bob :bob!bob@dsc.local NOTICE #general :@everyone notice');
  await t.recv('@msgid=dsc25;account=bob :bob!bob@dsc.local PRIVMSG #general :mail ops@channel.example');
  await t.recv('@msgid=dsc26;account=alice :alice!alice@dsc.local PRIVMSG #general :@channel from me');
  assert.deepEqual(mentions, ['@channel deploy at 5', '@here standup', '@design review please']);
  assert.equal(state.side.activityUnread, start + 3);
});

test('broadcasts: a sidecar without /v1/groups keeps the defaults and still signs in', async () => {
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/groups', () => ({ status: 404, body: { error: 'not found' } }));
    },
  });
  assert.equal(t.state.side.status, 'ok');
  assert.deepEqual(t.features.groups(), []);
  assert.equal(t.features.broadcastConfirmThreshold(), 20);
  assert.equal(t.state.side.groups.canManage, false);
  // A 500 is quiet too.
  t.sc.on('GET', '/v1/groups', () => ({ status: 500, body: { error: 'internal error' } }));
  await t.features.refreshGroups();
  assert.equal(t.state.side.status, 'ok');
});

test('broadcasts view: Activity lists broadcast and here items and jumps to the message', () => {
  const uninstall = installMiniDom();
  try {
    const calls = [];
    const item = (id, kind, msgid, text) => ({ id, kind, actor: 'bob', conv: '#lab', msgid, ts: '2026-12-28T12:00:00.000Z', text, reaction: null, read: false });
    const list = {
      items: [item(3, 'here', 'm3', '@here standup'), item(2, 'broadcast', 'm2', '@channel <b>deploy</b>'), item(1, 'mention', 'm1', '@design look')],
      hasMore: false,
      loading: false,
      error: null,
      loaded: true,
    };
    const box = document.createElement('div');
    renderActivity(box, list, { now: Date.parse('2026-12-28T13:00:00Z'), onJump: (it) => calls.push([it.conv, it.msgid]), onMore: () => {} });
    const items = box.byTestid('activity-item');
    assert.deepEqual(items.map((b) => b.dataset.kind), ['here', 'broadcast', 'mention']);
    assert.match(items[0].textContent, /bob notified everyone here in #lab/);
    assert.match(items[1].textContent, /bob notified everyone in #lab/);
    assert.deepEqual(box.byTestid('activity-tag').map((x) => x.textContent), ['@here', '@channel']);
    // Message text stays text.
    assert.equal(box.byTestid('activity-text')[1].textContent, '@channel <b>deploy</b>');
    assert.equal(box.findAll((e) => e.tagName === 'B').length, 0);
    items[1].click();
    assert.deepEqual(calls, [['#lab', 'm2']]);
  } finally {
    uninstall();
  }
});

test('broadcasts view: the timeline highlights @channel, @here, and my groups for recipients', () => {
  const uninstall = installMiniDom();
  try {
    const groups = groupIndex([{ handle: 'design', members: ['alice'] }, { handle: 'ops', members: ['carol'] }]);
    const msg = (text, author = 'bob', kind = 'privmsg') => ({ id: text, msgid: text, author, text, kind, reactions: [], time: Date.parse('2026-12-28T12:00:00Z') });
    const node = (m, opts = {}) => messageNode(m, true, { selfNick: 'alice', selfAccount: 'alice', isChannel: true, groups, ...opts });
    const spans = (el) => el.findAll((e) => (e.className || '').split(' ').includes('mention'));

    let el = node(msg('@channel deploy @here'));
    assert.ok(el.className.split(' ').includes('mentions-self'));
    assert.deepEqual(spans(el).map((x) => [x.textContent, x.dataset.broadcast, x.dataset.testid]), [
      ['@channel', 'broadcast', 'mention-self'],
      ['@here', 'here', 'mention-self'],
    ]);
    el = node(msg('@design and @ops'));
    assert.deepEqual(spans(el).map((x) => [x.dataset.group, x.dataset.testid]), [['design', 'mention-self'], ['ops', 'mention']]);
    // My own broadcast: marked, not highlighted for me.
    el = node(msg('@everyone ship it', 'alice'));
    assert.ok(!el.className.split(' ').includes('mentions-self'));
    assert.equal(spans(el)[0].dataset.broadcast, 'broadcast');
    assert.equal(spans(el)[0].dataset.testid, 'mention');
    // A DM or a NOTICE: no broadcast.
    el = node(msg('@channel hi'), { isChannel: false });
    assert.equal(spans(el)[0].dataset.broadcast, undefined);
    assert.ok(!el.className.split(' ').includes('mentions-self'));
    el = node(msg('@channel hi', 'bob', 'notice'));
    assert.equal(spans(el)[0].dataset.broadcast, undefined);
  } finally {
    uninstall();
  }
});

test('broadcasts view: @ autocomplete offers @channel, @here, @everyone, and groups', () => {
  const uninstall = installMiniDom();
  try {
    const form = document.createElement('form');
    const input = document.createElement('textarea');
    const list = document.createElement('ul');
    document.body.appendChild(form);
    form.appendChild(input);
    form.appendChild(list);
    input.value = '';
    input.scrollHeight = 20;
    input.setSelectionRange = (a, b) => {
      input.selectionStart = a;
      input.selectionEnd = b;
    };
    const sent = [];
    let channel = true;
    createComposer({
      form,
      input,
      list,
      getCandidates: () =>
        mentionOptions({ nicks: ['bob', 'carol'], groups: [{ handle: 'design', description: 'UI folks', members: ['bob'] }], channel }),
      onSend: (t) => sent.push(t),
    });
    const type = (text) => {
      input.value = text;
      input.selectionStart = input.selectionEnd = text.length;
      input.dispatch('input');
    };
    const options = () => list.byTestid('mention-option').map((o) => [o.dataset.nick, o.dataset.type]);
    type('@');
    assert.deepEqual(options(), [
      ['bob', 'nick'],
      ['carol', 'nick'],
      ['design', 'group'],
      ['channel', 'broadcast'],
      ['everyone', 'broadcast'],
      ['here', 'broadcast'],
    ]);
    assert.match(list.textContent, /UI folks/);
    type('hey @ch');
    assert.deepEqual(options(), [['channel', 'broadcast']]);
    input.dispatch('keydown', { key: 'Enter' });
    assert.equal(input.value, 'hey @channel ');
    assert.deepEqual(sent, [], 'picking does not send');
    type('@de');
    input.dispatch('keydown', { key: 'Tab' });
    assert.equal(input.value, '@design ');
    // In a DM there are no broadcasts.
    channel = false;
    type('@h');
    assert.deepEqual(options(), []);
  } finally {
    uninstall();
  }
});

test('mute and do-not-disturb: loaded on start, mute / unmute, presets, other accounts untouched', async () => {
  const start = Date.parse('2026-12-28T12:00:00.000Z');
  const t = await boot({
    setup(sc) {
      sc.now = () => start;
      sc.channels = ['#general', '#random'];
      sc.mutes.push({ account: 'alice', conv: '#general', mute_mentions: false, created: '2026-12-28T10:00:00.000Z' });
      sc.mutes.push({ account: 'bob', conv: '#random', mute_mentions: false, created: '2026-12-28T10:00:00.000Z' });
      sc.prefs.set('alice', { dnd_until: '2026-12-28T12:30:00.000Z' });
    },
  });
  const general = t.conv('#general');
  assert.deepEqual(t.features.muteOf(general), { muted: true, muteMentions: false });
  assert.deepEqual([...t.state.side.mutes.keys()], ['#general'], "bob's mute is not alice's");
  assert.equal(t.state.side.notify.dndActive, true);
  assert.equal(t.features.dndActive(), true);
  assert.equal(t.features.notificationPrefs().dnd_until, '2026-12-28T12:30:00.000Z');

  // Unmute, then mute keeping mentions: optimistic, then stored for alice only.
  const unmuting = t.features.unmute(general);
  assert.equal(t.features.muteOf(general).muted, false, 'at once');
  assert.equal(await unmuting, true);
  assert.equal(t.sc.callsTo('DELETE', '/v1/mutes/.*').at(-1).path, '/v1/mutes/%23general');
  assert.deepEqual(t.sc.mutes.map((m) => [m.account, m.conv]), [['bob', '#random']]);
  assert.equal(await t.features.mute(general, { muteMentions: true }), true);
  assert.deepEqual(t.features.muteOf(general), { muted: true, muteMentions: true });
  assert.deepEqual(
    t.sc.mutes.map((m) => [m.account, m.conv, m.mute_mentions]),
    [['bob', '#random', false], ['alice', '#general', true]],
  );

  // A refused mute is rolled back and explained.
  t.sc.on('PUT', '/v1/mutes/([^/]+)', () => ({ status: 409, body: { error: 'too many mutes' } }));
  t.client.apply({ type: 'openDm', nick: 'bob', focus: false });
  const bob = t.conv('bob');
  assert.equal(await t.features.mute(bob), false);
  assert.equal(t.features.muteOf(bob).muted, false);
  assert.ok(t.state.toasts.some((x) => /too many mutes/.test(x.text)), JSON.stringify(t.state.toasts));

  // DND ends on its own at dnd_until (the client compares with its clock).
  await settle(t.clock, 31 * 60_000, 60_000);
  assert.equal(t.features.dndActive(), false);
  assert.equal(await t.features.pauseNotifications('2h'), true);
  const until = new Date(t.clock.now() + 2 * 3_600_000).toISOString();
  assert.deepEqual(t.sc.callsTo('PUT', '/v1/preferences/notifications').at(-1).body, { dnd_until: until });
  assert.equal(t.features.notificationPrefs().dnd_until, until);
  assert.equal(t.features.dndActive(), true);
  assert.equal(await t.features.resumeNotifications(), true);
  assert.equal(t.features.dndActive(), false);
  assert.equal(t.sc.prefs.get('alice').dnd_until, null);
  assert.equal(await t.features.pauseNotifications('quiet'), true);
  assert.equal(t.features.notificationPrefs().quiet_start, '22:00');
  assert.equal(t.features.notificationPrefs().quiet_end, '08:00');
  assert.equal(await t.features.clearQuietHours(), true);
  assert.equal(t.features.notificationPrefs().quiet_start, null);
  assert.equal(await t.features.pauseNotifications('nope'), false);
  assert.equal(t.sc.prefs.get('bob'), undefined, "bob's preferences were never written");
});

test('mute and do-not-disturb: an older sidecar without the routes keeps working', async () => {
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/mutes', () => ({ status: 404, body: { error: 'not found' } }));
      sc.on('GET', '/v1/preferences/notifications', () => ({ status: 404, body: { error: 'not found' } }));
      sc.on('GET', '/v1/people', () => ({ people: ['alice', 'bob', 'carol'] }));
    },
  });
  assert.equal(t.state.side.status, 'ok');
  assert.deepEqual(t.features.muteOf(t.conv('#general')), { muted: false, muteMentions: false });
  assert.equal(t.features.dndActive(), false);
  assert.equal(t.features.notificationPrefs(), null);
});

// ---------------------------------------------------------------- desktop notifications

/** A browser Notification constructor in miniature, with a record of use. */
function fakeNotification({ permission = 'default', answer = 'granted' } = {}) {
  const shown = [];
  const calls = { requestPermission: 0 };
  class FakeNotification {
    constructor(title, options = {}) {
      this.title = title;
      this.options = options;
      this.closed = false;
      this.onclick = null;
      shown.push(this);
    }
    close() {
      this.closed = true;
    }
    static async requestPermission() {
      calls.requestPermission += 1;
      FakeNotification.permission = answer;
      return answer;
    }
  }
  FakeNotification.permission = permission;
  FakeNotification.shown = shown;
  FakeNotification.calls = calls;
  return FakeNotification;
}

const DM_FROM_BOB = (id, text = 'are you around?') => `@msgid=${id};account=bob :bob!bob@dsc.local PRIVMSG alice :${text}`;
const IN_GENERAL = (id, text) => `@msgid=${id};account=bob :bob!bob@dsc.local PRIVMSG #general :${text}`;

test('desktop notifications: no permission request on load or sign-in, even with Web Push', async () => {
  const N = fakeNotification({ permission: 'default' });
  const t = await boot({ Notification: N, hidden: true });
  assert.equal(N.calls.requestPermission, 0, 'never asked on load');
  assert.equal(t.features.notifyPermission(), 'prompt');
  // Not allowed yet: a DM while hidden shows nothing (and asks nothing).
  await t.recv(DM_FROM_BOB('dn1'));
  assert.equal(N.shown.length, 0);
  assert.equal(N.calls.requestPermission, 0);

  const env = fakePushBrowser({ permission: 'default' });
  const u = await boot({ Notification: env.Notification, setup: (sc) => (sc.pushKey = VAPID_KEY), push: pushFor(env) });
  assert.equal(u.state.side.push, 'prompt');
  assert.equal(env.calls.requestPermission, 0, 'never asked on sign-in');

  const none = await boot();
  assert.equal(none.features.notifyPermission(), 'unsupported', 'no Notification in this browser');
});

test('desktop notifications: permission is asked only by Enable notifications', async () => {
  const N = fakeNotification({ permission: 'default', answer: 'granted' });
  const t = await boot({ Notification: N });
  assert.equal(N.calls.requestPermission, 0);
  assert.equal(await t.features.enableNotifications(), 'granted');
  assert.equal(N.calls.requestPermission, 1);
  assert.equal(t.features.notifyPermission(), 'granted');
  assert.equal(t.state.side.notifyPerm, 'granted');
  // Already decided: no second prompt.
  assert.equal(await t.features.enableNotifications(), 'granted');
  assert.equal(N.calls.requestPermission, 1);

  const D = fakeNotification({ permission: 'default', answer: 'denied' });
  const u = await boot({ Notification: D });
  assert.equal(await u.features.enableNotifications(), 'denied');
  assert.equal(await u.features.enableNotifications(), 'denied');
  assert.equal(D.calls.requestPermission, 1, 'a denial is not asked again');

  // With Web Push available the same button subscribes, with one prompt.
  const env = fakePushBrowser({ permission: 'default', answer: 'granted' });
  const v = await boot({ Notification: env.Notification, setup: (sc) => (sc.pushKey = VAPID_KEY), push: pushFor(env) });
  assert.equal(await v.features.enableNotifications(), 'on');
  assert.equal(env.calls.requestPermission, 1);
  assert.equal(v.state.side.notifyPerm, 'granted');
});

test('desktop notifications: a DM and a mention notify when hidden, allowed, not muted, and not paused', async () => {
  const N = fakeNotification({ permission: 'granted' });
  const t = await boot({
    Notification: N,
    hidden: true,
    setup(sc) {
      sc.groups = [{ handle: 'design', description: '', members: ['alice', 'bob'], source: 'api' }];
    },
  });
  await t.recv(DM_FROM_BOB('dn1', 'are   you\taround?'));
  await t.recv(IN_GENERAL('dn2', 'alice: no, @alice can you look'));
  await t.recv(IN_GENERAL('dn3', '@here standup'));
  await t.recv(IN_GENERAL('dn4', '@design review please'));
  await t.recv(`@msgid=dn5;account=bob :bob!bob@dsc.local PRIVMSG alice :\u0001ACTION waves\u0001`);
  // Not for me: a plain channel message, a NOTICE, my own line.
  await t.recv(IN_GENERAL('dn6', 'lunch?'));
  await t.recv('@msgid=dn7;account=bob :bob!bob@dsc.local NOTICE alice :@alice notice');
  await t.recv('@msgid=dn8;account=alice :alice!alice@dsc.local PRIVMSG #general :@alice note to self');
  assert.deepEqual(
    N.shown.map((n) => [n.title, n.options.body, n.options.tag]),
    [
      ['bob', 'are you around?', 'conv:@bob'],
      ['bob in #general', 'alice: no, @alice can you look', 'conv:#general'],
      ['bob in #general', '@here standup', 'conv:#general'],
      ['bob in #general', '@design review please', 'conv:#general'],
      ['bob', '* bob waves', 'conv:@bob'],
    ],
  );
  assert.deepEqual(N.shown[0].options.data, { conv: '@bob', msgid: 'dn1', root: null });
});

test('desktop notifications: none when muted (unless mute_mentions and a mention), paused, visible, or pushed', async () => {
  const N = fakeNotification({ permission: 'granted' });
  const t = await boot({
    Notification: N,
    hidden: true,
    setup(sc) {
      sc.mutes.push({ account: 'alice', conv: '#general', mute_mentions: false, created: '2026-12-28T10:00:00.000Z' });
      sc.mutes.push({ account: 'alice', conv: '@bob', mute_mentions: false, created: '2026-12-28T10:00:00.000Z' });
    },
  });
  assert.equal(t.features.muteOf(t.conv('#general')).muted, true);
  await t.recv(IN_GENERAL('dm1', '@alice ping'));
  await t.recv(IN_GENERAL('dm2', '@channel deploy'));
  await t.recv(DM_FROM_BOB('dm3'));
  assert.equal(N.shown.length, 0, 'muted conversations stay quiet');

  // Muted, but notify me on mentions: mentions (and broadcasts) get through.
  assert.equal(await t.features.mute(t.conv('#general'), { muteMentions: true }), true);
  assert.equal(await t.features.mute(t.conv('bob'), { muteMentions: true }), true);
  await t.recv(IN_GENERAL('dm4', 'no mention here'));
  await t.recv(DM_FROM_BOB('dm5', 'plain DM'));
  assert.equal(N.shown.length, 0);
  await t.recv(IN_GENERAL('dm6', '@alice ping'));
  await t.recv(IN_GENERAL('dm7', '@here standup'));
  await t.recv(DM_FROM_BOB('dm8', '@alice look'));
  assert.deepEqual(N.shown.map((n) => n.options.body), ['@alice ping', '@here standup', '@alice look']);

  // Do-not-disturb holds back everything, mentions included.
  await t.features.unmute(t.conv('#general'));
  await t.features.unmute(t.conv('bob'));
  assert.equal(await t.features.pauseNotifications('1h'), true);
  assert.equal(t.features.dndActive(), true);
  await t.recv(IN_GENERAL('dm9', '@alice during dnd'));
  await t.recv(DM_FROM_BOB('dm10', 'during dnd'));
  assert.equal(N.shown.length, 3);
  assert.equal(await t.features.resumeNotifications(), true);
  await t.recv(DM_FROM_BOB('dm11', 'after dnd'));
  assert.equal(N.shown.length, 4);

  // Quiet hours count as do-not-disturb too.
  const q = await boot({ Notification: N, hidden: true, setup: (sc) => sc.prefs.set('alice', { quiet_start: '00:00', quiet_end: '23:59', quiet_tz: '+00:00' }) });
  assert.equal(q.features.dndActive(), true);
  await q.recv(DM_FROM_BOB('dq1'));
  assert.equal(N.shown.length, 4);

  // The tab is visible: no notification.
  t.setHidden(false);
  await t.recv(DM_FROM_BOB('dm12', 'while looking'));
  assert.equal(N.shown.length, 4);

  // desktop_mode "none" turns them off.
  const off = await boot({ Notification: N, hidden: true, setup: (sc) => sc.prefs.set('alice', { desktop_mode: 'none' }) });
  await off.recv(DM_FROM_BOB('do1'));
  assert.equal(N.shown.length, 4);

  // Web Push on: the service worker shows it, never a second one here.
  const env = fakePushBrowser({ permission: 'granted' });
  env.Notification = N;
  const pushed = await boot({ Notification: N, hidden: true, setup: (sc) => (sc.pushKey = VAPID_KEY), push: pushFor(env) });
  assert.equal(pushed.state.side.push, 'on');
  await pushed.recv(DM_FROM_BOB('dp1'));
  assert.equal(N.shown.length, 4);
});

test('desktop notifications: a click focuses the tab and opens the conversation or thread', async () => {
  const N = fakeNotification({ permission: 'granted' });
  const t = await boot({ Notification: N, hidden: true });
  t.client.setActive('#general');
  await t.recv(DM_FROM_BOB('dc1', 'hello'));
  const [dm] = N.shown;
  dm.onclick({ preventDefault() {} });
  await flush();
  assert.equal(dm.closed, true);
  assert.equal(t.focus.count, 1);
  assert.equal(t.state.activeKey, 'bob');
  assert.deepEqual(t.focus.opened, [['@bob', true]]);

  // A thread reply that mentions me opens its conversation and thread.
  await t.recv(`@msgid=dc2;account=bob;+draft/reply=dsc1 :bob!bob@dsc.local PRIVMSG #general :@alice in the thread`);
  const reply = N.shown.at(-1);
  assert.deepEqual(reply.options.data, { conv: '#general', msgid: 'dc2', root: 'dsc1' });
  reply.onclick();
  await flush();
  assert.equal(t.focus.count, 2);
  assert.equal(t.state.activeKey, '#general');
  assert.equal(t.state.side.thread?.root, 'dsc1');
  assert.deepEqual(t.focus.opened.at(-1), ['#general', true]);

  // openNotification for a channel not joined yet reports false (the page retries).
  assert.equal(t.features.openNotification({ conv: '#nowhere' }), false);
  assert.deepEqual(t.focus.opened.at(-1), ['#nowhere', false]);
});

test('desktop notifications: the tab-title dot follows the same mute and do-not-disturb rules', async () => {
  // No permission needed for the title.
  const t = await boot({ hidden: true });
  await t.recv(IN_GENERAL('dt1', 'lunch?'));
  assert.equal(t.features.tabAlert(), false, 'not a mention');
  await t.recv(DM_FROM_BOB('dt2'));
  assert.equal(t.features.tabAlert(), true);
  t.setHidden(false);
  assert.equal(t.features.tabAlert(), false, 'cleared once the tab is seen');
  await t.recv(DM_FROM_BOB('dt3'));
  assert.equal(t.features.tabAlert(), false, 'visible: no dot');

  t.setHidden(true);
  assert.equal(await t.features.mute(t.conv('#general')), true);
  await t.recv(IN_GENERAL('dt4', '@alice muted'));
  assert.equal(t.features.tabAlert(), false, 'muted');
  assert.equal(await t.features.mute(t.conv('#general'), { muteMentions: true }), true);
  await t.recv(IN_GENERAL('dt5', '@alice gets through'));
  assert.equal(t.features.tabAlert(), true, 'mute_mentions lets a mention through');
  t.setHidden(false);
  t.setHidden(true);

  assert.equal(await t.features.pauseNotifications('30m'), true);
  await t.recv(DM_FROM_BOB('dt6'));
  await t.recv(IN_GENERAL('dt7', '@channel all hands'));
  assert.equal(t.features.tabAlert(), false, 'do-not-disturb');
});

// ---------------------------------------------------------------- Home triage: Unreads and Threads

test('unreads: live messages join the feed; the covered conversation is not marked read', async () => {
  const t = await boot();
  const { features, sc, state } = t;
  assert.equal(state.activeKey, '#general');
  // (Set after boot: opening #general at sign-in read it.)
  sc.feed = [{ conv: '#general', unread: 1, mentions: 0, messages: [apiMsg('dsc3', 'bob', 'history 3')] }];
  const readsBefore = sc.callsTo('POST', '/v1/read').length;
  // The app covers the conversation with the view (conversationSeen() false).
  t.setVisible(false);
  await features.openUnreads();
  assert.deepEqual(features.triage.groups().map((g) => g.conv), ['#general']);
  await t.recv('@msgid=dsc9;account=bob :bob!bob@dsc.local PRIVMSG #general :hello @alice');
  await t.recv('@msgid=dse-5;account=carol :carol!carol@dsc.local PRIVMSG alice :psst');
  const [dm, general] = features.triage.groups();
  assert.equal(dm.conv, '@carol');
  assert.deepEqual(general.messages.map((m) => m.msgid), ['dsc3', 'dsc9']);
  assert.equal(general.mentions, 1);
  assert.ok(state.side.triageRev > 0, 'store changes re-render the app');
  await settle(t.clock, 3 * READ_DELAY_MS);
  assert.equal(sc.callsTo('POST', '/v1/read').length, readsBefore, 'nothing was marked read behind the view');
  assert.ok(t.conv('#general').unread > 0, 'the sidebar badge counts it');

  // Mark as read: up to the newest message shown, and the badge clears.
  const p = features.triage.markRead(general.key);
  assert.equal(t.conv('#general').unread, 0);
  assert.equal(await p, true);
  assert.deepEqual(sc.callsTo('POST', '/v1/read').at(-1).body, { conv: '#general', msgid: 'dsc9' });

  // Mark all read clears every badge.
  assert.ok(t.conv('carol').unread > 0);
  assert.equal(await features.triage.markAllRead(), true);
  assert.equal(sc.callsTo('POST', '/v1/read/all').length, 1);
  assert.equal(t.conv('carol').unread, 0);
  assert.deepEqual(features.triage.groups(), []);
  features.closeUnreads();
});

test('unreads: client mutes are respected, and an older sidecar falls back to counts', async () => {
  const t = await boot({
    setup(sc) {
      sc.triageOff = true;
      sc.on('GET', '/v1/unread', () => ({ conversations: [{ conv: '#general', unread: 2, mentions: 0, last_read: 'dsc1' }] }));
    },
  });
  const { features } = t;
  t.setVisible(false);
  await features.openUnreads();
  assert.equal(features.triage.store.unreads.fallback, true);
  assert.deepEqual(features.triage.groups().map((g) => [g.conv, g.unread]), [['#general', 2]]);
  await features.mute(t.conv('#general'));
  assert.deepEqual(features.triage.groups(), [], 'muted here: left out at once');
  await t.recv('@msgid=dsc9;account=bob :bob!bob@dsc.local PRIVMSG #general :x');
  assert.deepEqual(features.triage.groups(), []);
  assert.equal(features.triage.store.unreads.error, null);
  assert.equal(t.state.side.status, 'ok', 'a 404 from an older sidecar is not an outage');
});

test('threads: list, read while viewed, inline reply with +draft/reply, live replies, open the pane', async () => {
  const t = await boot({
    setup(sc) {
      sc.threadList = [threadItem('#general', apiMsg('dsc1', 'alice', 'history 1'), [apiMsg('dsc2', 'bob', 'history 2')], { unread: 1 })];
      sc.on('GET', '/v1/threads/([^/]+)', () => ({ parent: apiMsg('dsc1', 'alice', 'history 1'), replies: [], has_more: false }));
    },
  });
  const { features, sc, s, state } = t;
  t.setVisible(false);
  await features.openThreads();
  await flush();
  assert.equal(sc.callsTo('POST', '/v1/threads/dsc1/read').length, 1);
  const it = features.triage.store.threads.items[0];
  assert.equal(features.triage.isUnread(it), true);

  const from = s.sent.length;
  assert.equal(features.triage.reply('dsc1', 'on it'), true);
  assert.ok(s.since(from).some((l) => l.includes('+draft/reply=dsc1') && l.endsWith('PRIVMSG #general :on it')));
  assert.equal(it.replies.at(-1).text, 'on it');

  await t.recv('@msgid=dsc30;account=carol;+draft/reply=dsc1 :carol!carol@dsc.local PRIVMSG #general :me too');
  assert.equal(features.triage.store.threads.items[0].replies.at(-1).msgid, 'dsc30');
  await flush();
  assert.equal(sc.callsTo('POST', '/v1/threads/dsc1/read').length, 2, 'a live reply on screen is read too');

  // A channel you are not in cannot take a reply.
  sc.threadList.push(threadItem('#elsewhere', apiMsg('dsc40', 'alice', 'x'), [apiMsg('dsc41', 'bob', 'y')]));
  await features.triage.loadThreads({ quiet: true });
  assert.equal(features.triage.reply('dsc40', 'hello'), false);
  assert.match(state.toasts.at(-1).text, /not in #elsewhere/);

  // Open the full thread: its conversation, the pane, and the thread is read.
  t.setVisible(true);
  assert.equal(features.openThreadOf('#general', 'dsc1'), true);
  await flush();
  assert.equal(state.side.thread.root, 'dsc1');
  assert.equal(sc.callsTo('POST', '/v1/threads/dsc1/read').length, 3);
  assert.equal(features.openThreadOf('#elsewhere', 'dsc40'), false);
  features.closeThreads();
});

test('threads: an open thread pane reads new replies; an older sidecar says Threads are unavailable', async () => {
  const t = await boot({
    setup(sc) {
      sc.triageOff = true;
      sc.on('GET', '/v1/threads/([^/]+)', () => ({ parent: apiMsg('dsc1', 'alice', 'history 1'), replies: [], has_more: false }));
    },
  });
  const { features, sc, state } = t;
  features.openThread('#general', 'dsc1');
  await flush();
  assert.equal(sc.callsTo('POST', '/v1/threads/dsc1/read').length, 1);
  await t.recv('@msgid=dsc31;account=bob;+draft/reply=dsc1 :bob!bob@dsc.local PRIVMSG #general :reply');
  await settle(t.clock, THREAD_READ_DELAY_MS + 100);
  assert.equal(sc.callsTo('POST', '/v1/threads/dsc1/read').length, 2);
  assert.equal(state.side.status, 'ok', '404s from an older sidecar are ignored');
  t.setVisible(false);
  await features.openThreads();
  assert.equal(features.triage.store.threads.unavailable, true);
  // Signing out forgets the lists.
  features.signOut();
  assert.equal(features.triage.store.threads.open, false);
  assert.deepEqual(features.triage.store.threads.items, []);
});

// ---------------------------------------------------------------- custom sidebar sections

test('sidebar sections: loaded on sign-in, saved with PUT, rolled back with a toast, per account', async () => {
  const t = await boot({
    setup(sc) {
      sc.sections.set('alice', [{ id: 'a', name: 'Work', collapsed: false, convs: ['#general'] }]);
      sc.sections.set('bob', [{ id: 'x', name: "Bob's", collapsed: true, convs: [] }]);
    },
  });
  const sections = t.features.sections;
  assert.equal(sections.available, true);
  assert.deepEqual(sections.list, [{ id: 'a', name: 'Work', collapsed: false, convs: ['#general'] }]);
  const rev = t.state.side.sectionsRev;
  assert.ok(rev > 0, 'the sidebar re-renders');

  assert.equal(sections.create('Later', { label: '@bob' }).ok, true);
  await sections.idle();
  assert.deepEqual(t.sc.sections.get('alice').map((s) => [s.name, s.convs]), [['Work', ['#general']], ['Later', ['@bob']]]);
  assert.equal(t.sc.sections.get('bob')[0].name, "Bob's", "bob's list is untouched");
  assert.ok(t.state.side.sectionsRev > rev);

  // The sidecar refuses: back to the stored list, with a toast.
  t.sc.on('PUT', '/v1/sidebar/sections', () => ({ status: 400, body: { error: 'section names must be unique' } }));
  assert.equal(sections.move('#general', null).ok, true);
  assert.equal(sections.sectionOf('#general'), null, 'optimistic');
  await sections.idle();
  assert.equal(sections.sectionOf('#general').id, 'a', 'rolled back');
  assert.ok(t.state.toasts.some((x) => /sidebar sections: section names must be unique/.test(x.text)), JSON.stringify(t.state.toasts));

  t.features.signOut();
  assert.deepEqual(sections.list, []);
  assert.equal(sections.available, false);
});

test('sidebar sections: an older sidecar without the route hides them', async () => {
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/sidebar/sections', () => ({ status: 404, body: { error: 'not found' } }));
    },
  });
  assert.equal(t.state.side.status, 'ok');
  assert.equal(t.features.sections.available, false);
  assert.equal(t.features.sections.create('Work').ok, false);
  assert.equal(t.sc.callsTo('PUT', '/v1/sidebar/sections').length, 0);
});

test('profiles: loaded on session start, refreshed by the reconcile poll, dropped on sign-out', async () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  const t = await boot({
    setup: (sc) => {
      sc.setProfile('bob', { display_name: 'Robert', avatar_id: sc.newAvatarId(), bytes: PNG, mime: 'image/png' });
    },
  });
  const { features, state, sc, clock, blobs } = t;
  const p = features.profiles;
  assert.equal(p.available, true);
  assert.equal(p.name('bob'), 'Robert');
  assert.equal(p.name('carol'), 'carol');
  const rev = state.side.profilesRev;
  assert.ok(rev > 0, 'changes re-render the app');
  p.avatarUrl('bob');
  await flush();
  assert.equal(p.avatarCount, 1);

  // Someone sets a status elsewhere; the reconcile poll picks it up.
  sc.setProfile('carol', { status_emoji: '🌴', status_text: 'Out' });
  const before = sc.callsTo('GET', '/v1/profiles').length;
  await settle(clock, RECONCILE_MS + 100);
  assert.ok(sc.callsTo('GET', '/v1/profiles').length > before);
  assert.equal(p.status('carol').text, 'Out');

  // "Also show me as away" sends IRC AWAY; clearing the status ends it.
  const from = t.s.sent.length;
  assert.equal((await p.setStatus({ text: 'Lunch', away: true })).ok, true);
  assert.ok(t.s.sent.slice(from).includes('AWAY :Lunch'));
  await t.recv(':srv 306 alice :You have been marked as being away');
  assert.equal((await p.clearStatus()).ok, true);
  assert.ok(t.s.sent.slice(from).includes('AWAY'));

  features.signOut();
  assert.equal(p.loaded, false);
  assert.equal(p.avatarCount, 0);
  assert.ok(blobs.revoked.length >= 1, 'avatar blob URL revoked');
});

test('profiles: an older sidecar (404) leaves nicks and the rest of the session alone', async () => {
  const t = await boot({
    setup: (sc) => sc.on('GET', '/v1/profiles', () => ({ status: 404, body: { error: 'not found' } })),
  });
  assert.equal(t.state.side.status, 'ok');
  assert.equal(t.features.profiles.available, false);
  assert.equal(t.features.profiles.name('bob'), 'bob');
});

// ---------------------------------------------------------------- slice 19: levels, keywords, following

const REPLY_IN = (conv, id, root, text, from = 'bob') => `@msgid=${id};account=${from};+draft/reply=${root} :${from}!${from}@dsc.local PRIVMSG ${conv} :${text}`;
const shownBodies = (N) => N.shown.map((n) => n.options.body);

test('alerts mirror the sidecar: group DMs, levels, followed and unfollowed replies, notify_threads', async () => {
  const N = fakeNotification({ permission: 'granted' });
  const t = await boot({
    Notification: N,
    hidden: true,
    setup(sc) {
      sc.addGroupDm({ conv: GDM, members: ['alice', 'bob', 'carol'] });
    },
  });
  const { features } = t;
  await joinGdm(t);
  await settle(t.clock, 500);

  // A group DM alerts for every top-level message by default; a channel does not.
  await t.recv(`@msgid=g1;account=bob :bob!bob@dsc.local PRIVMSG ${GDM} :lunch at noon?`);
  await t.recv(IN_GENERAL('c1', 'plain channel chatter'));
  assert.deepEqual(shownBodies(N), ['lunch at noon?']);
  assert.equal(N.shown[0].title, 'bob in bob, carol');
  assert.deepEqual(features.notifyLevelOf(t.conv(GDM)), { override: null, effective: 'all', groupDm: true });
  assert.equal(features.notifyLevelOf(t.conv('bob')), null, '1:1 DMs have no level');

  // Per-channel "All new messages".
  assert.equal(await features.setNotifyLevel(t.conv('#general'), 'all'), true);
  assert.deepEqual(t.sc.callsTo('PUT', '/v1/notify-levels/.*').at(-1).body, { level: 'all' });
  assert.equal(t.sc.callsTo('PUT', '/v1/notify-levels/.*').at(-1).path, '/v1/notify-levels/%23general');
  await t.recv(IN_GENERAL('c2', 'now everything alerts'));
  assert.equal(N.shown.at(-1).options.body, 'now everything alerts');
  // ...but never a reply in a thread you do not follow (bob wrote dsc1).
  const before = N.shown.length;
  await t.recv(REPLY_IN('#general', 'c3', 'dsc1', 'a reply in a thread alice ignores'));
  assert.equal(N.shown.length, before);
  // Just mentions on the group DM.
  assert.equal(await features.setNotifyLevel(t.conv(GDM), 'mentions'), true);
  await t.recv(`@msgid=g2;account=bob :bob!bob@dsc.local PRIVMSG ${GDM} :quiet now`);
  assert.equal(N.shown.length, before);
  // Default again.
  assert.equal(await features.setNotifyLevel(t.conv('#general'), null), true);
  assert.equal(t.sc.callsTo('DELETE', '/v1/notify-levels/.*').length, 1);
  await t.recv(IN_GENERAL('c4', 'back to mentions only'));
  assert.equal(N.shown.length, before);

  // Replying follows the thread; the next reply alerts as `reply`.
  assert.equal(features.isFollowing(t.conv('#general'), 'dsc2'), false);
  t.client.sendMessage('#general', 'my two cents', { replyTo: 'dsc2' });
  assert.equal(features.isFollowing(t.conv('#general'), 'dsc2'), true);
  await t.recv(REPLY_IN('#general', 'c5', 'dsc2', 'thanks, agreed'));
  assert.equal(N.shown.at(-1).options.body, 'thanks, agreed');
  assert.equal(N.shown.at(-1).title, 'bob in #general');
  assert.deepEqual(N.shown.at(-1).options.data, { conv: '#general', msgid: 'c5', root: 'dsc2' });

  // Unfollow: replies are quiet again (and the choice reached the sidecar).
  assert.equal(await features.setFollowing(t.conv('#general'), 'dsc2', false), true);
  assert.equal(t.sc.callsTo('DELETE', '/v1/threads/dsc2/follow').length, 1);
  const n2 = N.shown.length;
  await t.recv(REPLY_IN('#general', 'c6', 'dsc2', 'more thoughts'));
  assert.equal(N.shown.length, n2);
  // Replying again undoes the unfollow, as on the sidecar.
  t.client.sendMessage('#general', 'one more', { replyTo: 'dsc2' });
  assert.equal(features.isFollowing('#general', 'dsc2'), true);

  // notify_threads off: followed replies are quiet; mentions still alert.
  assert.equal((await features.saveNotificationSettings({ notify_threads: false })).ok, true);
  await t.recv(REPLY_IN('#general', 'c7', 'dsc2', 'quiet reply'));
  assert.equal(N.shown.length, n2);
  await t.recv(REPLY_IN('#general', 'c8', 'dsc2', '@alice loud reply'));
  assert.equal(N.shown.at(-1).options.body, '@alice loud reply');
});

test('keywords alert like mentions in channels and group DMs, count in the badge, and follow the thread rule', async () => {
  const N = fakeNotification({ permission: 'granted' });
  const t = await boot({
    Notification: N,
    hidden: true,
    setup(sc) {
      sc.prefs.set('alice', { keywords: ['deploy', 'Release Train'] });
    },
  });
  const { features } = t;
  assert.deepEqual(features.keywords(), ['deploy', 'Release Train']);
  t.setVisible(false); // #general is not on screen: its badge counts
  await t.recv(IN_GENERAL('k1', 'Time to DEPLOY now'));
  await t.recv(IN_GENERAL('k2', 'we redeploy later'));
  await t.recv(IN_GENERAL('k3', 'the release\t  train leaves'));
  assert.deepEqual(shownBodies(N), ['Time to DEPLOY now', 'the release train leaves']);
  assert.equal(t.conv('#general').mentions, 2, 'keyword matches count in the mentions badge');
  // A reply in a thread alice does not follow: the keyword is quiet.
  await t.recv(REPLY_IN('#general', 'k4', 'dsc1', 'deploy in a thread'));
  assert.equal(N.shown.length, 2);
  // Followed (alice wrote nothing, but she follows it explicitly): it alerts as a mention.
  assert.equal(await features.setFollowing('#general', 'dsc1', true), true);
  assert.equal(await features.saveNotificationSettings({ notify_threads: false }).then((r) => r.ok), true);
  await t.recv(REPLY_IN('#general', 'k5', 'dsc1', 'deploy done'));
  assert.equal(N.shown.at(-1).options.body, 'deploy done');
  // Muted with mute_mentions: keywords break through like mentions.
  await features.mute(t.conv('#general'), { muteMentions: true });
  await t.recv(IN_GENERAL('k6', 'deploy again'));
  assert.equal(N.shown.at(-1).options.body, 'deploy again');
  await features.mute(t.conv('#general'));
  await t.recv(IN_GENERAL('k7', 'deploy muted'));
  assert.equal(N.shown.at(-1).options.body, 'deploy again');
});

test('following: GET /v1/threads/following, the thread route, mentions in replies, and DM threads', async () => {
  const N = fakeNotification({ permission: 'granted' });
  const t = await boot({
    Notification: N,
    hidden: true,
    setup(sc) {
      sc.follows.push({ account: 'alice', root: 'dsc3', following: false });
      sc.defaultFollows.set('alice', ['dsc1']);
      sc.on('GET', '/v1/threads/(dsc[0-9]+)', (req) => ({ parent: apiMsg(req.params[0], 'bob', 'root'), replies: [], has_more: false, following: req.params[0] === 'dsc2' }));
    },
  });
  const { features, state } = t;
  assert.equal(state.side.follow.loaded, true);
  assert.equal(features.isFollowing('#general', 'dsc1'), true, 'listed in roots');
  assert.equal(features.isFollowing('#general', 'dsc3'), false, 'explicitly unfollowed');
  // An @mention in a reply follows (unless explicitly unfollowed).
  await t.recv(REPLY_IN('#general', 'f1', 'dsc2', 'hey @alice look', 'carol'));
  assert.equal(features.isFollowing('#general', 'dsc2'), true);
  await t.recv(REPLY_IN('#general', 'f2', 'dsc3', '@alice still unfollowed', 'carol'));
  assert.equal(features.isFollowing('#general', 'dsc3'), false);
  // Opening a thread records the sidecar's answer.
  t.client.setActive('#general');
  features.openThread('#general', 'dsc2');
  await settle(t.clock, 200);
  assert.equal(features.isFollowing('#general', 'dsc2'), true);
  // Opening one the sidecar says is not followed turns the default off.
  await t.recv(IN_GENERAL('dsc9', 'a root that mentions @alice'));
  assert.equal(features.isFollowing('#general', 'dsc9'), true, 'mentioned in the root: followed by default');
  features.openThread('#general', 'dsc9');
  await settle(t.clock, 200);
  assert.equal(features.isFollowing('#general', 'dsc9'), false, 'the sidecar said no');

  // A 1:1 DM thread follows by default; unfollowed, its replies only alert on mentions.
  await t.recv(DM_FROM_BOB('dmroot', 'thread starter'));
  assert.equal(features.isFollowing('bob', 'dmroot'), true);
  await t.recv(REPLY_IN('alice', 'dmr1', 'dmroot', 'first DM reply'));
  assert.equal(N.shown.at(-1).options.body, 'first DM reply');
  assert.equal(await features.setFollowing('@bob', 'dmroot', false), true);
  const n = N.shown.length;
  await t.recv(REPLY_IN('alice', 'dmr2', 'dmroot', 'second DM reply'));
  assert.equal(N.shown.length, n);
  await t.recv(REPLY_IN('alice', 'dmr3', 'dmroot', '@alice third'));
  assert.equal(N.shown.length, n + 1);

  // A failure rolls back with a toast; an older sidecar says why.
  t.sc.followOff = true;
  assert.equal(await features.setFollowing('#general', 'dsc1', false), false);
  assert.equal(features.isFollowing('#general', 'dsc1'), true);
  assert.equal(state.toasts.at(-1).text, NOTICES.followOld);
});

test('following: an older sidecar without the routes keeps the default rule', async () => {
  const t = await boot({ setup: (sc) => (sc.followOff = true, sc.levelsOff = true) });
  const { features, state } = t;
  assert.equal(state.side.follow.loaded, false);
  assert.equal(state.side.notifyLevels.size, 0);
  assert.equal(features.isFollowing('#general', 'dsc1'), false);
  t.client.sendMessage('#general', 'reply', { replyTo: 'dsc1' });
  assert.equal(features.isFollowing('#general', 'dsc1'), true);
  assert.equal(features.isFollowing('#general', null), false);
  assert.equal(features.isFollowing('#nowhere', 'x'), false);
  assert.equal(await features.setNotifyLevel(t.conv('#general'), null), false);
  assert.equal(state.toasts.at(-1).text, NOTICES.levelsOld);
});

test('Threads view: follow and unfollow from the list', async () => {
  const t = await boot({
    setup(sc) {
      sc.threadList = [threadItem('#general', apiMsg('dsc1', 'bob', 'root'), [apiMsg('r1', 'carol', 'reply')], { unread: 1 })];
    },
  });
  const { features } = t;
  await features.openThreads();
  const it = features.triage.store.threads.items[0];
  assert.equal(it.following, true);
  assert.equal(await features.setFollowing(it.conv, it.rootId, false), true);
  assert.equal(features.triage.store.threads.items[0].following, false);
  assert.equal(await features.setFollowing(it.conv, it.rootId, true), true);
  assert.equal(features.triage.store.threads.items[0].following, true);
  assert.equal(features.triage.store.threads.items[0].unreadCount, 0, 'following marks replies read');
  assert.equal(features.triage.setFollowing('nope', true), false);
});

test('notification settings: save, exceptions, reset, and paused people', async () => {
  const t = await boot({
    setup(sc) {
      sc.levels.push({ account: 'alice', conv: '#general', level: 'all' });
      sc.mutes.push({ account: 'alice', conv: '@bob', mute_mentions: true, created: '2026-12-28T10:00:00.000Z' });
      sc.prefs.set('carol', { dnd_until: '2099-01-01T00:00:00.000Z' });
    },
  });
  const { features, state, sc } = t;
  assert.deepEqual(
    features.notifyExceptions().map((r) => [r.conv, r.level, r.muted, r.muteMentions]),
    [['#general', 'all', false, false], ['@bob', null, true, true]],
  );
  // Paused people from GET /v1/people.
  assert.equal(features.isPaused('carol'), true);
  assert.equal(features.isPaused('Carol'), true);
  assert.equal(features.isPaused('bob'), false);
  assert.equal(features.isPaused(''), false);
  assert.equal(features.isPaused('alice'), false, 'yourself: your own DND');
  // The poll picks up a change.
  sc.prefs.set('bob', { dnd_until: '2099-01-01T00:00:00.000Z' });
  await settle(t.clock, UNREAD_POLL_MS + 100, 1000);
  assert.equal(features.isPaused('bob'), true);

  const r = await features.saveNotificationSettings({ notify_level: 'all', notify_threads: false, keywords: ['ship it'], quiet_start: '23:00', quiet_end: '07:00', quiet_tz: '+00:00' });
  assert.equal(r.ok, true);
  assert.equal(features.notificationPrefs().notify_level, 'all');
  assert.deepEqual(features.keywords(), ['ship it']);
  const bad = await features.saveNotificationSettings({ notify_level: 'loud' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /notify_level/);

  for (const row of features.notifyExceptions()) assert.equal(await features.resetException(row), true);
  assert.deepEqual(features.notifyExceptions(), []);
  assert.equal(sc.levels.length, 0);
  assert.equal(sc.mutes.length, 0);
  assert.equal(await features.resetException(null), false);
  await features.refreshNotifySettings();
  assert.deepEqual(features.notifyExceptions(), []);
});

/** A stand-in for webpush-shim.js window.chatAppPush with a native side. */
function fakeAppPush({ mode = 'standard', standard = true, priv = true, failMode = null } = {}) {
  const app = {
    state: { mode, standard, private: priv, error: null },
    calls: [],
    async delivery() {
      app.calls.push(['delivery']);
      return { ...app.state };
    },
    async setDelivery(m) {
      app.calls.push(['setDelivery', m]);
      app.state.mode = m;
      app.state.error = null;
      return { ...app.state };
    },
  };
  app.failMode = failMode;
  return app;
}

test('Android delivery: switching deletes the old subscription, persists the choice, and never falls back', async () => {
  const env = fakePushBrowser({ permission: 'granted' });
  const app = fakeAppPush();
  // The native subscribe fails for Private when no distributor is installed.
  const realSubscribe = env.reg.pushManager.subscribe;
  env.reg.pushManager.subscribe = async (opts) => {
    if (app.state.mode === app.failMode) {
      app.state.error = 'no-distributor';
      throw new Error('no-distributor');
    }
    return realSubscribe(opts);
  };
  const t = await boot({ setup: (sc) => (sc.pushKey = VAPID_KEY), push: pushFor(env), appPush: app });
  const { features, state, sc } = t;
  assert.equal(state.side.push, 'on');
  assert.deepEqual(features.pushDelivery(), { mode: 'standard', standard: true, private: true, error: null, busy: false });
  const firstSub = sc.pushSubs[0].id;

  // Standard -> Private: the old endpoint is deleted, the app switches, a new one registers.
  assert.equal(await features.setPushDelivery('private'), true);
  assert.equal(sc.callsTo('DELETE', '/v1/push/subscribe/.*').at(-1).path, `/v1/push/subscribe/${firstSub}`);
  assert.deepEqual(app.calls.filter((c) => c[0] === 'setDelivery'), [['setDelivery', 'private']]);
  assert.equal(state.side.pushDelivery.mode, 'private');
  assert.equal(state.side.push, 'on');
  assert.equal(sc.pushSubs.length, 1);
  // Same mode while on: nothing to do.
  assert.equal(await features.setPushDelivery('private'), true);
  assert.equal(app.calls.filter((c) => c[0] === 'setDelivery').length, 1);

  // Private without a distributor: an error, and the choice stays Private.
  app.failMode = 'private';
  await features.setPushDelivery('standard');
  assert.equal(await features.setPushDelivery('private'), false);
  assert.equal(state.side.pushDelivery.mode, 'private', 'never moved back to Google');
  assert.equal(state.side.pushDelivery.error, 'no-distributor');
  assert.equal(state.side.push, 'error');

  // Bad input and a malformed answer from the app.
  assert.equal(await features.setPushDelivery('google'), false);
  app.setDelivery = async () => ({ mode: 'weird' });
  assert.equal(await features.setPushDelivery('standard'), false);
  assert.equal(state.side.pushDelivery.error, 'no-distributor');
  app.delivery = async () => {
    throw new Error('bridge gone');
  };
  assert.equal(await features.loadPushDelivery(), null);
});

test('Android delivery: absent outside the app; Standard unavailable is reported', async () => {
  const t = await boot();
  assert.equal(t.features.pushDelivery(), null);
  assert.equal(await t.features.setPushDelivery('private'), false);
  assert.equal(await t.features.loadPushDelivery(), null);

  const app = fakeAppPush({ standard: false });
  const u = await boot({ appPush: app });
  assert.deepEqual(u.features.pushDelivery(), { mode: 'standard', standard: false, private: true, error: null, busy: false });
  // Sidecar push off: the choice is saved and nothing else happens.
  assert.equal(await u.features.setPushDelivery('private'), false);
  assert.equal(u.features.pushDelivery().mode, 'private');
  assert.equal(u.features.pushDelivery().error, null);
});

test('also send to channel: a broadcast reply joins the timeline, counts as unread, alerts once; replyInThread sends the tag', async () => {
  const N = fakeNotification({ permission: 'granted' });
  const t = await boot({
    Notification: N,
    hidden: true,
    setup(sc) {
      sc.channels = ['#general', '#random'];
    },
  });
  const { features, clock, s } = t;
  await t.recv('@account=alice :alice!alice@dsc.local JOIN #random');
  historyBatch(t.s, '#random', []);
  await settle(clock, 100);
  const random = t.conv('#random');
  await t.recv('@msgid=bc1;account=bob :bob!bob@dsc.local PRIVMSG #random :root');
  const before = random.unread;
  await t.recv('@msgid=bc2;account=bob;+draft/reply=bc1 :bob!bob@dsc.local PRIVMSG #random :quiet reply');
  assert.equal(random.unread, before, 'a plain reply is not unread');
  await t.recv('@msgid=bc3;account=bob;+draft/reply=bc1;+dsc/broadcast :bob!bob@dsc.local PRIVMSG #random :loud reply');
  assert.equal(random.unread, before + 1, 'a broadcast reply counts as top-level');
  const m = random.log.byMsgid.get('bc3');
  assert.equal(m.broadcast, true);
  assert.equal(m.replyTo, 'bc1');
  assert.equal(random.log.byMsgid.get('bc2').broadcast, false);
  assert.deepEqual(features.timeline(random).map((x) => x.msgid), ['bc1', 'bc3']);

  // Level "all": a broadcast reply alerts as a message, exactly once.
  await t.features.setNotifyLevel(random, "all");
  await settle(clock, 100);
  const shown = N.shown.length;
  await t.recv('@msgid=bc4;account=carol;+draft/reply=bc1;+dsc/broadcast :carol!carol@dsc.local PRIVMSG #random :also here');
  await t.recv('@msgid=bc5;account=carol;+draft/reply=bc1 :carol!carol@dsc.local PRIVMSG #random :not here');
  const fresh = N.shown.slice(shown);
  {
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].options.data.root, 'bc1');
  }

  // Sending: the tag goes with the reply, and the local echo is marked.
  features.openThread('#random', 'bc1');
  await settle(clock, 500);
  const n = s.sent.length;
  assert.equal(features.replyInThread('to everyone', { broadcast: true }), 1);
  assert.equal(sent(s, n)[0], '@+draft/reply=bc1;+dsc/broadcast PRIVMSG #random :to everyone');
  assert.equal(features.replyInThread('just the thread'), 1);
  assert.equal(sent(s, n)[1], '@+draft/reply=bc1 PRIVMSG #random :just the thread');
  const echoes = random.log.items.filter((x) => x.pending);
  assert.deepEqual(echoes.map((x) => x.broadcast), [true, false]);
});

test('reminder notifications: shown while push is off, opening the message or Later', async () => {
  const N = fakeNotification({ permission: 'granted' });
  const t = await boot({ Notification: N, hidden: true });
  const note = { title: 'Reminder', body: 'bob: deploy', tag: 'reminder:7', target: { conv: '#general', msgid: 'dsc2', root: null } };
  assert.equal(t.features.showReminderNotification(note), true);
  const [n] = N.shown;
  assert.equal(n.title, 'Reminder');
  assert.deepEqual([n.options.body, n.options.tag], ['bob: deploy', 'reminder:7']);
  let prevented = 0;
  n.onclick({ preventDefault: () => (prevented += 1) });
  assert.equal(prevented, 1);
  assert.equal(n.closed, true);
  assert.deepEqual(t.focus.opened.at(-1), ['#general', true]);

  let later = 0;
  assert.equal(t.features.showReminderNotification({ ...note, tag: 'reminder:8', target: null }, { onOpenLater: () => (later += 1) }), true);
  const focused = t.focus.count;
  N.shown.at(-1).close = () => {
    throw new Error('gone');
  };
  N.shown.at(-1).onclick();
  assert.equal(later, 1);
  assert.equal(t.focus.count, focused + 1);
  assert.equal(t.features.showReminderNotification({ ...note, target: null }), true);
  N.shown.at(-1).onclick(null);

  assert.equal(t.features.showReminderNotification(null), false);
  // Not allowed, or Web Push shows it, or paused: nothing.
  const D = fakeNotification({ permission: 'denied' });
  const u = await boot({ Notification: D });
  assert.equal(u.features.showReminderNotification(note), false);
  t.state.side.push = 'on';
  assert.equal(t.features.showReminderNotification(note), false);
  t.state.side.push = null;
  await t.features.pauseNotifications('1h');
  assert.equal(t.features.showReminderNotification(note), false);
  // A constructor that throws (Android Chrome): logged, not shown.
  class Throwing {
    static permission = 'granted';
    static requestPermission() {}
    constructor() {
      throw new Error('Illegal constructor');
    }
  }
  const v = await boot({ Notification: Throwing });
  assert.equal(v.features.showReminderNotification(note), false);
});
