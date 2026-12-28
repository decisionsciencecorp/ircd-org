import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRows,
  dayKey,
  dayLabel,
  formatFull,
  formatTime,
  GROUP_GAP_MS,
  initials,
  nickHue,
} from '../public/js/core/format.js';

const UTC = { locale: 'en-US', timeZone: 'UTC' };
const NOW = Date.parse('2026-12-28T12:00:00Z'); // a Monday
const norm = (s) => s.replace(/\s/gu, ' ');

test('dayKey uses the requested zone', () => {
  assert.equal(dayKey(Date.parse('2026-12-28T23:30:00Z'), 'UTC'), '2026-12-28');
  assert.equal(dayKey(Date.parse('2026-12-28T23:30:00Z'), 'Asia/Tokyo'), '2026-12-29');
});

test('formatTime and formatFull', () => {
  assert.equal(norm(formatTime(Date.parse('2026-12-28T10:05:00Z'), UTC)), '10:05 AM');
  assert.equal(norm(formatTime(Date.parse('2026-12-28T15:45:00Z'), UTC)), '3:45 PM');
  assert.match(norm(formatFull(Date.parse('2026-12-28T15:45:00Z'), UTC)), /Monday, December 28, 2026/);
  assert.equal(typeof formatTime(NOW), 'string');
});

test('dayLabel: Today, Yesterday, weekday, and other years', () => {
  assert.equal(dayLabel(NOW - 3600_000, NOW, UTC), 'Today');
  assert.equal(dayLabel(NOW - 86_400_000, NOW, UTC), 'Yesterday');
  assert.equal(dayLabel(Date.parse('2026-12-21T09:00:00Z'), NOW, UTC), 'Monday, December 21');
  assert.match(dayLabel(Date.parse('2025-06-01T09:00:00Z'), NOW, UTC), /2025/);
});

test('buildRows adds day separators and groups consecutive authors', () => {
  const base = Date.parse('2026-12-27T10:00:00Z');
  const msgs = [
    { id: 1, author: 'bob', time: base, kind: 'privmsg' },
    { id: 2, author: 'bob', time: base + 60_000, kind: 'privmsg' },
    { id: 3, author: 'alice', time: base + 120_000, kind: 'privmsg' },
    { id: 4, author: 'alice', time: base + 120_000 + GROUP_GAP_MS + 1, kind: 'privmsg' },
    { id: 5, author: 'alice', time: NOW - 1000, kind: 'privmsg' },
    { id: 6, author: null, time: NOW - 500, kind: 'system' },
    { id: 7, author: 'alice', time: NOW - 400, kind: 'privmsg' },
    { id: 8, author: 'alice', time: NOW - 300, kind: 'action' },
    { id: 9, author: 'alice', time: NOW - 200 },
  ];
  const rows = buildRows(msgs, NOW, UTC);
  const shape = rows.map((r) => (r.type === 'day' ? `day:${r.label}` : `${r.msg.id}:${r.header ? 'H' : '-'}`));
  assert.deepEqual(shape, [
    'day:Yesterday',
    '1:H',
    '2:-',
    '3:H',
    '4:H',
    'day:Today',
    '5:H',
    '6:H',
    '7:H',
    '8:H',
    '9:H',
  ]);
  assert.deepEqual(buildRows([], NOW, UTC), []);
});

test('initials and nickHue are stable', () => {
  assert.equal(initials('alice'), 'A');
  assert.equal(initials('_bob'), 'B');
  assert.equal(initials(''), '?');
  assert.equal(initials(null), '?');
  assert.equal(nickHue('alice'), nickHue('ALICE'));
  assert.ok(nickHue('bob') >= 0 && nickHue('bob') < 360);
  assert.equal(nickHue(undefined), 0);
});
