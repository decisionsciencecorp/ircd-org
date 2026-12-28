import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryQueue, HISTORY_PAGE } from '../public/js/core/history.js';
import { parseLine } from '../public/js/core/irc.js';
import { createFakeClock } from './helpers/fakes.mjs';

function setup() {
  const clock = createFakeClock(0);
  const sent = [];
  const results = [];
  const q = createHistoryQueue({
    send: (l) => sent.push(l),
    onResult: (r) => results.push(r),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    timeoutMs: 5000,
  });
  return { clock, sent, results, q };
}

const line = (ref, n) =>
  parseLine(`@batch=${ref};msgid=dsc${n};time=2026-12-28T10:00:0${n}.000Z :bob!b@h PRIVMSG #a :m${n}`);

test('one request at a time; batch lines bound to the active request', () => {
  const { sent, results, q } = setup();
  assert.equal(q.request({ target: '#a' }), true);
  assert.equal(q.request({ target: '#b', kind: 'before', selector: 'msgid=dsc9', limit: 10 }), true);
  assert.deepEqual(sent, [`CHATHISTORY LATEST #a * ${HISTORY_PAGE}`]);
  assert.deepEqual(q.active, { target: '#a', kind: 'latest' });
  assert.equal(q.isLoading('#A'), true);
  assert.equal(q.isLoading('#b', 'before'), true);
  assert.equal(q.isLoading('#c'), false);

  assert.equal(q.capture(line('chathist', 1)), false); // no batch open yet
  assert.equal(q.batchStart('chathist', 'draft/chathistory'), true);
  assert.equal(q.batchStart('other', 'draft/chathistory'), false); // already bound
  assert.equal(q.capture(line('chathist', 1)), true);
  assert.equal(q.capture(line('chathist', 2)), true);
  assert.equal(q.capture(line('zzz', 3)), false);
  assert.equal(q.capture(parseLine(':bob!b@h PRIVMSG #a :live')), false);
  assert.equal(q.batchEnd('zzz'), false);
  assert.equal(q.batchEnd('chathist'), true);

  assert.equal(results.length, 1);
  assert.equal(results[0].target, '#a');
  assert.equal(results[0].ok, true);
  assert.deepEqual(results[0].lines.map((l) => l.params[1]), ['m1', 'm2']);
  assert.deepEqual(sent.slice(1), ['CHATHISTORY BEFORE #b msgid=dsc9 10']);

  q.batchStart('chathist', 'draft/chathistory');
  q.batchEnd('chathist');
  assert.equal(results[1].lines.length, 0);
  assert.equal(q.active, null);
});

test('duplicates are ignored', () => {
  const { sent, q } = setup();
  q.request({ target: '#a' });
  assert.equal(q.request({ target: '#A' }), false);
  q.request({ target: '#a', kind: 'before', selector: 'msgid=dsc1' });
  assert.equal(q.request({ target: '#a', kind: 'before', selector: 'msgid=dsc1' }), false);
  assert.equal(sent.length, 1);
});

test('non-history batches are not captured', () => {
  const { q } = setup();
  q.request({ target: '#a' });
  assert.equal(q.batchStart('n1', 'netsplit'), false);
  assert.equal(q.batchEnd('n1'), false);
  assert.equal(q.batchStart('h1', 'chathistory'), true);
});

test('error before the batch fails the active request', () => {
  const { results, q, sent } = setup();
  q.request({ target: '#a' });
  q.request({ target: '#b' });
  assert.equal(q.error('#other', 'x'), false);
  assert.equal(q.error('#a', 'not on channel'), true);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].error, 'not on channel');
  assert.equal(sent[1], 'CHATHISTORY LATEST #b * 50');
  q.batchStart('c', 'draft/chathistory');
  assert.equal(q.error(null, 'late'), false); // batch already running
  q.batchEnd('c');
  assert.equal(q.error(null, 'idle'), false);
});

test('timeout fails the request and moves on', () => {
  const { clock, results, q, sent } = setup();
  q.request({ target: '#a' });
  q.request({ target: '#b' });
  clock.advance(4999);
  assert.equal(results.length, 0);
  clock.advance(1);
  assert.equal(results[0].error, 'timeout');
  assert.equal(sent.length, 2);
});

test('reset drops everything and cancels the timer', () => {
  const { clock, results, q } = setup();
  q.request({ target: '#a' });
  q.request({ target: '#b' });
  q.reset();
  assert.equal(q.active, null);
  clock.advance(10_000);
  assert.equal(results.length, 0);
  assert.equal(clock.pending(), 0);
});

test('bad requests throw', () => {
  const { q } = setup();
  assert.throws(() => q.request({ target: '#a', kind: 'around', selector: 'x' }));
  assert.throws(() => q.request({ target: '#a', kind: 'before' }));
});
