import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byteLength } from '../public/js/core/irc.js';
import {
  activeMentionQuery,
  applyMention,
  composerLines,
  filterMentionCandidates,
  findLinks,
  findMentions,
  isCtcp,
  isValidNick,
  maxMessageBytes,
  mentionsNick,
  normalizeChannelName,
  outgoingMessages,
  parseAction,
  safeHref,
  sanitizeNick,
  splitByBytes,
  stripControls,
  stripFormatting,
  tokenize,
} from '../public/js/core/text.js';

test('composerLines splits, strips controls, drops blank lines', () => {
  assert.deepEqual(composerLines('one\r\ntwo\n\n  \nthree\rfour'), ['one', 'two', 'three', 'four']);
  assert.deepEqual(composerLines('a\u0000b\u0007c\u001bd\u007fe\u0085f'), ['abcdef']);
  assert.deepEqual(composerLines('  indented  '), ['  indented']);
  assert.deepEqual(composerLines('\u0002\u0003'), []);
  assert.deepEqual(composerLines(''), []);
});

test('stripControls keeps Unicode text', () => {
  assert.equal(stripControls('héllo 😀\u0001'), 'héllo 😀');
});

test('splitByBytes never splits a code point and respects the limit', () => {
  const s = '😀'.repeat(10); // 40 bytes
  const parts = splitByBytes(s, 10);
  assert.deepEqual(parts, ['😀😀', '😀😀', '😀😀', '😀😀', '😀😀']);
  for (const p of splitByBytes('é'.repeat(101), 7)) assert.ok(byteLength(p) <= 7);
  assert.equal(splitByBytes('é'.repeat(101), 7).join(''), 'é'.repeat(101));
});

test('splitByBytes prefers word boundaries', () => {
  const parts = splitByBytes('aaaa bbbb cccc dddd', 10);
  assert.deepEqual(parts, ['aaaa bbbb', 'cccc dddd']);
  assert.deepEqual(splitByBytes('abcdefghijkl', 5), ['abcde', 'fghij', 'kl']);
  assert.deepEqual(splitByBytes('short', 100), ['short']);
  assert.throws(() => splitByBytes('x', 2));
});

test('maxMessageBytes leaves room for prefix and target', () => {
  const n = maxMessageBytes({ nick: 'alice', user: 'alice', target: '#general' });
  assert.ok(n > 300 && n < 512 - 30, String(n));
  assert.equal(maxMessageBytes({ nick: 'x'.repeat(400), target: '#y' }), 64);
  assert.ok(maxMessageBytes() > 0);
});

test('outgoingMessages: one PRIVMSG per line, long lines split', () => {
  const long = 'word '.repeat(200).trim();
  const out = outgoingMessages(`hi\n${long}\n\nbye`, 100);
  assert.equal(out[0], 'hi');
  assert.equal(out[out.length - 1], 'bye');
  for (const p of out) assert.ok(byteLength(p) <= 100);
  assert.equal(out.slice(1, -1).join(' '), long);
});

test('sanitizeNick and isValidNick follow the ircd charset', () => {
  assert.equal(sanitizeNick('alice'), 'alice');
  assert.equal(sanitizeNick('a.b@c d'), 'a_b_c_d');
  assert.equal(sanitizeNick(''), 'user');
  assert.equal(sanitizeNick('x'.repeat(40), 30).length, 30);
  assert.equal(isValidNick('bob-1_x'), true);
  assert.equal(isValidNick('bob!'), false);
  assert.equal(isValidNick(''), false);
  assert.equal(isValidNick('x'.repeat(31), 30), false);
  assert.equal(isValidNick(null), false);
});

test('normalizeChannelName', () => {
  assert.equal(normalizeChannelName('general'), '#general');
  assert.equal(normalizeChannelName('#Plan Budget'), '#Plan-Budget');
  assert.equal(normalizeChannelName('##a,b'), '#a-b');
  assert.equal(normalizeChannelName('  '), '');
  assert.equal(normalizeChannelName('#'), '');
  assert.equal(normalizeChannelName('a\u0007b'), '#ab');
  assert.equal(normalizeChannelName('x'.repeat(80)).length, 50);
  assert.equal(normalizeChannelName(undefined), '');
});

test('stripFormatting removes mIRC codes', () => {
  assert.equal(stripFormatting('\u0002bold\u0002 \u000304,02red\u0003 \u001ditalic\u000f'), 'bold red italic');
  assert.equal(stripFormatting('\u0004ff0000hex'), 'hex');
});

test('CTCP ACTION parsing', () => {
  assert.equal(parseAction('\u0001ACTION waves\u0001'), 'waves');
  assert.equal(parseAction('\u0001ACTION\u0001'), '');
  assert.equal(parseAction('\u0001ACTION no end'), 'no end');
  assert.equal(parseAction('plain'), null);
  assert.equal(isCtcp('\u0001VERSION\u0001'), true);
  assert.equal(isCtcp('hi'), false);
});

