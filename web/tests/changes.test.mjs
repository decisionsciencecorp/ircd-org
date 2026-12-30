// core/changes.js: hint grouping, the per-topic rerunner, and the long-poll
// loop (cursor, backoff, reset, 404 fallback, pause, stop).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  allChanges,
  CHANGES_MIN_GAP_MS,
  CHANGES_RETRY_MS,
  CHANGES_WAIT_S,
  createChangeFeed,
  createRerunner,
  groupChanges,
  mergeConvs,
  newClientId,
  TOPICS,
  touches,
} from '../public/js/core/changes.js';
import { createFakeClock } from './helpers/fakes.mjs';
import { flush } from './helpers/fake-sidecar.mjs';

test('client ids are 16 of [a-z0-9], random by default', () => {
  assert.equal(newClientId(() => 0), 'a'.repeat(16));
  assert.equal(newClientId(() => 0.9999999), '9'.repeat(16));
  const a = newClientId();
  assert.match(a, /^[a-z0-9]{16}$/);
  assert.notEqual(a, newClientId());
  const saved = globalThis.crypto;
  try {
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
    assert.match(newClientId(), /^[a-z0-9]{16}$/, 'Math.random fallback');
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: saved, configurable: true });
  }
});

test('groupChanges keeps known topics and their conversations', () => {
  const g = groupChanges([
    { topic: 'pins', conv: '#lab' },
    { topic: 'pins', conv: '@bob' },
    { topic: 'pins', conv: '#lab' },
    { topic: 'profiles' },
    { topic: 'bookmarks', conv: '#a' },
    { topic: 'bookmarks' },
    { topic: 'bookmarks', conv: '#b' },
    { topic: 'nope' },
    { topic: 7 },
    null,
    { topic: 'drafts', conv: '' },
  ]);
  assert.deepEqual([...g.keys()], ['pins', 'profiles', 'bookmarks', 'drafts']);
  assert.deepEqual([...g.get('pins')], ['#lab', '@bob']);
  assert.equal(g.get('profiles'), null, 'no conv: any');
  assert.equal(g.get('bookmarks'), null, 'a hint without conv widens to any');
  assert.equal(g.get('drafts'), null);
  assert.equal(groupChanges(null).size, 0);
  assert.equal(groupChanges('x').size, 0);
  const all = allChanges();
  assert.deepEqual([...all.keys()], [...TOPICS]);
  assert.ok([...all.values()].every((v) => v === null));
  assert.equal(TOPICS.length, 22);
  assert.ok(TOPICS.includes('e2ee-keys') && TOPICS.includes('e2ee-links'));
  assert.ok(TOPICS.includes('channel-rename'));
  assert.ok(TOPICS.includes('previews'));
});

test('mergeConvs and touches', () => {
  assert.equal(mergeConvs(undefined, null), null);
  const s = mergeConvs(undefined, new Set(['#a']));
  assert.deepEqual([...s], ['#a']);
  assert.equal(mergeConvs(new Set(['#a']), null), null);
  assert.equal(mergeConvs(null, new Set(['#a'])), null);
  assert.deepEqual([...mergeConvs(new Set(['#a']), new Set(['#b', '#a']))], ['#a', '#b']);
  const keyOf = (l) => l.toLowerCase();
  assert.equal(touches(null, '#a', keyOf), true);
  assert.equal(touches(undefined, '#a', keyOf), true);
  assert.equal(touches(new Set(['#A']), '#a', keyOf), true);
  assert.equal(touches(new Set(['#b']), '#a', keyOf), false);
});

test('the rerunner runs one at a time and once more for calls meanwhile', async () => {
  const runs = [];
  let release;
  const errors = [];
  const r = createRerunner(
    async (arg) => {
      runs.push(arg === null ? null : arg === undefined ? undefined : [...arg]);
      await new Promise((res) => {
        release = res;
      });
      if (runs.length === 2) throw new Error('boom');
    },
    { onError: (e) => errors.push(e.message) },
  );
  const p1 = r.run(new Set(['#a']));
  assert.equal(r.busy, true);
  const p2 = r.run(new Set(['#b']));
  r.run(new Set(['#c']));
  assert.equal(p1, p2, 'callers share the running promise');
  await flush();
  release();
  await flush();
  assert.deepEqual(runs, [['#a'], ['#b', '#c']], 'one more run, merged');
  release();
  await p1;
  assert.deepEqual(errors, ['boom'], 'errors are reported, never thrown');
  assert.equal(r.busy, false);
  // Without onError a failure is just swallowed.
  const quiet = createRerunner(() => {
    throw new Error('x');
  });
  await quiet.run();
  assert.equal(quiet.busy, false);
});

/** A fake /v1/changes: calls are queued until the test answers them. */
function fakeFeed() {
  const calls = [];
  const fetch = (q) =>
    new Promise((resolve, reject) => {
      const call = { q, resolve, reject };
      calls.push(call);
      q.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { status: 0 })));
    });
  return {
    calls,
    fetch,
    last: () => calls[calls.length - 1],
    async answer(data) {
      calls[calls.length - 1].resolve(data);
      await flush();
    },
    async fail(status) {
      calls[calls.length - 1].reject(Object.assign(new Error('x'), { status }));
      await flush();
    },
  };
}

