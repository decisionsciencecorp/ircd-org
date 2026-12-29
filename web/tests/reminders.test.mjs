// Reminders: presets, the /remind parser, item helpers, and the store
// against the fake sidecar.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import {
  createReminders,
  LIST_RETRY_MS,
  MAX_AHEAD_MS,
  MAX_TEXT,
  MAX_WAKE_MS,
  noticeText,
  normalizeReminder,
  parseRemind,
  REMIND_USAGE,
  reminderErrorText,
  reminderLabel,
  reminderNotification,
  reminderWhen,
  remindPresets,
  validateDueAt,
  WAKE_SLACK_MS,
} from '../public/js/core/reminders.js';
import { createFakeClock } from './helpers/fakes.mjs';
import { createFakeSidecar, flush } from './helpers/fake-sidecar.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo, d, h, mi, 0, 0).getTime();

function setup({ on = true, who = 'alice' } = {}) {
  const clock = createFakeClock(local(2026, 11, 29, 12, 0)); // Tuesday 29 Dec 2026, 12:00 local
  const sc = createFakeSidecar();
  sc.remindersOn = on;
  sc.now = clock.now;
  const api = createApi({ baseUrl: '/api/', fetch: sc.fetch, setTimeout: clock.setTimeout });
  api.setCredentials(who, 'pw');
  const due = [];
  const changes = [];
  const store = createReminders({
    api,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onChange: () => changes.push(store.rev),
    onDue: (items) => due.push(items.map((it) => it.id)),
  });
  return { clock, sc, api, store, due, changes };
}

// ---------------------------------------------------------------- time helpers

test('presets: 20 minutes, 1 and 3 hours, tomorrow and next Monday at 9:00', () => {
  const now = local(2026, 11, 29, 12, 0, 0) + 1234; // a Tuesday
  const p = remindPresets(now);
  assert.deepEqual(p.map((x) => x.id), ['20m', '1h', '3h', 'tomorrow', 'monday']);
  assert.equal(p[0].at, Math.ceil((now + 20 * MIN) / 1000) * 1000);
  assert.equal(p[1].at % 1000, 0);
  assert.ok(p[2].at - now >= 3 * HOUR);
  assert.equal(p[3].at, local(2026, 11, 30, 9));
  assert.equal(p[4].at, local(2027, 0, 4, 9));
  assert.match(p[3].label, /^Tomorrow at /);
  assert.match(p[4].label, /^Next Monday at /);
  // On a Monday, next Monday is a week away.
  assert.equal(remindPresets(local(2027, 0, 4, 8))[4].at, local(2027, 0, 11, 9));
  // On a Sunday, it is tomorrow.
  assert.equal(remindPresets(local(2027, 0, 3, 8))[4].at, local(2027, 0, 4, 9));
});

test('validateDueAt', () => {
  const now = 1_000_000;
  assert.equal(validateDueAt(NaN, now), 'Pick a date and time.');
  assert.equal(validateDueAt('x', now), 'Pick a date and time.');
  assert.equal(validateDueAt(now, now), 'Pick a time in the future.');
  assert.equal(validateDueAt(now + 30_000, now, { minLead: MIN }), 'Pick a time at least a minute from now.');
  assert.equal(validateDueAt(now + 2 * MIN, now, { minLead: MIN }), null);
  assert.equal(validateDueAt(now + 5000, now), null);
  assert.equal(validateDueAt(now + MAX_AHEAD_MS + 1, now), 'Pick a time within the next year.');
});

test('parseRemind: in, at, tomorrow', () => {
  const now = local(2026, 11, 29, 12, 0);
  assert.deepEqual(parseRemind('me to call Bob in 20 minutes', now), { ok: true, text: 'call Bob', at: now + 20 * MIN });
  assert.deepEqual(parseRemind('me stretch in 2h', now), { ok: true, text: 'stretch', at: now + 2 * HOUR });
  assert.equal(parseRemind('me x in 30 seconds', now).at, now + 30_000);
  assert.equal(parseRemind('me x in 1 day', now).at, now + 24 * HOUR);
  assert.equal(parseRemind('me x in 1 week', now).at, now + 7 * 24 * HOUR);
  assert.equal(parseRemind('ME x in 5 mins', now).at, now + 5 * MIN);
  assert.deepEqual(parseRemind('me review the PR at 15:00', now), { ok: true, text: 'review the PR', at: local(2026, 11, 29, 15) });
  assert.equal(parseRemind('me x at 3pm', now).at, local(2026, 11, 29, 15));
  assert.equal(parseRemind('me x at 3:30 pm', now).at, local(2026, 11, 29, 15, 30));
  assert.equal(parseRemind('me x at 12am', now).at, local(2026, 11, 30, 0));
  assert.equal(parseRemind('me x at 12pm', now).at, local(2026, 11, 30, 12)); // 12:00 has passed -> tomorrow
  assert.equal(parseRemind('me x at 9', now).at, local(2026, 11, 30, 9)); // passed today -> tomorrow
  assert.equal(parseRemind('me x at 9.15', now).at, local(2026, 11, 30, 9, 15));
  assert.equal(parseRemind('me x tomorrow at 8:00', now).at, local(2026, 11, 30, 8));
  assert.equal(parseRemind('me x today at 18:00', now).at, local(2026, 11, 29, 18));
  assert.deepEqual(parseRemind('me water the plants tomorrow', now), { ok: true, text: 'water the plants', at: local(2026, 11, 30, 9) });
});