test('findMentions: start, after whitespace or punctuation', () => {
  assert.deepEqual(findMentions('@bob hi'), [{ nick: 'bob', start: 0, end: 4 }]);
  assert.deepEqual(
    findMentions('hey @alice, and (@carol-2) / "@d_e"!').map((m) => m.nick),
    ['alice', 'carol-2', 'd_e'],
  );
  assert.deepEqual(findMentions('ping:@x').map((m) => m.nick), ['x']);
});

test('findMentions: email addresses and handles are not mentions', () => {
  assert.deepEqual(findMentions('mail bob@example.com now'), []);
  assert.deepEqual(findMentions('first.last@host.org'), []);
  assert.deepEqual(findMentions('user+tag@x.io'), []);
  assert.deepEqual(findMentions('@me@mastodon.social'), []);
  assert.deepEqual(findMentions('a@@b'), []);
  assert.deepEqual(findMentions('@'), []);
  assert.deepEqual(findMentions('@' + 'x'.repeat(60)), []);
  assert.deepEqual(findMentions('end.@bob'), []);
});

test('findMentions offsets slice the original text', () => {
  const text = 'yo @Bob and @alice.';
  for (const m of findMentions(text)) assert.equal(text.slice(m.start, m.end), `@${m.nick}`);
});

test('mentionsNick is case-insensitive', () => {
  assert.equal(mentionsNick('hi @ALICE', 'alice'), true);
  assert.equal(mentionsNick('hi alice', 'alice'), false);
  assert.equal(mentionsNick('hi @alice2', 'alice'), false);
  assert.equal(mentionsNick('hi @alice', null), false);
});

test('safeHref allows only http(s)', () => {
  assert.equal(safeHref('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('data:text/html,x'), null);
  assert.equal(safeHref('http://'), null);
  assert.equal(safeHref('not a url'), null);
});

test('findLinks trims trailing punctuation and balances parens', () => {
  assert.deepEqual(findLinks('see https://example.com/x.').map((l) => l.href), ['https://example.com/x']);
  assert.deepEqual(
    findLinks('(https://en.wikipedia.org/wiki/Foo_(bar)) and http://a.test/b,').map((l) => l.href),
    ['https://en.wikipedia.org/wiki/Foo_(bar)', 'http://a.test/b'],
  );
  assert.deepEqual(findLinks('ftp://x.test javascript:alert(1) https:/broken'), []);
  const text = 'go https://x.test/"onmouseover=alert(1)';
  const [l] = findLinks(text);
  assert.equal(text.slice(l.start, l.end), 'https://x.test/');
});

test('tokenize produces text, link, and mention segments', () => {
  const segs = tokenize('hi @alice see https://x.test/@bob and @bob!', 'Alice');
  assert.deepEqual(segs, [
    { type: 'text', text: 'hi ' },
    { type: 'mention', text: '@alice', nick: 'alice', self: true },
    { type: 'text', text: ' see ' },
    { type: 'link', text: 'https://x.test/@bob', href: 'https://x.test/@bob' },
    { type: 'text', text: ' and ' },
    { type: 'mention', text: '@bob', nick: 'bob', self: false },
    { type: 'text', text: '!' },
  ]);
  assert.deepEqual(tokenize('<b>not html</b>'), [{ type: 'text', text: '<b>not html</b>' }]);
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize('@x', null)[0].self, false);
});

test('activeMentionQuery finds the token at the caret', () => {
  assert.deepEqual(activeMentionQuery('hi @al', 6), { start: 3, query: 'al' });
  assert.deepEqual(activeMentionQuery('@', 1), { start: 0, query: '' });
  assert.deepEqual(activeMentionQuery('hi @al there', 6), { start: 3, query: 'al' });
  assert.equal(activeMentionQuery('mail bob@ex', 11), null);
  assert.equal(activeMentionQuery('no mention', 10), null);
  assert.equal(activeMentionQuery('', 0), null);
  assert.equal(activeMentionQuery('@al ', 4), null);
});

test('filterMentionCandidates orders prefix matches first', () => {
  const nicks = ['bob', 'Alice', 'malachi', 'alex', 'alice'];
  assert.deepEqual(filterMentionCandidates(nicks, 'al'), ['alex', 'alice', 'malachi']);
  assert.deepEqual(filterMentionCandidates(nicks, ''), ['alex', 'alice', 'bob', 'malachi']);
  assert.deepEqual(filterMentionCandidates(nicks, 'zz'), []);
  assert.equal(filterMentionCandidates(['a1', 'a2', 'a3'], 'a', 2).length, 2);
});

test('applyMention inserts "@nick " and moves the caret', () => {
  assert.deepEqual(applyMention('hi @al', 6, 3, 'alice'), { text: 'hi @alice ', caret: 10 });
  assert.deepEqual(applyMention('hi @al there', 6, 3, 'alice'), { text: 'hi @alice there', caret: 10 });
  assert.deepEqual(applyMention('@alxyz rest', 3, 0, 'alice'), { text: '@alice rest', caret: 7 });
});