function setup(opts = {}) {
  const clock = createFakeClock();
  const f = fakeFeed();
  const got = { changes: [], resets: 0, unsupported: 0, logs: [] };
  const feed = createChangeFeed({
    fetch: f.fetch,
    timers: clock,
    now: clock.now,
    clientId: 'tab1',
    onChanges: (g) => got.changes.push(g),
    onReset: () => {
      got.resets += 1;
    },
    onUnsupported: () => {
      got.unsupported += 1;
    },
    log: (...a) => got.logs.push(a),
    ...opts,
  });
  return { clock, f, got, feed };
}

test('prime takes the cursor, then the poll long-polls from it and delivers hints', async () => {
  const { clock, f, got, feed } = setup();
  const primed = feed.prime();
  assert.deepEqual(f.last().q.wait, 0);
  assert.equal(f.last().q.since, undefined);
  assert.equal(f.last().q.client, 'tab1');
  assert.ok(f.last().q.signal, 'abortable');
  await f.answer({ cursor: 'b-1', changes: [] });
  assert.equal(await primed, true);
  assert.equal(feed.cursor, 'b-1');
  assert.equal(feed.clientId, 'tab1');

  feed.start();
  assert.equal(feed.running, true);
  assert.deepEqual({ since: f.last().q.since, wait: f.last().q.wait }, { since: 'b-1', wait: CHANGES_WAIT_S });
  assert.equal(await feed.prime(), true, 'a running feed keeps its cursor');
  assert.equal(f.calls.length, 2);
  feed.start(); // no-op while running
  assert.equal(f.calls.length, 2);

  clock.advance(5_000); // the long poll took a while
  await f.answer({ cursor: 'b-3', changes: [{ topic: 'pins', conv: '#lab' }, { topic: 'profiles' }] });
  assert.equal(got.changes.length, 1);
  assert.deepEqual([...got.changes[0].get('pins')], ['#lab']);
  assert.equal(feed.cursor, 'b-3');
  clock.advance(0);
  await flush();
  assert.equal(f.calls.length, 3, 'the next poll starts at once');
  assert.equal(f.last().q.since, 'b-3');

  // A timed-out poll (nothing new after a long wait): straight back.
  clock.advance(25_000);
  await f.answer({ cursor: 'b-3', changes: [] });
  clock.advance(0);
  await flush();
  assert.equal(f.calls.length, 4);

  // Unknown topics only: nothing delivered.
  clock.advance(2_000);
  await f.answer({ cursor: 'b-4', changes: [{ topic: 'later' }] });
  assert.equal(got.changes.length, 1);
  clock.advance(0);
  await flush();

  // Reset: refetch everything.
  await f.answer({ cursor: 'c-0', reset: true });
  assert.equal(got.resets, 1);
  assert.equal(feed.cursor, 'c-0');
});

test('an empty answer that comes back early waits before the next poll', async () => {
  const { clock, f, feed } = setup();
  feed.start();
  // No cursor yet: the first poll asks without `since` and goes on at once.
  assert.equal(f.last().q.since, undefined);
  assert.equal(f.last().q.wait, 0);
  await f.answer({ cursor: 'b-0', changes: [] });
  clock.advance(0);
  await flush();
  assert.equal(f.calls.length, 2);
  await f.answer({ cursor: 'b-0', changes: [] }); // instantly: a proxy ignoring `wait`
  clock.advance(CHANGES_MIN_GAP_MS - 1);
  await flush();
  assert.equal(f.calls.length, 2, 'no spin');
  clock.advance(1);
  await flush();
  assert.equal(f.calls.length, 3);
});

test('errors back off; a 404 stops the feed for the session; garbage is an error', async () => {
  const { clock, f, got, feed } = setup();
  feed.start();
  await f.answer({ cursor: 'b-0', changes: [] });
  clock.advance(0);
  await flush();
  await f.fail(0);
  assert.equal(f.calls.length, 2);
  clock.advance(CHANGES_RETRY_MS[0] - 1);
  await flush();
  assert.equal(f.calls.length, 2);
  clock.advance(1);
  await flush();
  assert.equal(f.calls.length, 3);
  await f.fail(502);
  clock.advance(CHANGES_RETRY_MS[1]);
  await flush();
  assert.equal(f.calls.length, 4);
  await f.answer({ nope: true });
  clock.advance(CHANGES_RETRY_MS[2]);
  await flush();
  assert.equal(f.calls.length, 5);
  assert.ok(got.logs.some((l) => String(l[0]).includes('unexpected')));
  // Backoff caps at the last step.
  for (let i = 0; i < CHANGES_RETRY_MS.length + 2; i++) {
    await f.fail(429);
    clock.advance(CHANGES_RETRY_MS[CHANGES_RETRY_MS.length - 1]);
    await flush();
  }
  // Success resets the backoff.
  await f.answer({ cursor: 'b-1', changes: [] });
  clock.advance(CHANGES_MIN_GAP_MS);
  await flush();
  await f.fail(0);
  const n = f.calls.length;
  clock.advance(CHANGES_RETRY_MS[0]);
  await flush();
  assert.equal(f.calls.length, n + 1);

  await f.fail(404);
  assert.equal(got.unsupported, 1);
  assert.equal(feed.supported, false);
  assert.equal(feed.running, false);
  clock.advance(60_000);
  await flush();
  assert.equal(f.calls.length, n + 1, 'no more polls');
  feed.start();
  assert.equal(await feed.prime(), false);
  assert.equal(f.calls.length, n + 1);
  // Sign-out clears it; the next session tries again.
  feed.stop();
  assert.equal(feed.supported, true);
  assert.equal(feed.cursor, null);
});

