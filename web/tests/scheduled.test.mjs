// Scheduled send: API routes, the Scheduled store, Schedule for later in
// the composer, the schedule picker, and the Scheduled tab actions.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import {
  createScheduled,
  defaultSendAt,
  FOLLOW_MS,
  parseLocalInput,
  scheduleErrorText,
  schedulePresets,
  toLocalInput,
  validateSendAt,
} from '../public/js/core/scheduled.js';
import { createComposer } from '../public/js/ui/composer.js';
import { DRAFTS_TABS, renderDraftsSent, renderScheduledItems } from '../public/js/ui/panels.js';
import { createScheduleDialog } from '../public/js/ui/schedule-dialog.js';
import { createFakeClock } from './helpers/fakes.mjs';
import { createFakeSidecar, flush, settle } from './helpers/fake-sidecar.mjs';
import { installMiniDom } from './helpers/mini-dom.mjs';

let uninstall;
before(() => {
  uninstall = installMiniDom();
});
after(() => uninstall());

const HOUR = 3_600_000;

function setup({ on = true, who = 'alice', pw = 'pw' } = {}) {
  const clock = createFakeClock();
  const sc = createFakeSidecar();
  sc.scheduledOn = on;
  sc.now = clock.now;
  const api = createApi({ baseUrl: '/api/', fetch: sc.fetch, setTimeout: clock.setTimeout });
  api.setCredentials(who, pw);
  const changes = [];
  const sched = createScheduled({
    api,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onChange: () => changes.push(sched.rev),
  });
  return { clock, sc, api, sched, changes };
}

// ---------------------------------------------------------------- time helpers

test('local date-time input round-trips and rejects nonsense', () => {
  const at = new Date(2027, 0, 5, 9, 30).getTime();
  assert.equal(toLocalInput(at), '2027-01-05T09:30');
  assert.equal(parseLocalInput('2027-01-05T09:30'), at);
  assert.equal(parseLocalInput('2027-01-05T09:30:00'), at);
  for (const bad of ['', 'tomorrow', '2027-02-30T09:00', '2027-01-05 09:30', '2027-13-01T00:00', null, undefined]) {
    assert.equal(parseLocalInput(bad), null, String(bad));
  }
});

test('send times must be a minute to a year ahead', () => {
  const now = Date.parse('2026-12-28T12:00:00.000Z');
  assert.match(validateSendAt(null, now), /Pick a date/);
  assert.match(validateSendAt(NaN, now), /Pick a date/);
  assert.match(validateSendAt(now + 30_000, now), /at least a minute/);
  assert.match(validateSendAt(now - HOUR, now), /at least a minute/);
  assert.match(validateSendAt(now + 400 * 24 * HOUR, now), /within the next year/);
  assert.equal(validateSendAt(now + HOUR, now), null);
  assert.equal(defaultSendAt(now) % 60_000, 0);
  assert.ok(defaultSendAt(now) >= now + HOUR);
});

test('presets: in an hour, tomorrow at 9, next Monday at 9', () => {
  // A Wednesday afternoon, local time.
  const wed = new Date(2026, 11, 30, 14, 7).getTime();
  const p = schedulePresets(wed);
  assert.deepEqual(p.map((x) => x.id), ['hour', 'tomorrow', 'monday']);
  assert.equal(p[0].label, 'In 1 hour');
  assert.ok(p[0].at >= wed + HOUR && p[0].at < wed + HOUR + 60_000);
  const tomorrow = new Date(p[1].at);
  assert.deepEqual([tomorrow.getDate(), tomorrow.getHours(), tomorrow.getMinutes()], [31, 9, 0]);
  const monday = new Date(p[2].at);
  assert.deepEqual([monday.getDay(), monday.getHours()], [1, 9]);
  assert.equal(monday.getDate(), 4, 'Monday 4 January');
  for (const x of p) assert.equal(validateSendAt(x.at, wed), null, x.id);
  // On a Sunday, Monday is tomorrow: no duplicate.
  const sun = new Date(2027, 0, 3, 20, 0).getTime();
  assert.deepEqual(schedulePresets(sun).map((x) => x.id), ['hour', 'tomorrow']);
});

