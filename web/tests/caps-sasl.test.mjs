import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAck,
  chooseCaps,
  createCapLsCollector,
  parseCapList,
  saslSupportsPlain,
  WANTED_CAPS,
} from '../public/js/core/caps.js';
import {
  authenticateChunks,
  base64Encode,
  plainPayload,
  SASL_FAILURE_NUMERICS,
  utf8Encode,
} from '../public/js/core/sasl.js';

const IRCD_LS = 'cap-notify message-tags server-time account-tag batch away-notify sasl=PLAIN draft/chathistory';

test('parseCapList keeps values', () => {
  const m = parseCapList(IRCD_LS);
  assert.equal(m.get('sasl'), 'PLAIN');
  assert.equal(m.get('batch'), '');
  assert.equal(m.size, 8);
  assert.equal(parseCapList('').size, 0);
  assert.equal(parseCapList(undefined).size, 0);
});

test('chooseCaps requests only advertised caps from the wanted list', () => {
  assert.deepEqual(chooseCaps(IRCD_LS), [
    'sasl',
    'message-tags',
    'server-time',
    'account-tag',
    'batch',
    'away-notify',
    'draft/chathistory',
  ]);
  assert.ok(!chooseCaps(IRCD_LS).includes('cap-notify'));
  assert.deepEqual(chooseCaps(`${IRCD_LS} echo-message`).slice(-1), ['echo-message']);
  assert.deepEqual(chooseCaps('sasl message-tags'), ['sasl', 'message-tags']);
  assert.deepEqual(chooseCaps(new Map([['SASL', '']])), ['SASL']);
  assert.ok(WANTED_CAPS.includes('echo-message'));
});

test('saslSupportsPlain', () => {
  assert.equal(saslSupportsPlain(IRCD_LS), true);
  assert.equal(saslSupportsPlain('sasl'), true);
  assert.equal(saslSupportsPlain('sasl=EXTERNAL,PLAIN'), true);
  assert.equal(saslSupportsPlain('sasl=EXTERNAL'), false);
  assert.equal(saslSupportsPlain('batch'), false);
  assert.equal(saslSupportsPlain(new Map([['sasl', 'PLAIN']])), true);
});

test('CAP LS 302 multiline collection', () => {
  const c = createCapLsCollector();
  assert.equal(c.feed(['*', 'LS', '*', 'sasl=PLAIN batch']), null);
  const done = c.feed(['*', 'LS', 'echo-message']);
  assert.deepEqual([...done.keys()], ['sasl', 'batch', 'echo-message']);
  const again = c.feed(['*', 'LS', 'x']);
  assert.deepEqual([...again.keys()], ['x']);
});

test('applyAck enables and disables', () => {
  const s = applyAck(new Set(), 'sasl Batch server-time=x');
  assert.deepEqual([...s].sort(), ['batch', 'sasl', 'server-time']);
  applyAck(s, '-batch');
  assert.ok(!s.has('batch'));
  applyAck(s, '');
  applyAck(s, undefined);
  assert.equal(s.size, 2);
});

test('SASL PLAIN payload matches ircd test vector', () => {
  // ircd cap.rs test: "AGFsaWNlAHNlY3JldA==" is \0alice\0secret
  assert.equal(plainPayload('alice', 'secret'), 'AGFsaWNlAHNlY3JldA==');
  assert.equal(plainPayload('alice', 'pw'), 'AGFsaWNlAHB3');
});

test('base64 matches Buffer for many lengths and UTF-8', () => {
  for (let n = 0; n < 40; n++) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
    assert.equal(base64Encode(bytes), Buffer.from(bytes).toString('base64'));
  }
  const s = 'pässwörd €😀';
  assert.deepEqual([...utf8Encode(s)], [...Buffer.from(s, 'utf8')]);
  assert.equal(plainPayload('ü', s), Buffer.from(`\0ü\0${s}`, 'utf8').toString('base64'));
});

test('AUTHENTICATE chunking at 400 bytes', () => {
  assert.deepEqual(authenticateChunks('abc'), ['abc']);
  assert.deepEqual(authenticateChunks(''), ['+']);
  const exact = 'A'.repeat(400);
  assert.deepEqual(authenticateChunks(exact), [exact, '+']);
  const long = 'B'.repeat(401);
  assert.deepEqual(authenticateChunks(long), ['B'.repeat(400), 'B']);
  const eight = 'C'.repeat(800);
  assert.deepEqual(authenticateChunks(eight), ['C'.repeat(400), 'C'.repeat(400), '+']);
});

test('failure numerics', () => {
  for (const n of ['904', '905', '906']) assert.ok(SASL_FAILURE_NUMERICS.has(n));
  assert.ok(!SASL_FAILURE_NUMERICS.has('903'));
  assert.ok(!SASL_FAILURE_NUMERICS.has('900'));
});
