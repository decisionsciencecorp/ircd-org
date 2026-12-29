// Unit: typing indicators — outbound notifier (throttle, pause, done),
// inbound typers (expiry, self, threads), and the status line text.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createState, reduce } from '../public/js/core/state.js';
import {
  applyTyping,
  clearTyper,
  createTypers,
  createTypingNotifier,
  nextTypingExpiry,
  pruneTypers,
  TYPING_EXPIRY_MS,
  TYPING_PAUSE_MS,
  TYPING_THROTTLE_MS,
  typersFor,
  typingKey,
  typingTag,
  typingText,
} from '../public/js/core/typing.js';
import { createFakeClock } from './helpers/fakes.mjs';

function notifier() {
  const clock = createFakeClock();
  const sent = [];
  const n = createTypingNotifier({
    send: (target, status, { replyTo }) => sent.push(replyTo ? `${target} ${status} ${replyTo}` : `${target} ${status}`),
    timers: clock,
    now: clock.now,
  });
  return { clock, sent, n };
}

// ------------------------------------------------------------ outbound

test('notifier: active is throttled to once per 3s while typing', () => {
  const { clock, sent, n } = notifier();
  n.update('#general', null, 'h');
  assert.deepEqual(sent, ['#general active']);
  for (let i = 0; i < 5; i++) {
    clock.advance(500);
    n.update('#general', null, 'hello'.slice(0, i + 2));
  }
  assert.deepEqual(sent, ['#general active'], 'no repeat inside the throttle window');
  clock.advance(TYPING_THROTTLE_MS - 2500);
  n.update('#general', null, 'hello!');
  assert.deepEqual(sent, ['#general active', '#general active'], 'repeat once the window has passed');
  assert.equal(n.status, 'active');
});

test('notifier: paused after 3s idle, then active again on the next keystroke', () => {
  const { clock, sent, n } = notifier();
  n.update('#general', null, 'hi');
  clock.advance(TYPING_PAUSE_MS - 1);
  assert.deepEqual(sent, ['#general active']);
  n.update('#general', null, 'hi ');
  clock.advance(TYPING_PAUSE_MS - 1);
  assert.deepEqual(sent, ['#general active'], 'each keystroke restarts the idle timer');
  clock.advance(1);
  assert.deepEqual(sent, ['#general active', '#general paused']);
  assert.equal(n.status, 'paused');
  clock.advance(60_000);
  assert.equal(sent.length, 2, 'paused is sent once');
  n.update('#general', null, 'hi there');
  assert.deepEqual(sent.slice(2), ['#general active'], 'resuming is not throttled');
});

test('notifier: done on send (empty text) and on clear; nothing when idle', () => {
  const { clock, sent, n } = notifier();
  n.update('#general', null, '   ');
  n.update('#general', null, '');
  assert.deepEqual(sent, [], 'whitespace never counts as typing');

  n.update('#general', null, 'hello');
  n.update('#general', null, ''); // composer cleared after a send
  assert.deepEqual(sent, ['#general active', '#general done']);
  assert.equal(n.status, 'idle');
  clock.advance(10_000);
  assert.equal(sent.length, 2, 'no paused after done');

  n.update('#general', null, 'x');
  clock.advance(TYPING_PAUSE_MS);
  n.update('#general', null, ''); // cleared while paused
  assert.deepEqual(sent.slice(2), ['#general active', '#general paused', '#general done']);

  // After done, the next keystroke is active at once (throttle reset).
  n.update('#general', null, 'y');
  assert.equal(sent.at(-1), '#general active');
  n.stop();
  assert.equal(sent.at(-1), '#general done');
  n.stop();
  assert.equal(sent.at(-1), '#general done', 'stop when idle sends nothing');
  assert.equal(sent.filter((l) => l.endsWith('done')).length, 3);
});

test('notifier: switching conversation or thread ends the old one first', () => {
  const { sent, n } = notifier();
  n.update('#general', null, 'a');
  n.update('#random', null, 'a');
  assert.deepEqual(sent, ['#general active', '#general done', '#random active']);
  n.update('#RANDOM', null, 'ab');
  assert.equal(sent.length, 3, 'same target, other case');
  n.update(null, null, 'ab');
  assert.deepEqual(sent.slice(3), ['#random done'], 'no target: stop');
  n.update(null, null, 'abc');
  assert.equal(sent.length, 4);
});

test('notifier: thread composer tags +draft/reply with the root', () => {
  const { clock, sent, n } = notifier();
  n.update('#general', 'dsc1', 'r');
  clock.advance(TYPING_PAUSE_MS);
  n.update('#general', 'dsc1', 're');
  n.update('#general', 'dsc2', 're');
  n.update('#general', 'dsc2', '');
  assert.deepEqual(sent, [
    '#general active dsc1',
    '#general paused dsc1',
    '#general active dsc1',
    '#general done dsc1',
    '#general active dsc2',
    '#general done dsc2',
  ]);
});

