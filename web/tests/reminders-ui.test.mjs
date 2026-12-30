// Reminders UI: the "Remind me" picker, the Later view's Reminders
// section, and the in-app notices (mini DOM).

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeReminder, noticeText } from '../public/js/core/reminders.js';
import { toLocalInput } from '../public/js/core/scheduled.js';
import { renderReminderNotices, renderReminders, renderSaves } from '../public/js/ui/panels.js';
import { createRemindDialog } from '../public/js/ui/remind-dialog.js';
import { flush } from './helpers/fake-sidecar.mjs';
import { installMiniDom } from './helpers/mini-dom.mjs';

let uninstall;
before(() => {
  uninstall = installMiniDom();
});
after(() => uninstall());

const MIN = 60_000;

function dialogFixture(now) {
  const els = {};
  for (const [k, tag] of Object.entries({ dialog: 'dialog', form: 'form', title: 'h2', about: 'p', hintEl: 'p', textInput: 'textarea', presets: 'div', when: 'input', errorEl: 'p', submit: 'button' })) {
    els[k] = document.createElement(tag);
  }
  els.hintEl.hidden = true;
  els.dialog.open = false;
  els.dialog.showModal = () => {
    els.dialog.open = true;
  };
  els.dialog.close = () => {
    els.dialog.open = false;
    els.dialog.dispatch('close');
  };
  const d = createRemindDialog({ ...els, now: () => now });
  return { d, ...els };
}

test('picker: about a message, a preset saves in one click with the note', async () => {
  const now = new Date(2026, 11, 29, 12, 0).getTime();
  const f = dialogFixture(now);
  const got = [];
  const opened = f.d.open({ mode: 'message', about: 'bob: deploy · #ops', onSubmit: async (x) => (got.push(x), { ok: true }) });
  assert.equal(f.dialog.open, true);
  assert.equal(f.title.textContent, 'Remind me about this');
  assert.equal(f.about.textContent, 'bob: deploy · #ops');
  assert.equal(f.about.hidden, false);
  assert.equal(f.hintEl.hidden, true);
  assert.equal(f.submit.textContent, 'Remind me');
  const presets = f.presets.byTestid('remind-preset');
  assert.deepEqual(presets.map((b) => b.dataset.preset), ['20m', '1h', '3h', 'tomorrow', 'monday']);
  f.textInput.value = '  check it ';
  presets[0].click();
  assert.equal(await opened, true);
  assert.equal(f.dialog.open, false);
  assert.deepEqual(got, [{ at: now + 20 * MIN, text: 'check it' }]);
  assert.equal(f.d.isOpen(), false);
});

test('picker: encrypted message says the reminder note is not encrypted', async () => {
  const now = new Date(2026, 11, 29, 12, 0).getTime();
  const f = dialogFixture(now);
  const opened = f.d.open({ mode: 'message', about: 'bob · @bob', hint: 'The reminder note is not encrypted.', onSubmit: async () => ({ ok: true }) });
  assert.equal(f.hintEl.hidden, false);
  assert.equal(f.hintEl.textContent, 'The reminder note is not encrypted.');
  f.dialog.close();
  assert.equal(await opened, false);
});