test('error text is readable', () => {
  assert.match(scheduleErrorText({ status: 409, message: 'too many scheduled messages (at most 50 pending)' }), /already have 50/);
  assert.match(scheduleErrorText({ status: 409, message: 'this message is being sent right now' }), /being sent/);
  assert.match(scheduleErrorText({ status: 404, message: 'scheduled send is not configured' }), /not set up/);
  assert.match(scheduleErrorText({ status: 404, message: 'unknown or invisible conversation' }), /no longer post/);
  assert.match(scheduleErrorText({ status: 0, message: 'network error' }), /could not be reached/);
});

// ---------------------------------------------------------------- API and store

test('API routes and bodies', async () => {
  const { sc, api, clock } = setup();
  const sendAt = new Date(clock.now() + HOUR).toISOString();
  const row = await api.schedule({ conv: '#general', text: 'hello later', sendAt, replyTo: 'm1' });
  assert.equal(row.status, 'pending');
  const [post] = sc.callsTo('POST', '/v1/scheduled');
  assert.deepEqual(post.body, { conv: '#general', text: 'hello later', send_at: sendAt, reply_to: 'm1' });
  await api.schedule({ conv: '@bob', text: 'dm', sendAt });
  assert.deepEqual(sc.callsTo('POST', '/v1/scheduled')[1].body, { conv: '@bob', text: 'dm', send_at: sendAt }, 'no reply_to key');

  const list = await api.scheduled();
  assert.equal(list.scheduled.length, 2);
  assert.equal((await api.scheduled({ status: 'sent' })).scheduled.length, 0);
  assert.equal(sc.callsTo('GET', '/v1/scheduled').at(-1).query.get('status'), 'sent');

  await api.updateScheduled(row.id, { text: 'v2' });
  await api.updateScheduled(row.id, { sendNow: true });
  const patches = sc.callsTo('PATCH', `/v1/scheduled/${row.id}`);
  assert.deepEqual(patches.map((c) => c.body), [{ text: 'v2' }, { send_now: true }]);
  const canceled = await api.cancelScheduled(row.id);
  assert.equal(canceled.status, 'canceled');
  assert.equal(await api.cancelScheduled(row.id), null, 'a finished row is removed (204)');
});

test("another account cannot see or change a row", async () => {
  const a = setup();
  const sendAt = new Date(a.clock.now() + HOUR).toISOString();
  const row = await a.api.schedule({ conv: '#general', text: 'mine', sendAt });
  // Bob signs in against the same sidecar.
  const bobApi = createApi({ baseUrl: '/api/', fetch: a.sc.fetch, setTimeout: a.clock.setTimeout });
  bobApi.setCredentials('bob', 'pw2');
  assert.deepEqual((await bobApi.scheduled()).scheduled, []);
  await assert.rejects(bobApi.updateScheduled(row.id, { text: 'hijack' }), (e) => e.status === 404);
  await assert.rejects(bobApi.updateScheduled(row.id, { sendNow: true }), (e) => e.status === 404);
  await assert.rejects(bobApi.cancelScheduled(row.id), (e) => e.status === 404);
  const [mine] = (await a.api.scheduled()).scheduled;
  assert.equal(mine.text, 'mine');
  assert.equal(mine.status, 'pending');
});

test('store: unavailable when the sidecar has no scheduled send', async () => {
  const { sched } = setup({ on: false });
  assert.equal(sched.available, null);
  sched.ensureLoaded();
  await flush();
  assert.equal(sched.available, false);
  assert.equal(sched.loaded, true);
  assert.deepEqual(sched.items, []);
  const nothing = createScheduled({ api: null });
  assert.equal(nothing.available, false);
  assert.equal((await nothing.schedule({ conv: '#general', text: 'x', sendAt: Date.now() + HOUR })).ok, false);
});