test('prime: 404, network errors, and odd answers', async () => {
  let t = setup();
  let p = t.feed.prime();
  await t.f.fail(404);
  assert.equal(await p, false);
  assert.equal(t.got.unsupported, 1);

  t = setup();
  p = t.feed.prime();
  await t.f.fail(0);
  assert.equal(await p, false);
  assert.equal(t.feed.supported, true);
  assert.ok(t.got.logs.some((l) => String(l[0]).includes('prime')));

  t = setup();
  p = t.feed.prime();
  await t.f.answer({ cursor: '' });
  assert.equal(await p, false);
  assert.equal(t.feed.cursor, null);

  // Stopped meanwhile: the late answer is dropped (either way).
  t = setup();
  p = t.feed.prime();
  t.feed.stop();
  assert.equal(await p, false);
  t = setup();
  p = t.feed.prime();
  const late = t.f.last();
  t.feed.stop();
  late.resolve({ cursor: 'b-9' });
  assert.equal(await p, false);
  assert.equal(t.feed.cursor, null);
});

test('pause closes the poll and resumes from the same cursor; stop aborts and forgets', async () => {
  const { clock, f, got, feed } = setup();
  feed.setPaused(true);
  feed.setPaused(true); // unchanged: nothing happens
  feed.start();
  assert.equal(f.calls.length, 0, 'hidden: no poll yet');
  assert.equal(feed.paused, true);
  feed.setPaused(false);
  assert.equal(f.calls.length, 1);
  await f.answer({ cursor: 'b-2', changes: [] });
  clock.advance(0);
  await flush();
  const open = f.last();
  feed.setPaused(true);
  assert.equal(open.q.signal.aborted, true, 'the waiting request is aborted');
  await flush();
  clock.advance(60_000);
  await flush();
  assert.equal(f.calls.length, 2, 'nothing while hidden; the abort is not an error');
  assert.equal(got.logs.length, 0);
  feed.setPaused(false);
  assert.equal(f.calls.length, 3);
  assert.equal(f.last().q.since, 'b-2');

  const waiting = f.last();
  feed.stop();
  assert.equal(waiting.q.signal.aborted, true);
  assert.equal(feed.running, false);
  waiting.resolve({ cursor: 'b-5', changes: [{ topic: 'profiles' }] });
  await flush();
  assert.equal(got.changes.length, 0, 'late answers after stop are dropped');
  assert.equal(feed.cursor, null);
  // A pause change while stopped does not poll.
  feed.setPaused(true);
  feed.setPaused(false);
  assert.equal(f.calls.length, 3);
});

test('callbacks that throw or stop the feed do not break the loop', async () => {
  let feedRef;
  const { clock, f, got, feed } = setup({
    onChanges: () => {
      throw new Error('listener');
    },
    onReset: () => feedRef.stop(),
    onUnsupported: () => {
      throw new Error('unsupported listener');
    },
  });
  feedRef = feed;
  feed.start();
  await f.answer({ cursor: 'b-0', changes: [] });
  clock.advance(0);
  await flush();
  await f.answer({ cursor: 'b-1', changes: [{ topic: 'emoji' }] });
  assert.ok(got.logs.some((l) => String(l[0]).includes('callback')));
  clock.advance(0);
  await flush();
  assert.equal(f.calls.length, 3, 'still polling');
  await f.answer({ cursor: 'b-2', reset: true });
  clock.advance(10_000);
  await flush();
  assert.equal(f.calls.length, 3, 'stopped by its callback: no reschedule');
  feed.start();
  await f.fail(404);
  assert.equal(feed.supported, false);
  assert.equal(got.logs.filter((l) => String(l[0]).includes('callback')).length, 2);
});

test('works without AbortController', async () => {
  const { clock, f, feed } = setup({ AbortController: null });
  feed.start();
  assert.equal(f.last().q.signal, undefined);
  await f.answer({ cursor: 'b-0', changes: [] });
  clock.advance(0);
  await flush();
  feed.stop();
  assert.equal(f.calls.length, 2);
});