test('picker: new reminder needs a note; custom times; errors inline; close resolves false', async () => {
  const now = new Date(2026, 11, 29, 12, 0).getTime();
  const f = dialogFixture(now);
  let answer = { ok: false, error: 'You already have 200 open reminders.' };
  const got = [];
  const opened = f.d.open({ mode: 'new', onSubmit: async (x) => (got.push(x), answer) });
  assert.equal(f.title.textContent, 'New reminder');
  assert.equal(f.about.hidden, true);
  assert.equal(f.submit.textContent, 'Add reminder');
  assert.equal(f.when.value, toLocalInput(now + 60 * MIN));
  f.form.dispatch('submit');
  await flush();
  assert.equal(f.errorEl.textContent, 'Write what to be reminded about.');
  f.textInput.value = 'x'.repeat(1001);
  f.form.dispatch('submit');
  await flush();
  assert.match(f.errorEl.textContent, /at most 1000/);
  f.textInput.value = 'water plants';
  f.when.value = toLocalInput(now);
  f.form.dispatch('submit');
  await flush();
  assert.match(f.errorEl.textContent, /at least a minute/);
  f.when.dispatch('input');
  assert.equal(f.errorEl.hidden, true);
  f.when.value = '2026-12-30T08:15';
  f.form.dispatch('submit');
  await flush();
  assert.deepEqual(got, [{ at: new Date(2026, 11, 30, 8, 15).getTime(), text: 'water plants' }]);
  assert.match(f.errorEl.textContent, /200 open/);
  assert.equal(f.dialog.open, true);
  // A throwing or silent handler: a generic error.
  answer = null;
  f.form.dispatch('submit');
  await flush();
  assert.equal(f.errorEl.textContent, 'That reminder could not be saved.');
  f.dialog.close();
  assert.equal(await opened, false);
});

test('picker: reschedule keeps a future time; opening again closes the first; a handler that throws', async () => {
  const now = new Date(2026, 11, 29, 12, 0).getTime();
  const f = dialogFixture(now);
  const due = new Date(2027, 0, 4, 9, 0).getTime();
  const first = f.d.open({ mode: 'reschedule', text: 'old', dueAt: due, onSubmit: async () => ({ ok: true }) });
  assert.equal(f.title.textContent, 'Reschedule reminder');
  assert.equal(f.textInput.value, 'old');
  assert.equal(f.when.value, '2027-01-04T09:00');
  assert.equal(f.submit.textContent, 'Save');
  const second = f.d.open({ mode: 'bogus', text: null, dueAt: now, onSubmit: async () => {
    throw new Error('x');
  } });
  assert.equal(await first, false);
  assert.equal(f.title.textContent, 'New reminder');
  assert.equal(f.textInput.value, '');
  assert.equal(f.when.value, toLocalInput(now + 60 * MIN));
  f.textInput.value = 'y';
  f.form.dispatch('submit');
  await flush();
  assert.equal(f.errorEl.textContent, 'That reminder could not be saved.');
  // Closed while saving: the late answer is dropped.
  let release;
  const third = f.d.open({ mode: 'message', onSubmit: () => new Promise((r) => (release = r)) });
  assert.equal(await second, false);
  f.form.dispatch('submit');
  await flush();
  f.form.dispatch('submit'); // busy: ignored
  f.dialog.close();
  release({ ok: true });
  await flush();
  assert.equal(await third, false);
});

const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const raw = (over) => ({
  id: 1,
  text: '',
  due_at: '2026-12-29T15:00:00Z',
  state: 'pending',
  msgid: null,
  conv: null,
  message: null,
  message_gone: false,
  held: false,
  fired_at: null,
  completed_at: null,
  ...over,
});

function handlers() {
  const calls = [];
  const on = (name) => (it) => calls.push([name, it ? it.id : null]);
  return { calls, h: { now: NOW, onNew: on('new'), onOpen: on('open'), onComplete: on('complete'), onReschedule: on('reschedule'), onDelete: on('delete') } };
}