test('store: schedule, edit, send now, cancel, remove', async () => {
  const { sc, sched, clock, changes } = setup();
  sched.ensureLoaded();
  await flush();
  assert.equal(sched.available, true);

  // Bad times and blank text never reach the sidecar.
  let r = await sched.schedule({ conv: '#general', text: 'soon', sendAt: clock.now() + 10_000 });
  assert.deepEqual([r.ok, /at least a minute/.test(r.error)], [false, true]);
  r = await sched.schedule({ conv: '#general', text: '  ', sendAt: clock.now() + HOUR });
  assert.equal(r.ok, false);
  assert.equal(sc.callsTo('POST', '/v1/scheduled').length, 0);

  const at = clock.now() + 2 * HOUR;
  r = await sched.schedule({ conv: '#general', text: 'standup notes', sendAt: at, replyTo: 'root1' });
  assert.equal(r.ok, true, r.error);
  assert.equal(sc.callsTo('POST', '/v1/scheduled')[0].body.send_at, new Date(at).toISOString());
  const [it] = sched.items;
  assert.deepEqual(
    { conv: it.conv, text: it.text, replyTo: it.replyTo, sendAt: it.sendAt, status: it.status },
    { conv: '#general', text: 'standup notes', replyTo: 'root1', sendAt: at, status: 'pending' },
  );
  assert.equal(sched.pendingCount, 1);
  assert.ok(changes.length >= 2);

  r = await sched.edit(it.id, { text: 'standup notes v2', sendAt: at + HOUR });
  assert.equal(r.ok, true);
  assert.equal(sched.items[0].text, 'standup notes v2');
  assert.equal(sched.items[0].sendAt, at + HOUR);
  r = await sched.edit(it.id, { sendAt: clock.now() - 1 });
  assert.equal(r.ok, false);

  // Send now: the store follows up until the worker's outcome shows.
  r = await sched.sendNow(it.id);
  assert.equal(r.ok, true);
  assert.deepEqual(sc.callsTo('PATCH', `/v1/scheduled/${it.id}`).at(-1).body, { send_now: true });
  assert.equal(sched.items[0].status, 'pending');
  sc.deliverScheduled();
  await settle(clock, FOLLOW_MS);
  assert.equal(sched.items[0].status, 'sent');
  assert.ok(sched.items[0].sentAt);
  const lists = sc.callsTo('GET', '/v1/scheduled').length;
  await settle(clock, FOLLOW_MS * 3);
  assert.equal(sc.callsTo('GET', '/v1/scheduled').length, lists, 'nothing due: no more polling');

  // Cancel keeps the row as canceled; remove drops it.
  r = await sched.schedule({ conv: '#general', text: 'never mind', sendAt: at });
  const id2 = r.row.id;
  r = await sched.cancel(id2);
  assert.equal(r.ok, true);
  assert.equal(sched.items.find((x) => x.id === id2).status, 'canceled');
  assert.equal(sched.pendingCount, 0);
  r = await sched.remove(id2);
  assert.equal(r.ok, true);
  assert.equal(sched.items.some((x) => x.id === id2), false);
  assert.equal(sc.scheduled.some((x) => x.id === id2), false);

  // Sent rows cannot be sent again; the error is readable.
  r = await sched.sendNow(it.id);
  assert.deepEqual([r.ok, r.error], [false, 'That message was already sent or canceled.']);
});

test('store: a failed delivery shows its reason and can be retried', async () => {
  const { sc, sched, clock } = setup();
  sched.ensureLoaded();
  await flush();
  const { row } = await sched.schedule({ conv: '#general', text: 'x', sendAt: clock.now() + HOUR });
  clock.advance(HOUR);
  sc.deliverScheduled({ error: 'You are no longer a member of #general, so it was not sent.' });
  await sched.refresh();
  const it = sched.items[0];
  assert.equal(it.status, 'failed');
  assert.match(it.error, /no longer a member/);
  const r = await sched.edit(row.id, { sendAt: clock.now() + HOUR });
  assert.equal(r.ok, true);
  assert.equal(sched.items[0].status, 'pending');
  assert.equal(sched.items[0].error, null);
});

test('store: the 50-pending cap and reset', async () => {
  const { sc, sched, clock } = setup();
  for (let i = 0; i < 50; i++) {
    sc.scheduled.push({ id: 1000 + i, account: 'alice', conv: '#general', reply_to: null, text: `m${i}`, send_at: new Date(clock.now() + HOUR).toISOString(), status: 'pending', error: null, created_at: '', updated_at: '', sent_at: null, sending: false });
  }
  await sched.refresh();
  assert.equal(sched.pendingCount, 50);
  const r = await sched.schedule({ conv: '#general', text: 'one more', sendAt: clock.now() + HOUR });
  assert.equal(r.ok, false);
  assert.match(r.error, /already have 50/);
  sched.reset();
  assert.deepEqual([sched.available, sched.loaded, sched.items.length], [null, false, 0]);
});

