import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addHistory,
  addMessage,
  addPending,
  addSystem,
  createLog,
  failLatestOwn,
  failPending,
  historySeq,
  makeMessage,
  markSent,
  MERGE_WINDOW_MS,
  oldestSelector,
  reconcileEcho,
} from '../public/js/core/messages.js';

const T = Date.parse('2026-12-28T12:00:00Z');

test('makeMessage fills the extensible shape', () => {
  const m = makeMessage({ text: 'hi', author: 'a', time: T });
  for (const k of ['id', 'msgid', 'author', 'account', 'text', 'time', 'tags', 'pending', 'failed', 'kind']) {
    assert.ok(k in m, k);
  }
  assert.equal(m.kind, 'privmsg');
  assert.equal(m.pending, false);
  assert.equal(makeMessage({}).time, 0);
  assert.equal(makeMessage({ text: null }).text, '');
  assert.notEqual(makeMessage({}).id, makeMessage({}).id);
  assert.equal(makeMessage({ id: 'fixed' }).id, 'fixed');
});

test('addMessage keeps time order and dedupes by msgid', () => {
  const log = createLog();
  addMessage(log, { msgid: 'dsc2', author: 'b', text: 'two', time: T + 2 });
  addMessage(log, { msgid: 'dsc1', author: 'a', text: 'one', time: T + 1 });
  addMessage(log, { msgid: 'dsc3', author: 'c', text: 'three', time: T + 3 });
  const dup = addMessage(log, { msgid: 'dsc2', author: 'b', text: 'two', time: T + 2 });
  assert.equal(dup.added, false);
  assert.deepEqual(log.items.map((m) => m.msgid), ['dsc1', 'dsc2', 'dsc3']);
  assert.equal(log.byMsgid.size, 3);
});

test('equal timestamps keep arrival order', () => {
  const log = createLog();
  addMessage(log, { author: 'a', text: '1', time: T });
  addMessage(log, { author: 'a', text: '2', time: T });
  assert.deepEqual(log.items.map((m) => m.text), ['1', '2']);
});

test('equal timestamps fall back to history sequence', () => {
  const log = createLog();
  addMessage(log, { msgid: 'dsc21', author: 'a', text: '21', time: T });
  addMessage(log, { msgid: 'dsc22', author: 'a', text: '22', time: T });
  addHistory(log, [
    { msgid: 'dsc19', author: 'a', text: '19', time: T },
    { msgid: 'dsc20', author: 'a', text: '20', time: T },
  ]);
  addMessage(log, { msgid: 'dse-x', author: 'a', text: 'event', time: T });
  assert.deepEqual(log.items.map((m) => m.text), ['19', '20', '21', '22', 'event']);
  assert.equal(historySeq('dsc7'), 7);
  assert.equal(historySeq('dse-7'), null);
  assert.equal(historySeq(null), null);
});

test('history copy merges into a msgid-less local message', () => {
  const log = createLog();
  const local = addPending(log, { author: 'me', text: 'hello', time: T });
  markSent(log, local);
  markSent(log, local); // no-op
  const r = addMessage(log, { msgid: 'dsc9', author: 'me', text: 'hello', time: T + 500 });
  assert.equal(r.added, false);
  assert.equal(log.items.length, 1);
  assert.equal(local.msgid, 'dsc9');
  assert.equal(local.time, T + 500);
  // Outside the window it is a separate message.
  addMessage(log, { msgid: 'dsc10', author: 'me', text: 'hello', time: T + MERGE_WINDOW_MS * 3 });
  assert.equal(log.items.length, 2);
});

test('echo reconciliation is FIFO by text', () => {
  const log = createLog();
  const a1 = addPending(log, { author: 'me', text: 'same', time: T });
  const b = addPending(log, { author: 'me', text: 'other', time: T + 1 });
  const a2 = addPending(log, { author: 'me', text: 'same', time: T + 2 });
  const got = reconcileEcho(log, { text: 'same', msgid: 'dsc1', time: T + 10, account: 'me' });
  assert.equal(got, a1);
  assert.equal(a1.pending, false);
  assert.equal(a1.msgid, 'dsc1');
  assert.equal(a1.account, 'me');
  assert.equal(a2.pending, true);
  reconcileEcho(log, { text: 'same', msgid: 'dsc2', time: T + 11 });
  assert.equal(a2.msgid, 'dsc2');
  assert.equal(b.pending, true);
  assert.equal(reconcileEcho(log, { text: 'nope' }), null);
  assert.deepEqual(log.items.map((m) => m.text), ['other', 'same', 'same']);
});

test('echo for a message already seen via history drops the pending copy', () => {
  const log = createLog();
  addMessage(log, { msgid: 'dsc5', author: 'me', text: 'x', time: T });
  addPending(log, { author: 'me', text: 'x', time: T + 1 });
  const got = reconcileEcho(log, { text: 'x', msgid: 'dsc5', time: T });
  assert.equal(got.msgid, 'dsc5');
  assert.equal(log.items.length, 1);
});

test('echo without msgid or time still clears pending', () => {
  const log = createLog();
  const p = addPending(log, { author: 'me', text: 'x', time: T });
  reconcileEcho(log, { text: 'x' });
  assert.equal(p.pending, false);
  assert.equal(p.msgid, null);
  assert.equal(p.time, T);
});

test('failPending and failLatestOwn', () => {
  const log = createLog();
  addPending(log, { author: 'me', text: '1', time: T });
  addPending(log, { author: 'me', text: '2', time: T + 1 });
  assert.equal(failPending(log, { oldestOnly: true }), 1);
  assert.equal(log.items[0].failed, true);
  assert.equal(log.items[1].pending, true);
  assert.equal(failPending(log), 1);
  assert.equal(failPending(log), 0);

  const log2 = createLog();
  addMessage(log2, { author: 'me', text: 'old', time: T - 120_000 });
  addMessage(log2, { author: 'me', text: 'new', time: T });
  addMessage(log2, { author: 'you', text: 'theirs', time: T + 1 });
  const m = failLatestOwn(log2, 'me', T - 60_000);
  assert.equal(m.text, 'new');
  assert.equal(failLatestOwn(log2, 'me', T - 60_000), null);
});

test('oldestSelector prefers history msgids, else a timestamp', () => {
  const log = createLog();
  assert.equal(oldestSelector(log), null);
  addSystem(log, 'joined', T - 10);
  assert.equal(oldestSelector(log), null);
  addMessage(log, { msgid: 'dse-1', author: 'a', text: 'dm-ish', time: T });
  assert.equal(oldestSelector(log), `timestamp=${new Date(T).toISOString()}`);
  const log2 = createLog();
  addMessage(log2, { msgid: 'dsc7', author: 'a', text: 'x', time: T });
  addMessage(log2, { msgid: 'dsc8', author: 'a', text: 'y', time: T + 1 });
  assert.equal(oldestSelector(log2), 'msgid=dsc7');
});

test('addHistory counts only new messages', () => {
  const log = createLog();
  addMessage(log, { msgid: 'dsc1', author: 'a', text: '1', time: T });
  const n = addHistory(log, [
    { msgid: 'dsc0', author: 'a', text: '0', time: T - 1 },
    { msgid: 'dsc1', author: 'a', text: '1', time: T },
  ]);
  assert.equal(n, 1);
  assert.deepEqual(log.items.map((m) => m.msgid), ['dsc0', 'dsc1']);
});

test('addSystem adds a system message', () => {
  const log = createLog();
  const m = addSystem(log, 'hello', T);
  assert.equal(m.kind, 'system');
  assert.equal(log.items.length, 1);
});