test('Later: the Reminders section lists, acts, and shows its states', () => {
  const items = [
    raw({ id: 3, state: 'due', text: 'stand up', fired_at: '2026-12-29T11:59:00Z' }),
    raw({ id: 1, msgid: 'm1', conv: '#ops', message: { msgid: 'm1', from: 'bob', text: 'deploy', ts: '2026-12-29T11:00:00Z' } }),
    raw({ id: 4, message_gone: true }),
    raw({ id: 2, state: 'done', text: '<b>old</b>', completed_at: '2026-12-29T10:00:00Z' }),
  ].map(normalizeReminder);
  const { calls, h } = handlers();
  const node = renderReminders({ available: true, loaded: true, error: null, items, dueCount: 1 }, { ...h, title: (c) => `T${c}` });
  assert.equal(node.dataset.testid, 'reminders-section');
  assert.equal(node.byTestid('reminders-due-count')[0].textContent, '1');
  const rows = node.byTestid('reminder-item');
  assert.deepEqual(rows.map((r) => [r.dataset.id, r.dataset.state]), [['3', 'due'], ['1', 'pending'], ['4', 'pending'], ['2', 'done']]);
  assert.deepEqual(rows.map((r) => r.byTestid('reminder-text')[0].textContent), ['stand up', 'deploy', 'A message that is no longer available', '<b>old</b>']);
  assert.equal(rows[1].textContent.includes('bob in T#ops'), true);
  assert.equal(rows[0].byTestid('reminder-when')[0].textContent, 'Due now');
  assert.equal(rows[3].byTestid('reminder-when')[0].textContent, 'Done');
  assert.equal(rows[0].byTestid('reminder-open').length, 0, 'no message to open');
  assert.equal(rows[3].byTestid('reminder-complete').length, 0, 'done: no Done button');
  assert.equal(rows[3].byTestid('reminder-reschedule')[0].textContent, 'Remind again');
  assert.equal(rows[3].findAll((e) => e.tagName === 'B').length, 0, 'text, never markup');
  rows[1].byTestid('reminder-open')[0].click();
  rows[1].byTestid('reminder-complete')[0].click();
  rows[1].byTestid('reminder-reschedule')[0].click();
  rows[1].byTestid('reminder-delete')[0].click();
  node.byTestid('reminder-new')[0].click();
  assert.deepEqual(calls, [['open', 1], ['complete', 1], ['reschedule', 1], ['delete', 1], ['new', null]]);
});

test('Later: Reminders empty, loading, error, and off states; inside renderSaves', () => {
  const { h } = handlers();
  assert.equal(renderReminders(null, h), null);
  assert.equal(renderReminders({ available: false }, h), null);
  const empty = renderReminders({ available: true, loaded: true, items: [], dueCount: 0 }, h);
  assert.equal(empty.byTestid('reminders-empty').length, 1);
  assert.equal(empty.byTestid('reminders-due-count').length, 0);
  assert.equal(renderReminders({ available: null, loaded: false, items: [] }, h).byTestid('reminders-loading').length, 1);
  assert.equal(renderReminders({ available: null, loaded: false, error: 'boom' }, h).byTestid('reminders-error')[0].textContent, 'boom');

  const container = document.createElement('div');
  const saves = { items: [], loaded: true, loading: false, error: null, hasMore: false };
  const noop = () => {};
  renderSaves(container, saves, { now: NOW, onJump: noop, onDone: noop, onRemove: noop, onMore: noop, reminders: empty });
  assert.equal(container.byTestid('reminders-section').length, 1);
  assert.ok(container.textContent.includes('Saved'));
  const plain = document.createElement('div');
  renderSaves(plain, saves, { now: NOW, onJump: noop, onDone: noop, onRemove: noop, onMore: noop });
  assert.equal(plain.byTestid('reminders-section').length, 0);
});

test('notices: text, View, Done, dismiss; hidden when empty', () => {
  const box = document.createElement('div');
  const calls = [];
  const items = [normalizeReminder(raw({ id: 5, state: 'due', text: 'stretch' }))];
  renderReminderNotices(box, items, {
    text: noticeText,
    onOpen: (it) => calls.push(['open', it.id]),
    onDone: (it) => calls.push(['done', it.id]),
    onDismiss: (it) => calls.push(['dismiss', it.id]),
  });
  assert.equal(box.hidden, false);
  const n = box.byTestid('reminder-notice')[0];
  assert.equal(n.dataset.id, '5');
  assert.equal(n.byTestid('reminder-notice-text')[0].textContent, 'Reminder: stretch');
  n.byTestid('reminder-notice-open')[0].click();
  n.byTestid('reminder-notice-done')[0].click();
  n.byTestid('reminder-notice-dismiss')[0].click();
  assert.deepEqual(calls, [['open', 5], ['done', 5], ['dismiss', 5]]);
  renderReminderNotices(box, [], { text: noticeText });
  assert.equal(box.hidden, true);
  assert.equal(box.byTestid('reminder-notice').length, 0);
});