// ---------------------------------------------------------------- composer: Schedule for later

function composerFixture({ onSchedule, onSend } = {}) {
  const form = document.createElement('form');
  const input = document.createElement('textarea');
  const list = document.createElement('ul');
  const errorEl = document.createElement('div');
  const button = document.createElement('button');
  errorEl.hidden = true;
  document.body.appendChild(form);
  for (const el of [input, list, errorEl, button]) form.appendChild(el);
  input.value = '';
  input.scrollHeight = 20;
  input.setSelectionRange = (a, b) => {
    input.selectionStart = a;
    input.selectionEnd = b;
  };
  const sent = [];
  const inputs = [];
  const asked = [];
  const c = createComposer({
    form,
    input,
    list,
    getCandidates: () => [],
    onSend: (t) => {
      sent.push(t);
      return onSend ? onSend(t) : undefined;
    },
    onInput: (t) => inputs.push(t),
    errorEl,
    scheduleButton: button,
    onSchedule: (t) => {
      asked.push(t);
      return onSchedule ? onSchedule(t) : Promise.resolve(true);
    },
  });
  const type = (text) => {
    input.value = text;
    input.selectionStart = input.selectionEnd = text.length;
    input.dispatch('input');
  };
  return { c, input, button, errorEl, sent, inputs, asked, type };
}

test('Schedule for later: hidden until available, then hands the text over and clears', async () => {
  const f = composerFixture();
  assert.equal(f.button.hidden, true, 'hidden until the sidecar has scheduled send');
  f.c.setScheduleAvailable(true);
  assert.equal(f.button.hidden, false);
  f.type('see you tomorrow');
  f.button.click();
  await flush();
  assert.deepEqual(f.asked, ['see you tomorrow']);
  assert.deepEqual(f.sent, [], 'never sent now');
  assert.equal(f.input.value, '', 'cleared like a send');
  assert.equal(f.inputs.at(-1), '', 'onInput("") clears the draft and typing');
  f.c.setScheduleAvailable(false);
  assert.equal(f.button.hidden, true);
  f.c.setEnabled(false);
  assert.equal(f.button.disabled, true);
});

test('Schedule for later: a closed picker keeps the text; commands are refused', async () => {
  const f = composerFixture({ onSchedule: () => Promise.resolve(false) });
  f.c.setScheduleAvailable(true);
  f.type('draft text');
  assert.equal(await f.c.schedule(), false);
  assert.equal(f.input.value, 'draft text');

  f.type('/topic new topic');
  assert.equal(await f.c.schedule(), false);
  assert.equal(f.asked.length, 1, 'commands never reach onSchedule');
  assert.equal(f.errorEl.hidden, false);
  assert.match(f.errorEl.textContent, /Commands cannot be scheduled/);

  f.type('   ');
  assert.equal(await f.c.schedule(), false);
  assert.equal(f.asked.length, 1, 'blank text is not scheduled');

  // '//' schedules a literal slash.
  const g = composerFixture();
  g.c.setScheduleAvailable(true);
  g.type('//shrug');
  assert.equal(await g.c.schedule(), true);
  assert.deepEqual(g.asked, ['/shrug']);
});

test('Schedule for later: text typed while the picker is open is kept', async () => {
  let resolve;
  const f = composerFixture({ onSchedule: () => new Promise((r) => (resolve = r)) });
  f.c.setScheduleAvailable(true);
  f.type('first');
  const done = f.c.schedule();
  f.type('first, then more');
  resolve(true);
  assert.equal(await done, true);
  assert.equal(f.input.value, 'first, then more');
});

