// "Also send to #channel" (+dsc/broadcast): message objects, the timeline
// marker, the composer label, scheduled replies, Unreads, and the
// "Remind me about this" menu action.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import { BROADCAST_TAG, hasBroadcastTag, makeMessage } from '../public/js/core/messages.js';
import { applyInfo, broadcastLabel, fromApiMessage, isBroadcastReply, timelineItems } from '../public/js/core/meta.js';
import { messageActions, runMessageAction } from '../public/js/core/mobile.js';
import { alertKind } from '../public/js/core/notify-prefs.js';
import { createScheduled } from '../public/js/core/scheduled.js';
import { createTriage } from '../public/js/core/triage.js';
import { messageNode } from '../public/js/ui/messages-view.js';
import { createFakeClock } from './helpers/fakes.mjs';
import { apiMsg, createFakeSidecar, settle } from './helpers/fake-sidecar.mjs';
import { installMiniDom } from './helpers/mini-dom.mjs';

let uninstall;
before(() => {
  uninstall = installMiniDom();
});
after(() => uninstall());

test('message objects: the tag or the sidecar field marks a reply; never a top-level message', () => {
  assert.equal(BROADCAST_TAG, '+dsc/broadcast');
  assert.equal(hasBroadcastTag({ '+dsc/broadcast': '' }), true);
  assert.equal(hasBroadcastTag({}), false);
  assert.equal(hasBroadcastTag(null), false);
  assert.equal(makeMessage({ text: 'x', replyTo: 'r', tags: { '+dsc/broadcast': '' } }).broadcast, true);
  assert.equal(makeMessage({ text: 'x', replyTo: 'r', broadcast: true }).broadcast, true);
  assert.equal(makeMessage({ text: 'x', broadcast: true }).broadcast, false, 'top-level: nothing to broadcast');
  const fromApi = fromApiMessage(apiMsg('d2', 'bob', 'hi', { reply_to: 'd1', broadcast: true }));
  assert.equal(fromApi.broadcast, true);
  assert.equal(fromApiMessage(apiMsg('d3', 'bob', 'hi', { reply_to: 'd1' })).broadcast, false);
  // Tags info from the sidecar sets (or clears) it on a reply only.
  const m = makeMessage({ text: 'x', replyTo: 'r' });
  applyInfo(m, { broadcast: true });
  assert.equal(m.broadcast, true);
  applyInfo(m, { broadcast: false });
  assert.equal(m.broadcast, false);
  const top = makeMessage({ text: 'x' });
  applyInfo(top, { broadcast: true });
  assert.equal(top.broadcast, false);
  // Timeline: top-level and broadcast replies.
  const log = { items: [makeMessage({ msgid: 'a', text: 'root' }), makeMessage({ msgid: 'b', text: 'r', replyTo: 'a' }), makeMessage({ msgid: 'c', text: 'r', replyTo: 'a', broadcast: true })] };
  assert.deepEqual(timelineItems(log).map((x) => x.msgid), ['a', 'c']);
  assert.deepEqual(timelineItems(log, { threads: false }).map((x) => x.msgid), ['a', 'b', 'c']);
  assert.equal(isBroadcastReply(log.items[2]), true);
  assert.equal(isBroadcastReply(log.items[1]), false);
  assert.equal(isBroadcastReply(null), false);
});

test('alerts: a broadcast reply is top-level for level all and 1:1 DMs', () => {
  assert.equal(alertKind({ level: 'all', reply: true, broadcast: true }), 'message');
  assert.equal(alertKind({ level: 'all', reply: true }), null);
  assert.equal(alertKind({ dm: true, reply: true, broadcast: true }), 'dm');
  // Still one alert per person: a followed reply stays a reply alert.
  assert.equal(alertKind({ level: 'all', reply: true, broadcast: true, follows: true }), 'reply');
});

test('composer label: channel, 1:1 DM, group DM', () => {
  assert.equal(broadcastLabel({ type: 'channel', name: '#general' }, '#general'), 'Also send to #general');
  assert.equal(broadcastLabel({ type: 'channel', name: '#general' }), 'Also send to #general');
  assert.equal(broadcastLabel({ type: 'dm', name: 'bob' }, 'bob'), 'Also send as direct message');
  assert.equal(broadcastLabel({ type: 'channel', name: '#gdm-0a1b2c3d4e5f' }, 'bob, carol'), 'Also send to the group');
  assert.equal(broadcastLabel(null), 'Also send to the conversation');
});

function msg(extra = {}) {
  return { id: 1, msgid: 'm2', author: 'bob', account: 'bob', text: 'hello', time: 0, kind: 'privmsg', pending: false, failed: false, edited: false, deleted: false, pinned: false, replyCount: 0, reactions: [], ...extra };
}

