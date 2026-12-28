import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  byteLength,
  casefold,
  escapeTagValue,
  isChannelName,
  parseIsupport,
  parseLine,
  parsePrefix,
  parseServerTime,
  serializeLine,
  splitFrame,
  unescapeTagValue,
} from '../public/js/core/irc.js';

test('parses a plain numeric with trailing', () => {
  const m = parseLine(':srv 001 alice :Welcome to the network');
  assert.equal(m.command, '001');
  assert.deepEqual(m.params, ['alice', 'Welcome to the network']);
  assert.equal(m.prefix, 'srv');
  assert.equal(m.nick, 'srv');
  assert.deepEqual(m.tags, {});
});

test('parses tags, prefix, and params', () => {
  const m = parseLine('@msgid=dsc1;time=2026-12-28T10:00:00.000Z;account=bob :bob!bu@dsc.local PRIVMSG #general :hi there');
  assert.equal(m.tags.msgid, 'dsc1');
  assert.equal(m.tags.account, 'bob');
  assert.equal(m.nick, 'bob');
  assert.equal(m.user, 'bu');
  assert.equal(m.host, 'dsc.local');
  assert.equal(m.command, 'PRIVMSG');
  assert.deepEqual(m.params, ['#general', 'hi there']);
});

test('parses valueless tags and escaped values', () => {
  const m = parseLine('@a;b=x\\sy\\:z;+c=1\\\\2 :n!u@h TAGMSG #c');
  assert.equal(m.tags.a, '');
  assert.equal(m.tags.b, 'x y;z');
  assert.equal(m.tags['+c'], '1\\2');
});

test('handles missing prefix, lowercase verbs, extra spaces, and CRLF', () => {
  const m = parseLine('ping   :tok\r\n');
  assert.equal(m.command, 'PING');
  assert.deepEqual(m.params, ['tok']);
  const j = parseLine(':a!b@c JOIN #chan');
  assert.deepEqual(j.params, ['#chan']);
  const e = parseLine('AWAY');
  assert.deepEqual(e.params, []);
  const t = parseLine(':s 332 me #c :');
  assert.deepEqual(t.params, ['me', '#c', '']);
});

test('rejects malformed lines', () => {
  assert.equal(parseLine(''), null);
  assert.equal(parseLine('@only-tags'), null);
  assert.equal(parseLine(':only-prefix'), null);
  assert.equal(parseLine(null), null);
  assert.equal(parseLine('@a=b :p'), null);
});

test('skips empty tag keys and parts', () => {
  const m = parseLine('@;=x;ok=1 CMD');
  assert.deepEqual(m.tags, { ok: '1' });
});

test('parsePrefix variants', () => {
  assert.deepEqual(parsePrefix('irc.example.org'), { nick: null, user: null, host: null, server: 'irc.example.org' });
  assert.deepEqual(parsePrefix('nick'), { nick: 'nick', user: null, host: null, server: null });
  assert.deepEqual(parsePrefix('nick@host'), { nick: 'nick', user: null, host: 'host', server: null });
  assert.deepEqual(parsePrefix('nick!user'), { nick: 'nick', user: 'user', host: null, server: null });
  assert.deepEqual(parsePrefix(null), { nick: null, user: null, host: null, server: null });
});

test('tag value escaping round-trips', () => {
  const values = ['plain', 'a b', 'semi;colon', 'back\\slash', 'cr\rlf\n', ''];
  for (const v of values) assert.equal(unescapeTagValue(escapeTagValue(v)), v);
  assert.equal(escapeTagValue('a b;c\\d\r\n'), 'a\\sb\\:c\\\\d\\r\\n');
});

test('unescape drops a lone trailing backslash and keeps unknown escapes', () => {
  assert.equal(unescapeTagValue('abc\\'), 'abc');
  assert.equal(unescapeTagValue('a\\bc'), 'abc');
});

test('serializeLine adds a trailing colon only when needed', () => {
  assert.equal(serializeLine('JOIN', ['#a']), 'JOIN #a');
  assert.equal(serializeLine('PRIVMSG', ['#a', 'hello world']), 'PRIVMSG #a :hello world');
  assert.equal(serializeLine('PRIVMSG', ['#a', ':)']), 'PRIVMSG #a ::)');
  assert.equal(serializeLine('TOPIC', ['#a', '']), 'TOPIC #a :');
  assert.equal(serializeLine('PRIVMSG', ['#a', 'x'], null, { trailing: true }), 'PRIVMSG #a :x');
  assert.equal(serializeLine('LIST'), 'LIST');
});

test('serializeLine writes tags', () => {
  assert.equal(
    serializeLine('TAGMSG', ['#a'], { '+typing': 'active', '+x': 'a b', flag: '' }),
    '@+typing=active;+x=a\\sb;flag TAGMSG #a',
  );
});

test('serializeLine refuses unsafe input', () => {
  assert.throws(() => serializeLine('PRIVMSG', ['#a', 'x\r\nQUIT']));
  assert.throws(() => serializeLine('PRIVMSG', ['#a b', 'x']));
  assert.throws(() => serializeLine('PRIVMSG', ['', 'x']));
  assert.throws(() => serializeLine('PRIVMSG', [':a', 'x']));
  assert.throws(() => serializeLine('BAD CMD', []));
  assert.throws(() => serializeLine('X', [], { 'bad key': '1' }));
  assert.throws(() => serializeLine('X', ['a\0b']));
});

test('splitFrame accepts CRLF, CR, and LF', () => {
  assert.deepEqual(splitFrame('A\r\nB\nC\rD'), ['A', 'B', 'C', 'D']);
  assert.deepEqual(splitFrame('ONE'), ['ONE']);
  assert.deepEqual(splitFrame('\r\n'), []);
});

test('parseIsupport reads tokens and negations', () => {
  const into = parseIsupport(['me', 'CHANTYPES=#', 'UTF8ONLY', 'PREFIX=(o)@', 'are supported']);
  assert.deepEqual(into, { CHANTYPES: '#', UTF8ONLY: true, PREFIX: '(o)@' });
  parseIsupport(['me', '-UTF8ONLY', 'x'], into);
  assert.equal(into.UTF8ONLY, undefined);
});

test('casefold is ASCII only', () => {
  assert.equal(casefold('AbC[]É'), 'abc[]É');
  assert.equal(isChannelName('#x'), true);
  assert.equal(isChannelName('x'), false);
  assert.equal(isChannelName(null), false);
});

test('byteLength counts UTF-8 bytes', () => {
  assert.equal(byteLength('abc'), 3);
  assert.equal(byteLength('é'), 2);
  assert.equal(byteLength('€'), 3);
  assert.equal(byteLength('😀'), 4);
});

test('parseServerTime', () => {
  assert.equal(parseServerTime('2026-12-28T10:00:00.000Z'), Date.parse('2026-12-28T10:00:00.000Z'));
  assert.equal(parseServerTime(''), null);
  assert.equal(parseServerTime(undefined), null);
  assert.equal(parseServerTime('not a time'), null);
});
