import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPacer, DEFAULT_LIMIT, DEFAULT_WINDOW_MS } from '../public/js/core/pacer.js';
import { createFakeClock } from './helpers/fakes.mjs';

function setup(opts = {}) {
  const clock = createFakeClock(0);
  const out = [];
  const pacer = createPacer({ send: (l) => out.push([clock.now(), l]), ...clock, ...opts });
  return { clock, out, pacer };
}

test('defaults stay below the ircd flood limit (30 per 10s)', () => {
  assert.ok(DEFAULT_LIMIT < 30);
  assert.equal(DEFAULT_WINDOW_MS, 10_000);
});

test('sends immediately under the limit', () => {
  const { out, pacer } = setup({ limit: 3, windowMs: 1000 });
  pacer.enqueue('a');
  pacer.enqueue('b');
  assert.deepEqual(out.map((x) => x[1]), ['a', 'b']);
  assert.equal(pacer.pending(), 0);
});

test('queues beyond the limit and drains as the window slides', () => {
  const { clock, out, pacer } = setup({ limit: 3, windowMs: 1000 });
  for (const l of ['1', '2', '3', '4', '5', '6', '7']) pacer.enqueue(l);
  assert.equal(out.length, 3);
  assert.equal(pacer.pending(), 4);
  clock.advance(999);
  assert.equal(out.length, 3);
  clock.advance(1);
  assert.equal(out.length, 6);
  clock.advance(1000);
  assert.equal(out.length, 7);
  assert.deepEqual(out.map((x) => x[1]), ['1', '2', '3', '4', '5', '6', '7']);
});

test('never exceeds the limit in any window', () => {
  const { clock, out, pacer } = setup({ limit: 24, windowMs: 10_000 });
  for (let i = 0; i < 100; i++) {
    pacer.enqueue(`L${i}`);
    if (i % 7 === 0) clock.advance(333);
  }
  clock.advance(60_000);
  assert.equal(out.length, 100);
  for (let i = 0; i < out.length; i++) {
    const inWindow = out.filter(([t]) => t >= out[i][0] && t < out[i][0] + 10_000).length;
    assert.ok(inWindow <= 24, `window at ${out[i][0]} has ${inWindow}`);
  }
});

test('urgent lines jump the queue', () => {
  const { clock, out, pacer } = setup({ limit: 1, windowMs: 1000 });
  pacer.enqueue('a');
  pacer.enqueue('b');
  pacer.enqueueUrgent('PONG :x');
  clock.advance(1000);
  clock.advance(1000);
  assert.deepEqual(out.map((x) => x[1]), ['a', 'PONG :x', 'b']);
});

test('clear drops queued lines; reset also forgets history', () => {
  const { clock, out, pacer } = setup({ limit: 1, windowMs: 1000 });
  pacer.enqueue('a');
  pacer.enqueue('b');
  pacer.clear();
  clock.advance(5000);
  assert.deepEqual(out.map((x) => x[1]), ['a']);
  pacer.enqueue('c');
  pacer.reset();
  pacer.enqueue('d');
  assert.deepEqual(out.map((x) => x[1]), ['a', 'c', 'd']);
});

test('re-entrant enqueue from send keeps order', () => {
  const clock = createFakeClock(0);
  const out = [];
  let pacer;
  pacer = createPacer({
    send: (l) => {
      out.push(l);
      if (l === 'a') pacer.enqueue('reply');
    },
    ...clock,
    limit: 10,
    windowMs: 1000,
  });
  pacer.enqueue('a');
  pacer.enqueue('b');
  assert.deepEqual(out, ['a', 'reply', 'b']);
});

test('rejects a non-positive limit', () => {
  assert.throws(() => createPacer({ send() {}, limit: 0 }));
});

test('background lines wait behind user traffic and leave headroom', () => {
  const { clock, out, pacer } = setup({ limit: 6, windowMs: 1000 });
  for (const l of ['b1', 'b2', 'b3', 'b4', 'b5', 'b6']) pacer.enqueueBackground(l);
  assert.equal(out.length, 4);
  assert.equal(pacer.pending(), 2);
  assert.equal(pacer.pendingForeground(), 0);
  pacer.enqueue('msg');
  pacer.enqueueUrgent('PONG');
  assert.deepEqual(out.slice(4).map((x) => x[1]), ['msg', 'PONG']);
  pacer.enqueue('next');
  assert.equal(pacer.pendingForeground(), 1);
  clock.advance(1000);
  assert.deepEqual(out.slice(6).map((x) => x[1]), ['next', 'b5', 'b6']);
  assert.equal(pacer.pending(), 0);
});