// ------------------------------------------------------------ inbound helpers

test('typingTag accepts only the three statuses', () => {
  assert.equal(typingTag({ '+typing': 'active' }), 'active');
  assert.equal(typingTag({ '+typing': 'paused' }), 'paused');
  assert.equal(typingTag({ '+typing': 'done' }), 'done');
  assert.equal(typingTag({ '+typing': 'bogus' }), null);
  assert.equal(typingTag({ typing: 'active' }), null);
  assert.equal(typingTag({}), null);
  assert.equal(typingTag(null), null);
  assert.equal(typingKey('#a'), '#a');
  assert.equal(typingKey('#a', 'm1'), '#a\u0000m1');
});

test('typers: active, expiry after 7s, refresh, paused and done', () => {
  const ty = createTypers();
  const t0 = 1_000_000;
  assert.equal(applyTyping(ty, { convKey: '#a', nick: 'Bob', status: 'active', now: t0 }), true);
  assert.deepEqual(typersFor(ty, '#a', null, t0), ['Bob']);
  assert.equal(nextTypingExpiry(ty), t0 + TYPING_EXPIRY_MS);
  assert.deepEqual(typersFor(ty, '#a', null, t0 + TYPING_EXPIRY_MS - 1), ['Bob']);
  assert.deepEqual(typersFor(ty, '#a', null, t0 + TYPING_EXPIRY_MS), [], 'expired at 7s');

  // Bob's stale entry restarts; order is by when each started typing.
  applyTyping(ty, { convKey: '#a', nick: 'carol', status: 'active', now: t0 + 1000 });
  applyTyping(ty, { convKey: '#a', nick: 'bob', status: 'active', now: t0 + 7500 });
  assert.deepEqual(typersFor(ty, '#a', null, t0 + 7999), ['carol', 'bob']);
  // A refresh inside the window keeps the original start.
  applyTyping(ty, { convKey: '#a', nick: 'carol', status: 'active', now: t0 + 7999 });
  assert.deepEqual(typersFor(ty, '#a', null, t0 + 7999), ['carol', 'bob']);
  assert.deepEqual(typersFor(ty, '#a', null, t0 + 14_400), ['carol', 'bob']);
  assert.equal(pruneTypers(ty, t0 + 14_600), true, 'bob expired (7s after t0+7500)');
  assert.deepEqual(typersFor(ty, '#a', null, t0 + 14_600), ['carol']);
  assert.equal(pruneTypers(ty, t0 + 14_600), false);

  assert.equal(applyTyping(ty, { convKey: '#a', nick: 'CAROL', status: 'paused', now: t0 }), true);
  assert.deepEqual(typersFor(ty, '#a'), []);
  assert.equal(ty.size, 0, 'empty groups are dropped');
  assert.equal(nextTypingExpiry(ty), null);
  assert.equal(applyTyping(ty, { convKey: '#a', nick: 'bob', status: 'done', now: t0 }), false, 'nothing to drop');

  applyTyping(ty, { convKey: '#a', nick: 'dan', status: 'active', now: t0 });
  applyTyping(ty, { convKey: '#a', nick: 'eve', status: 'active', now: t0 });
  assert.equal(applyTyping(ty, { convKey: '#a', nick: 'dan', status: 'done', now: t0 }), true);
  assert.equal(applyTyping(ty, { convKey: '#a', nick: 'zed', status: 'done', now: t0 }), false);
  assert.deepEqual(typersFor(ty, '#a'), ['eve']);
  assert.equal(pruneTypers(ty, t0 + TYPING_EXPIRY_MS), true);
  assert.equal(ty.size, 0);

  // Bad input is ignored.
  assert.equal(applyTyping(ty, { convKey: '', nick: 'x', status: 'active', now: 0 }), false);
  assert.equal(applyTyping(ty, { convKey: '#a', nick: '', status: 'active', now: 0 }), false);
  assert.equal(applyTyping(ty, { convKey: '#a', nick: 'x', status: 'typing', now: 0 }), false);
  assert.deepEqual(typersFor(ty, null), []);
});