test('parseRemind: problems', () => {
  const now = local(2026, 11, 29, 12, 0);
  for (const bad of ['', null, undefined, 'you x in 5 minutes', 'me x', 'me x in 5 parsecs', 'me x at 25:00', 'me x at 13pm', 'me x at 0am', 'me x at 10:75', 'me x next week']) {
    assert.deepEqual(parseRemind(bad, now), { ok: false, error: REMIND_USAGE }, String(bad));
  }
  assert.match(parseRemind('me in 5 minutes', now).error, /^Say what to remind you about/);
  assert.match(parseRemind('me to tomorrow', now).error, /^Say what/);
  assert.match(parseRemind(`me ${'a'.repeat(MAX_TEXT + 1)} in 5 minutes`, now).error, /at most 1000/);
  assert.equal(parseRemind('me x today at 9:00', now).error, 'Pick a time in the future.');
  assert.equal(parseRemind('me x in 9999 weeks', now).error, 'Pick a time within the next year.');
});

test('reminderErrorText', () => {
  const err = (status, message) => Object.assign(new Error(message), { status });
  assert.equal(reminderErrorText(err(404, 'unknown message')), 'That message is no longer available.');
  assert.equal(reminderErrorText(err(404, 'unknown reminder')), 'That reminder no longer exists.');
  assert.match(reminderErrorText(err(409, 'too many')), /200 open reminders/);
  assert.match(reminderErrorText(err(400, 'due_at must be in the future')), /Pick a time/);
  assert.equal(typeof reminderErrorText(err(400, 'text is too long')), 'string');
  assert.equal(typeof reminderErrorText(null), 'string');
});

// ---------------------------------------------------------------- items

test('normalizeReminder, labels, notices, notifications', () => {
  const base = {
    id: 7,
    text: '',
    due_at: '2026-12-29T15:00:00Z',
    state: 'pending',
    msgid: 'm1',
    conv: '#ops',
    message: { msgid: 'm1', from: 'bob', text: 'deploy\nat five', ts: '2026-12-29T11:00:00Z', reply_to: 'root1' },
    message_gone: false,
    held: false,
    fired_at: null,
    completed_at: null,
  };
  const it = normalizeReminder(base);
  assert.equal(it.dueAt, Date.parse('2026-12-29T15:00:00Z'));
  assert.deepEqual(it.message, { from: 'bob', text: 'deploy\nat five', time: Date.parse('2026-12-29T11:00:00Z'), replyTo: 'root1' });
  assert.equal(reminderLabel(it), 'bob: deploy at five');
  assert.equal(noticeText(it), 'Reminder: bob: deploy at five');
  assert.deepEqual(reminderNotification(it), {
    title: 'Reminder',
    body: 'bob: deploy at five',
    tag: 'reminder:7',
    target: { conv: '#ops', msgid: 'm1', root: 'root1' },
  });
  const now = Date.parse('2026-12-29T12:00:00Z');
  assert.match(reminderWhen(it, now), /^Due /);
  assert.equal(reminderWhen({ ...it, state: 'due' }, now), 'Due now');
  assert.equal(reminderWhen({ ...it, state: 'done' }, now), 'Done');
  assert.match(reminderWhen({ ...it, held: true }, now), /waiting/);
  assert.equal(reminderWhen({ ...it, dueAt: null }, now), 'Pending');

  // Gone: content dropped; no link.
  const gone = normalizeReminder({ ...base, message: null, message_gone: true, conv: null, msgid: null, state: 'weird', due_at: 'nope' });
  assert.equal(gone.state, 'pending');
  assert.equal(gone.dueAt, null);
  assert.equal(gone.msgid, null);
  assert.equal(reminderLabel(gone), 'A message that is no longer available');
  assert.equal(reminderNotification(gone).target, null);
  assert.equal(reminderLabel({ ...gone, gone: false }), 'Reminder');
  assert.equal(reminderLabel({ ...it, text: 'Call\u0007 Bob' }), 'Call Bob');
  assert.equal(reminderLabel({ ...it, message: { from: '', text: '' } }), 'A message');
  assert.equal(reminderLabel({ ...it, message: { from: '', text: 'plain' } }), 'plain');
  assert.ok(reminderLabel({ ...it, text: 'x'.repeat(300) }).endsWith('…'));
  const noRoot = normalizeReminder({ ...base, message: { from: 'bob', text: 'hi' }, text: undefined });
  assert.equal(noRoot.message.replyTo, null);
  assert.equal(noRoot.message.time, null);
  assert.equal(noRoot.text, '');
  assert.equal(reminderNotification(noRoot).target.root, null);
  assert.equal(normalizeReminder({ ...base, state: 'done' }).state, 'done');
  const odd = normalizeReminder({ id: 1, message: { from: null, text: null } });
  assert.equal(odd.message.from, '');
});