test('Composer: {ok: false, error} keeps the text and shows the error (over the limit)', async () => {
  let verdict = { ok: false, error: 'This message is 5 characters over the limit of 10.' };
  const f = composerFixture({ onSend: () => verdict, onSchedule: () => Promise.resolve(verdict) });
  f.c.setScheduleAvailable(true);
  f.type('a long message');
  f.input.dispatch('keydown', { key: 'Enter' });
  assert.deepEqual(f.sent, ['a long message']);
  assert.equal(f.input.value, 'a long message', 'kept');
  assert.equal(f.errorEl.hidden, false);
  assert.match(f.errorEl.textContent, /5 characters over/);
  f.type('a long message!');
  assert.equal(f.errorEl.hidden, true, 'typing clears the error');
  assert.equal(await f.c.schedule(), false);
  assert.equal(f.input.value, 'a long message!');
  assert.match(f.errorEl.textContent, /5 characters over/);
  verdict = { ok: false };
  assert.equal(await f.c.schedule(), false);
  verdict = { ok: true };
  assert.equal(await f.c.schedule(), true);
  assert.equal(f.input.value, '', 'scheduled: cleared');
  f.type('short');
  f.input.dispatch('keydown', { key: 'Enter' });
  assert.equal(f.input.value, '', 'sent: cleared');
  assert.equal(f.errorEl.hidden, true);
});

// ---------------------------------------------------------------- the picker

function dialogFixture(now) {
  const els = {};
  for (const [k, tag] of Object.entries({ dialog: 'dialog', form: 'form', title: 'h2', to: 'p', textInput: 'textarea', presets: 'div', when: 'input', errorEl: 'p', submit: 'button' })) {
    els[k] = document.createElement(tag);
  }
  els.dialog.open = false;
  els.dialog.showModal = () => {
    els.dialog.open = true;
  };
  els.dialog.close = () => {
    els.dialog.open = false;
    els.dialog.dispatch('close');
  };
  const d = createScheduleDialog({ ...els, now: () => now });
  return { d, ...els };
}

test('picker: a preset schedules in one click', async () => {
  const now = new Date(2026, 11, 30, 14, 7).getTime();
  const f = dialogFixture(now);
  const got = [];
  const opened = f.d.open({ toLabel: '#general', onSubmit: async (x) => (got.push(x), { ok: true }) });
  assert.equal(f.dialog.open, true);
  assert.equal(f.title.textContent, 'Schedule message');
  assert.equal(f.to.textContent, 'To #general');
  assert.equal(f.textInput.hidden, true, 'no text box when scheduling from the composer');
  const presets = f.presets.byTestid('schedule-preset');
  assert.deepEqual(presets.map((b) => b.dataset.preset), ['hour', 'tomorrow', 'monday']);
  presets[1].click();
  assert.equal(await opened, true);
  assert.equal(f.dialog.open, false);
  assert.equal(new Date(got[0].sendAt).getHours(), 9);
  assert.equal(got[0].text, undefined);
});

test('picker: custom time, errors stay inline, closing resolves false', async () => {
  const now = new Date(2026, 11, 30, 14, 7).getTime();
  const f = dialogFixture(now);
  let answer = { ok: false, error: 'You already have 50 scheduled messages. Send or cancel one first.' };
  const got = [];
  const opened = f.d.open({ toLabel: '@bob', onSubmit: async (x) => (got.push(x), answer) });
  // Too soon: refused before onSubmit.
  f.when.value = toLocalInput(now);
  f.form.dispatch('submit');
  await flush();
  assert.equal(got.length, 0);
  assert.match(f.errorEl.textContent, /at least a minute/);
  // The sidecar refuses: the message shows and the picker stays open.
  f.when.value = '2027-01-02T08:15';
  f.form.dispatch('submit');
  await flush();
  assert.equal(got[0].sendAt, new Date(2027, 0, 2, 8, 15).getTime());
  assert.equal(f.errorEl.hidden, false);
  assert.match(f.errorEl.textContent, /already have 50/);
  assert.equal(f.dialog.open, true);
  // Escape / close: nothing scheduled.
  f.dialog.close();
  assert.equal(await opened, false);
  answer = { ok: true };
  assert.equal(f.d.isOpen(), false);
});