test('typers: thread roots are tracked apart from the conversation', () => {
  const ty = createTypers();
  applyTyping(ty, { convKey: '#a', root: 'dsc1', nick: 'bob', status: 'active', now: 0 });
  applyTyping(ty, { convKey: '#a', nick: 'carol', status: 'active', now: 0 });
  applyTyping(ty, { convKey: '#ab', nick: 'dan', status: 'active', now: 0 });
  assert.deepEqual(typersFor(ty, '#a', null, 0), ['carol']);
  assert.deepEqual(typersFor(ty, '#a', 'dsc1', 0), ['bob']);
  assert.deepEqual(typersFor(ty, '#a', 'dsc2', 0), []);

  // Clearing within a conversation covers its threads but not look-alike keys.
  assert.equal(clearTyper(ty, 'BOB', '#a'), true);
  assert.deepEqual(typersFor(ty, '#a', 'dsc1', 0), []);
  assert.equal(clearTyper(ty, 'dan', '#a'), false);
  assert.deepEqual(typersFor(ty, '#ab', null, 0), ['dan']);
  assert.equal(clearTyper(ty, 'dan'), true, 'everywhere');
  assert.equal(clearTyper(ty, ''), false);
  assert.deepEqual([...ty.keys()], ['#a']);
});

test('status text: one, two, several', () => {
  assert.equal(typingText([]), '');
  assert.equal(typingText(null), '');
  assert.equal(typingText(['alice']), 'alice is typing...');
  assert.equal(typingText(['alice', 'bob']), 'alice and bob are typing...');
  assert.equal(typingText(['alice', 'bob', 'carol']), 'Several people are typing...');
  assert.equal(typingText(['a', 'b', 'c', 'd', 'e']), 'Several people are typing...');
});

// ------------------------------------------------------------ reducer

test('reducer: typing actions, ignore self, cleared by message, quit, disconnect', () => {
  const s = createState();
  reduce(s, { type: 'signedIn', nick: 'alice', account: 'alice' });
  reduce(s, { type: 'join', channel: '#general', nick: 'alice' });
  reduce(s, { type: 'message', target: '#general', convType: 'channel', msgid: 'dsc1', author: 'bob', text: 'root', time: 0 });
  reduce(s, { type: 'message', target: '#general', convType: 'channel', msgid: 'dsc2', author: 'bob', text: 'r', time: 1, replyTo: 'dsc1' });

  const self = { type: 'typing', target: '#general', nick: 'ALICE', status: 'active', now: 0 };
  reduce(s, self);
  assert.equal(self.result, undefined);
  assert.equal(s.typing.size, 0, 'own typing (another session) is ignored');

  reduce(s, { type: 'typing', target: '#General', nick: 'bob', status: 'active', now: 0 });
  // A reply-to-a-reply resolves to its thread root.
  reduce(s, { type: 'typing', target: '#general', root: 'dsc2', nick: 'carol', status: 'active', now: 0 });
  // Unknown conversation still tracks (a DM before its first message).
  reduce(s, { type: 'typing', target: 'Dan', nick: 'Dan', status: 'active', now: 0 });
  reduce(s, { type: 'typing', target: 'erin', root: 'x1', nick: 'erin', status: 'active', now: 0 });
  assert.deepEqual(typersFor(s.typing, '#general', null, 0), ['bob']);
  assert.deepEqual(typersFor(s.typing, '#general', 'dsc1', 0), ['carol']);
  assert.deepEqual(typersFor(s.typing, 'dan', null, 0), ['Dan']);
  assert.deepEqual(typersFor(s.typing, 'erin', 'x1', 0), ['erin']);

  const prune = { type: 'typingPrune', now: TYPING_EXPIRY_MS - 1 };
  reduce(s, prune);
  assert.equal(prune.result, false);

  // Posting a message ends the poster's typing in that conversation.
  reduce(s, { type: 'message', target: '#general', convType: 'channel', msgid: 'dsc3', author: 'bob', text: 'hi', time: 2 });
  reduce(s, { type: 'message', target: '#general', convType: 'channel', msgid: 'dsc4', author: 'carol', text: 'r2', time: 3, replyTo: 'dsc1' });
  assert.deepEqual(typersFor(s.typing, '#general', null, 0), []);
  assert.deepEqual(typersFor(s.typing, '#general', 'dsc1', 0), []);

  reduce(s, { type: 'quit', nick: 'dan' });
  assert.deepEqual(typersFor(s.typing, 'dan', null, 0), []);

  reduce(s, { type: 'connection', status: 'ready' });
  assert.equal(s.typing.size, 1, 'ready keeps typers');
  reduce(s, { type: 'connection', status: 'reconnecting' });
  assert.equal(s.typing.size, 0, 'a dropped connection clears typers');

  reduce(s, { type: 'typing', target: '#general', nick: 'bob', status: 'active', now: 0 });
  const p2 = { type: 'typingPrune', now: TYPING_EXPIRY_MS };
  reduce(s, p2);
  assert.equal(p2.result, true);
  assert.equal(s.typing.size, 0);
});