// ---------------------------------------------------------------- store

test('store: lists, adds, completes, reschedules, deletes', async () => {
  const { sc, store, changes, clock } = setup();
  assert.equal(store.available, null);
  store.ensureLoaded();
  assert.equal(store.loading, true);
  store.ensureLoaded(); // already loading
  await flush();
  assert.equal(store.available, true);
  assert.equal(store.loaded, true);
  assert.equal(store.error, null);
  assert.deepEqual(store.items, []);
  store.ensureLoaded(); // already loaded: no-op

  sc.reminderMessages.set('m1', { conv: '#ops', from: 'bob', text: 'deploy', ts: '2026-12-29T11:00:00Z' });
  const a = await store.add({ msgid: 'm1', at: clock.now() + HOUR });
  assert.equal(a.ok, true);
  assert.equal(a.row.msgid, 'm1');
  const b = await store.add({ text: '  water plants ', at: clock.now() + 20 * MIN });
  assert.equal(b.ok, true);
  assert.equal(sc.reminders[1].text, 'water plants');
  assert.deepEqual(store.items.map((x) => x.id), [b.row.id, a.row.id]); // soonest first
  assert.equal(store.openCount, 2);
  assert.equal(store.dueCount, 0);
  assert.ok(changes.length >= 3);

  const c = await store.complete(b.row.id);
  assert.equal(c.ok, true);
  assert.equal(store.items.at(-1).state, 'done');
  assert.equal(store.openCount, 1);

  const later = clock.now() + 3 * HOUR;
  const r = await store.reschedule(b.row.id, later, { text: ' later ' });
  assert.equal(r.ok, true);
  assert.equal(store.items.find((x) => x.id === b.row.id).state, 'pending');
  assert.equal(sc.reminders.find((x) => x.id === b.row.id).text, 'later');
  assert.equal((await store.reschedule(b.row.id, later)).ok, true);

  const d = await store.remove(a.row.id);
  assert.deepEqual(d, { ok: true, row: null });
  assert.deepEqual(store.items.map((x) => x.id), [b.row.id]);
  assert.equal(sc.reminders.length, 1);
});

test('store: refuses bad input locally and maps server errors', async () => {
  const { sc, store, clock } = setup();
  await store.refresh();
  assert.equal((await store.add({ at: clock.now() + HOUR })).error, 'Write what to be reminded about.');
  assert.match((await store.add({ text: 'x'.repeat(MAX_TEXT + 1), at: clock.now() + HOUR })).error, /at most/);
  assert.equal((await store.add({ text: 'x', at: clock.now() - 1 })).error, 'Pick a time in the future.');
  assert.equal((await store.add({ text: 'x', at: clock.now() + 1000, minLead: MIN })).error, 'Pick a time at least a minute from now.');
  assert.equal((await store.reschedule(1, NaN)).error, 'Pick a date and time.');
  assert.equal((await store.add({ msgid: 'nope', at: clock.now() + HOUR })).error, 'That message is no longer available.');
  // Unknown reminder: error, and the list is fetched again.
  const before = sc.calls?.length;
  const r = await store.complete(999);
  assert.equal(r.error, 'That reminder no longer exists.');
  void before;
  // Cap.
  for (let i = 0; i < 200; i += 1) sc.reminders.push({ id: 1000 + i, account: 'alice', state: 'pending', due_at: new Date(clock.now() + HOUR).toISOString() });
  assert.match((await store.add({ text: 'one more', at: clock.now() + HOUR })).error, /200 open reminders/);
});

test('store: without an api', async () => {
  const store = createReminders();
  assert.equal(store.available, false);
  store.ensureLoaded();
  await store.refresh();
  assert.equal((await store.add({ text: 'x', at: Date.now() + HOUR })).error, 'Reminders need the history service.');
  store.reset();
  assert.equal(store.available, false);
});

test('store: an older sidecar (404) hides reminders', async () => {
  const { store } = setup({ on: false });
  await store.refresh();
  assert.equal(store.available, false);
  assert.equal(store.loaded, true);
  assert.deepEqual(store.items, []);
});