test('picker: edit mode shows the text and saves both', async () => {
  const now = new Date(2026, 11, 30, 14, 7).getTime();
  const f = dialogFixture(now);
  const got = [];
  const at = new Date(2027, 0, 4, 9, 0).getTime();
  const opened = f.d.open({ mode: 'edit', toLabel: '#general', text: 'old text', sendAt: at, onSubmit: async (x) => (got.push(x), { ok: true }) });
  assert.equal(f.title.textContent, 'Edit scheduled message');
  assert.equal(f.textInput.hidden, false);
  assert.equal(f.textInput.value, 'old text');
  assert.equal(f.when.value, '2027-01-04T09:00');
  assert.equal(f.submit.textContent, 'Save');
  assert.equal(f.presets.byTestid('schedule-preset').length, 0);
  f.textInput.value = '  ';
  f.form.dispatch('submit');
  await flush();
  assert.equal(got.length, 0, 'blank text refused');
  f.textInput.value = 'new text';
  f.form.dispatch('submit');
  assert.equal(await opened, true);
  assert.deepEqual(got, [{ sendAt: at, text: 'new text' }]);
});

// ---------------------------------------------------------------- the Scheduled tab

const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const items = [
  { id: 1, conv: '#general', replyTo: null, text: 'pending one', sendAt: NOW + HOUR, status: 'pending', error: null, sentAt: null, sending: false },
  { id: 2, conv: '@bob', replyTo: 'root', text: 'in flight', sendAt: NOW, status: 'pending', error: null, sentAt: null, sending: true },
  { id: 3, conv: '#general', replyTo: null, text: 'refused', sendAt: NOW - HOUR, status: 'failed', error: 'The IRC server refused the message: Cannot send to channel', sentAt: null, sending: false },
  { id: 4, conv: '#general', replyTo: null, text: 'went out', sendAt: NOW - HOUR, status: 'sent', error: null, sentAt: NOW - HOUR, sending: false },
  { id: 5, conv: '#general', replyTo: null, text: 'dropped', sendAt: NOW + HOUR, status: 'canceled', error: null, sentAt: null, sending: false },
];

function renderTab(sched) {
  const calls = [];
  const container = document.createElement('div');
  const cb = (name) => (it) => calls.push([name, it.id]);
  renderDraftsSent(
    container,
    { tab: 'scheduled', drafts: [], sent: { items: [], loading: false, loaded: true, error: null, hasMore: false }, scheduled: sched },
    {
      now: NOW,
      title: (c) => c,
      onTab: () => {},
      onOpen: () => {},
      onDelete: () => {},
      onJump: () => {},
      onMore: () => {},
      onScheduledEdit: cb('edit'),
      onScheduledSendNow: cb('sendNow'),
      onScheduledCancel: cb('cancel'),
      onScheduledRemove: cb('remove'),
    },
  );
  return { container, calls };
}

test('Scheduled tab: actions per status call back with the row', () => {
  assert.deepEqual(DRAFTS_TABS.map((t) => t.id), ['drafts', 'scheduled', 'sent']);
  const { container, calls } = renderTab({ available: true, loaded: true, loading: false, error: null, items });
  const tab = container.byTestid('drafts-tab-scheduled')[0];
  assert.equal(tab.textContent, 'Scheduled (2)', 'pending count');
  assert.equal(tab.getAttribute('aria-pressed'), 'true');
  const rows = container.byTestid('scheduled-item');
  assert.deepEqual(rows.map((r) => r.dataset.status), ['pending', 'pending', 'failed', 'sent', 'canceled']);
  const buttons = (row) => row.findAll((e) => e.tagName === 'BUTTON').map((b) => b.dataset.testid);
  assert.deepEqual(buttons(rows[0]), ['scheduled-edit', 'scheduled-send-now', 'scheduled-cancel']);
  assert.deepEqual(buttons(rows[1]), [], 'nothing to do while it is being sent');
  assert.deepEqual(buttons(rows[2]), ['scheduled-edit', 'scheduled-send-now', 'scheduled-remove']);
  assert.deepEqual(buttons(rows[3]), ['scheduled-remove']);
  assert.deepEqual(buttons(rows[4]), ['scheduled-remove']);

  assert.match(rows[0].byTestid('scheduled-when')[0].textContent, /^Sends (Today|Tomorrow) at /);
  assert.match(rows[1].textContent, /\(thread reply\)/);
  assert.equal(rows[1].byTestid('scheduled-when')[0].textContent, 'Sending now…');
  assert.equal(rows[2].byTestid('scheduled-reason')[0].textContent, 'The IRC server refused the message: Cannot send to channel');
  assert.match(rows[3].byTestid('scheduled-when')[0].textContent, /^Sent (Today|Yesterday) at /);
  assert.equal(rows[4].byTestid('scheduled-when')[0].textContent, 'Canceled');

  rows[0].byTestid('scheduled-edit')[0].click();
  rows[0].byTestid('scheduled-send-now')[0].click();
  rows[0].byTestid('scheduled-cancel')[0].click();
  rows[2].byTestid('scheduled-edit')[0].click();
  rows[2].byTestid('scheduled-send-now')[0].click();
  rows[2].byTestid('scheduled-remove')[0].click();
  rows[3].byTestid('scheduled-remove')[0].click();
  assert.deepEqual(calls, [
    ['edit', 1], ['sendNow', 1], ['cancel', 1],
    ['edit', 3], ['sendNow', 3], ['remove', 3],
    ['remove', 4],
  ]);
});