test('timeline marker: "replied to a thread" with a link to the root; a note in the thread', () => {
  const opened = [];
  const wide = msg({ replyTo: 'm1', broadcast: true });
  const el = messageNode(wide, true, { selfNick: 'alice', threadsOn: true, actions: { openThreadRoot: (r) => opened.push(r) } });
  assert.equal(el.dataset.broadcast, 'true');
  const marker = el.byTestid('broadcast-marker')[0];
  assert.equal(marker.dataset.root, 'm1');
  assert.ok(marker.textContent.includes('replied to a thread'));
  el.byTestid('broadcast-root-link')[0].click();
  assert.deepEqual(opened, ['m1']);
  // Threads off: the marker without a link.
  const off = messageNode(wide, true, { selfNick: 'alice', threadsOn: false, actions: {} });
  assert.equal(off.byTestid('broadcast-root-link').length, 0);
  // In the thread pane: a quiet note instead.
  const inThread = messageNode(wide, true, { selfNick: 'alice', threadsOn: true, inThread: true, actions: {} });
  assert.equal(inThread.byTestid('broadcast-marker')[0].textContent, 'Also sent to the conversation');
  // A plain reply or top-level message: nothing.
  for (const m of [msg({ replyTo: 'm1' }), msg({ broadcast: true })]) {
    const n = messageNode(m, true, { selfNick: 'alice', threadsOn: true, actions: {} });
    assert.equal(n.byTestid('broadcast-marker').length, 0);
    assert.equal(n.dataset.broadcast, 'false');
  }
});

test('scheduled replies carry broadcast; a top-level message never does', async () => {
  const clock = createFakeClock();
  const sc = createFakeSidecar();
  sc.scheduledOn = true;
  sc.now = clock.now;
  const api = createApi({ baseUrl: '/api/', fetch: sc.fetch, setTimeout: clock.setTimeout });
  api.setCredentials('alice', 'pw');
  const sched = createScheduled({ api, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const at = clock.now() + 3_600_000;
  const a = await sched.schedule({ conv: '#general', text: 'wide', sendAt: at, replyTo: 'm1', broadcast: true });
  const b = await sched.schedule({ conv: '#general', text: 'top', sendAt: at, broadcast: true });
  const c = await sched.schedule({ conv: '#general', text: 'thread only', sendAt: at, replyTo: 'm1' });
  assert.ok(a.ok && b.ok && c.ok);
  const bodies = sc.callsTo('POST', '/v1/scheduled').map((r) => r.body);
  assert.equal(bodies[0].broadcast, true);
  assert.equal('broadcast' in bodies[1], false);
  assert.equal('broadcast' in bodies[2], false);
  await sched.refresh();
  const byText = Object.fromEntries(sched.items.map((it) => [it.text, it.broadcast]));
  assert.deepEqual(byText, { wide: true, top: false, 'thread only': false });
});

test('Unreads: a broadcast reply joins its group and counts', async () => {
  const clock = createFakeClock();
  const sc = createFakeSidecar();
  sc.feed = [{ conv: '#lab', unread: 1, mentions: 0, messages: [apiMsg('dsc1', 'bob', 'one')] }];
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch, setTimeout: clock.setTimeout });
  api.setCredentials('alice', 'pw');
  const triage = createTriage({ api, timers: clock, now: clock.now, isOk: () => true, isMuted: () => false, isVisible: () => true, self: () => ({ nick: 'alice', account: 'alice' }) });
  await triage.openUnreads();
  await settle(clock, 0);
  const live = (msgid, extra) => makeMessage({ msgid, author: 'bob', account: 'bob', text: 'x', time: clock.now(), ...extra });
  triage.onIncoming({ label: '#lab', msg: live('dsc2', { replyTo: 'dsc1' }) });
  triage.onIncoming({ label: '#lab', msg: live('dsc3', { replyTo: 'dsc1', broadcast: true }) });
  const [lab] = triage.groups();
  assert.deepEqual(lab.messages.map((m) => m.msgid), ['dsc1', 'dsc3']);
  assert.equal(lab.unread, 2);
});

test('menu: "Remind me about this" only when offered, and it runs ui.remind', () => {
  const ids = (xs) => xs.map((x) => x.id);
  assert.ok(!ids(messageActions()).includes('remind'));
  const items = messageActions({ remind: true });
  assert.deepEqual(ids(items), ['reply', 'pin', 'save', 'remind', 'unread', 'copy-link']);
  assert.deepEqual(items.find((x) => x.id === 'remind'), { id: 'remind', label: 'Remind me about this', icon: 'clock' });
  let n = 0;
  assert.equal(runMessageAction('remind', { features: {}, conv: '#lab', msg: {}, ui: { remind: () => (n += 1) } }), 1);
  assert.equal(runMessageAction('remind', { features: {}, conv: '#lab', msg: {} }), false);
});