test('store: a failed list keeps the error and retries after a pause', async () => {
  const { sc, store, clock } = setup();
  sc.failNext = 0;
  const real = sc.fetch;
  let fail = true;
  const api = createApi({
    baseUrl: '/api/',
    fetch: (url, init) => (fail ? Promise.resolve(new Response('{"error":"boom"}', { status: 500, headers: { 'content-type': 'application/json' } })) : real(url, init)),
    setTimeout: clock.setTimeout,
  });
  api.setCredentials('alice', 'pw');
  const s = createReminders({ api, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  s.ensureLoaded();
  await flush(40);
  assert.equal(typeof s.error, 'string');
  assert.equal(s.loaded, false);
  fail = false;
  s.ensureLoaded(); // too soon
  assert.equal(s.loading, false);
  clock.advance(LIST_RETRY_MS);
  s.ensureLoaded();
  await flush(40);
  assert.equal(s.loaded, true);
  assert.equal(s.error, null);
  void store;
});

test('store: newly due reminders reach onDue once; the wake timer lists again', async () => {
  const { sc, store, clock, due } = setup();
  sc.reminders.push({
    id: 50,
    account: 'alice',
    text: 'already due',
    due_at: new Date(clock.now() - HOUR).toISOString(),
    state: 'due',
    msgid: null,
    conv: null,
    message: null,
    message_gone: false,
    held: false,
    fired_at: new Date(clock.now() - HOUR).toISOString(),
    completed_at: null,
  });
  await store.refresh();
  assert.deepEqual(due, []); // due at the first list: not "new"
  assert.equal(store.dueCount, 1);

  const a = await store.add({ text: 'soon', at: clock.now() + 5000 });
  assert.equal(a.ok, true);
  // The worker fires it; the store's own timer lists again just after.
  clock.advance(5000);
  sc.fireReminders();
  clock.advance(WAKE_SLACK_MS);
  await flush(40);
  assert.deepEqual(due, [[a.row.id]]);
  assert.equal(store.dueCount, 2);
  assert.equal(store.items[0].state, 'due');

  // Listing again does not repeat it.
  await store.refresh();
  assert.deepEqual(due, [[a.row.id]]);

  // Completing your own due reminder never counts as newly due.
  await store.complete(a.row.id);
  assert.equal(store.dueCount, 1);
  await store.refresh();
  assert.equal(due.length, 1);
});

test('store: held reminders are checked at least every MAX_WAKE_MS; reset stops everything', async () => {
  const { sc, store, clock } = setup();
  sc.reminders.push({
    id: 60,
    account: 'alice',
    text: 'held',
    due_at: new Date(clock.now() - MIN).toISOString(),
    state: 'pending',
    held: true,
    message: null,
  });
  await store.refresh();
  let lists = 0;
  const orig = store.refresh;
  void orig;
  sc.on('GET', '/v1/reminders', () => {
    lists += 1;
    return { reminders: [], due_count: 0, max_open: 200 };
  });
  clock.advance(MAX_WAKE_MS - 1);
  await flush();
  assert.equal(lists, 0);
  clock.advance(1);
  await flush(40);
  assert.equal(lists, 1);
  store.reset();
  assert.equal(store.available, null);
  assert.deepEqual(store.items, []);
  assert.equal(clock.pending(), 0);
});

test('store: a reset during a request drops its result; onDue errors are contained', async () => {
  const { sc, store, clock } = setup();
  const p = store.refresh();
  assert.equal(store.refresh(), p); // shares the request in flight
  store.reset();
  await p;
  assert.equal(store.loaded, false);

  const add = store.add({ text: 'x', at: clock.now() + HOUR });
  store.reset();
  assert.deepEqual(await add, { ok: false, error: 'Signed out.' });

  sc.remindersOn = false;
  const p2 = store.refresh();
  store.reset();
  await p2;
  assert.equal(store.available, null);

  sc.remindersOn = true;
  const s2 = createReminders({
    api: store && createApiFor(sc, clock),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onDue: () => {
      throw new Error('ui bug');
    },
  });
  await s2.refresh();
  sc.reminders.push({ id: 70, account: 'alice', text: 'x', state: 'due', due_at: new Date(clock.now()).toISOString(), message: null });
  await s2.refresh(); // does not throw
  assert.equal(s2.dueCount, 1);

  // A failing list while signed out is dropped too.
  const failing = createReminders({
    api: { reminders: () => Promise.reject(Object.assign(new Error('x'), { status: 500 })) },
    now: clock.now,
  });
  const p3 = failing.refresh();
  failing.reset();
  await p3;
  assert.equal(failing.error, null);
});

function createApiFor(sc, clock) {
  const api = createApi({ baseUrl: '/api/', fetch: sc.fetch, setTimeout: clock.setTimeout });
  api.setCredentials('alice', 'pw');
  return api;
}