test('Scheduled tab: empty, loading, error, and not set up', () => {
  const t = (s) => renderTab(s).container;
  assert.equal(t({ available: true, loaded: true, loading: false, error: null, items: [] }).byTestid('scheduled-empty').length, 1);
  assert.equal(t({ available: null, loaded: false, loading: true, error: null, items: [] }).byTestid('scheduled-loading').length, 1);
  const err = t({ available: null, loaded: false, loading: false, error: 'The history service could not be reached.', items: [] });
  assert.equal(err.byTestid('scheduled-error')[0].textContent, 'The history service could not be reached.');
  const off = t({ available: false, loaded: true, loading: false, error: null, items: [] });
  assert.match(off.byTestid('scheduled-off')[0].textContent, /not set up/);
  assert.equal(off.byTestid('drafts-tab-scheduled')[0].textContent, 'Scheduled');
  // Without a store at all (no sidecar), still a calm empty state.
  const none = document.createElement('div');
  none.appendChild(renderScheduledItems(null, { now: NOW, onEdit() {}, onSendNow() {}, onCancel() {}, onRemove() {} }));
  assert.equal(none.byTestid('scheduled-empty').length, 1);
});

test('Scheduled tab: text is rendered as text, never markup', () => {
  const evil = [{ ...items[0], text: '<img src=x onerror=alert(1)>', conv: '#<b>x</b>' }];
  const { container } = renderTab({ available: true, loaded: true, loading: false, error: null, items: evil });
  const row = container.byTestid('scheduled-item')[0];
  assert.equal(row.byTestid('scheduled-text')[0].textContent, '<img src=x onerror=alert(1)>');
  assert.equal(row.findAll((e) => e.tagName === 'IMG').length, 0);
});

test('Scheduled tab: store and renderer together', async () => {
  const { sched, clock } = setup();
  await sched.refresh();
  await sched.schedule({ conv: '#general', text: 'from the store', sendAt: clock.now() + HOUR });
  const container = document.createElement('div');
  const acted = [];
  renderDraftsSent(
    container,
    { tab: 'scheduled', drafts: [], sent: { items: [], loading: false, loaded: true, error: null, hasMore: false }, scheduled: sched },
    {
      now: clock.now(),
      title: (c) => c,
      onTab() {},
      onOpen() {},
      onDelete() {},
      onJump() {},
      onMore() {},
      onScheduledEdit() {},
      onScheduledSendNow: (it) => acted.push(sched.sendNow(it.id)),
      onScheduledCancel: (it) => acted.push(sched.cancel(it.id)),
      onScheduledRemove() {},
    },
  );
  const row = container.byTestid('scheduled-item')[0];
  assert.equal(row.byTestid('scheduled-text')[0].textContent, 'from the store');
  row.byTestid('scheduled-cancel')[0].click();
  const [r] = await Promise.all(acted);
  assert.equal(r.ok, true);
  assert.equal(sched.items[0].status, 'canceled');
});
