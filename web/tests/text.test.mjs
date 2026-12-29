import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byteLength } from '../public/js/core/irc.js';
import {
  activeMentionQuery,
  applyMention,
  BROADCAST_WORDS,
  broadcastConfirmText,
  broadcastKind,
  broadcastWordKind,
  composerLines,
  DEFAULT_BROADCAST_CONFIRM,
  filterMentionCandidates,
  filterMentionOptions,
  groupIndex,
  isGroupHandle,
  mentionOptions,
  mentionsViewer,
  needsBroadcastConfirm,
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

// ---------------------------------------------------------------- broadcasts and groups

test('broadcast words: @channel / @everyone are broadcasts, @here is here', () => {
  assert.deepEqual([...BROADCAST_WORDS], ['channel', 'everyone', 'here']);
  assert.equal(broadcastWordKind('Channel'), 'broadcast');
  assert.equal(broadcastWordKind('everyone'), 'broadcast');
  assert.equal(broadcastWordKind('HERE'), 'here');
  assert.equal(broadcastWordKind('channels'), null);
  assert.equal(broadcastKind('@here standup'), 'here');
  assert.equal(broadcastKind('@here and @channel'), 'broadcast', 'the stronger kind wins');
  assert.equal(broadcastKind('@Everyone!'), 'broadcast');
  assert.equal(broadcastKind('mail ops@channel.example or x@here'), null, 'email-like is not a mention');
  assert.equal(broadcastKind('@channelx'), null);
});

test('tokenize marks broadcasts and highlights them for recipients', () => {
  const segs = tokenize('@channel deploy, @here too, cc @bob', 'alice');
  const mentions = segs.filter((x) => x.type === 'mention');
  assert.deepEqual(
    mentions.map((m) => [m.nick, m.broadcast || null, m.self]),
    [['channel', 'broadcast', true], ['here', 'here', true], ['bob', null, false]],
  );
  // The sender is not a recipient of their own broadcast.
  const own = tokenize('@everyone hi', 'alice', { fromSelf: true })[0];
  assert.equal(own.broadcast, 'broadcast');
  assert.equal(own.self, false);
  // In a DM the word is an ordinary nick mention (of an account named `channel`).
  const dm = tokenize('@channel hi', 'alice', { channel: false })[0];
  assert.deepEqual(dm, { type: 'mention', text: '@channel', nick: 'channel', self: false });
  assert.equal(tokenize('@channel hi', 'channel', { channel: false })[0].self, true);
  // In a channel @channel never counts as a mention of an account named `channel`
  // just by name: it is a broadcast (and highlights for every member).
  const ch = tokenize('@channel', 'channel')[0];
  assert.equal(ch.broadcast, 'broadcast');
  // Email-like stays text.
  assert.deepEqual(tokenize('ops@channel.example'), [{ type: 'text', text: 'ops@channel.example' }]);
});

test('groups: handles, index, group mentions highlight members only', () => {
  assert.equal(isGroupHandle('on-call_1'), true);
  for (const bad of ['', 'channel', 'Here', 'a.b', 'x'.repeat(33), null]) assert.equal(isGroupHandle(bad), false, String(bad));
  const groups = groupIndex([
    { handle: 'Design', description: 'UI folks', members: ['Alice', 'bob'] },
    { handle: 'here', members: ['alice'] }, // reserved: ignored
    null,
  ]);
  assert.deepEqual([...groups.keys()], ['design']);
  assert.ok(groups.get('design').members.has('alice'));
  const seg = tokenize('ping @design', 'al_ice', { groups, selfAccount: 'alice' })[1];
  assert.equal(seg.group, 'Design');
  assert.equal(seg.self, true, 'member by account');
  assert.equal(tokenize('ping @design', 'carol', { groups })[1].self, false);
  assert.equal(tokenize('ping @design', 'bob', { groups, fromSelf: true })[1].self, false);
  assert.equal(tokenize('ping @unknown', 'bob', { groups })[1].group, undefined);
});

test('mentionsViewer: nick, account, channel broadcasts, and groups', () => {
  const groups = groupIndex([{ handle: 'ops', members: ['carol'] }]);
  const me = { nick: 'carol_', account: 'carol', groups };
  assert.equal(mentionsViewer('hi @carol_', me), true);
  assert.equal(mentionsViewer('hi @carol', me), true, 'account');
  assert.equal(mentionsViewer('@ops look', me), true, 'group');
  assert.equal(mentionsViewer('@channel look', { ...me, channel: true }), true);
  assert.equal(mentionsViewer('@here look', { ...me, channel: true }), true);
  assert.equal(mentionsViewer('@channel look', me), false, 'not in a DM');
  assert.equal(mentionsViewer('mail ops@channel.example', { ...me, channel: true }), false);
  assert.equal(mentionsViewer('@bob', { ...me, channel: true }), false);
});

test('autocomplete offers @channel, @here, @everyone, and group handles', () => {
  const opts = mentionOptions({
    nicks: ['bob', 'chen'],
    groups: [{ handle: 'design', description: 'UI folks', members: ['bob', 'carol'] }, { handle: 'ops', members: ['x'] }],
    channel: true,
  });
  assert.deepEqual(
    opts.map((o) => [o.value, o.type]),
    [['bob', 'nick'], ['chen', 'nick'], ['design', 'group'], ['ops', 'group'], ['channel', 'broadcast'], ['everyone', 'broadcast'], ['here', 'broadcast']],
  );
  assert.equal(opts[2].hint, 'UI folks (2)');
  assert.equal(opts[3].hint, 'Group, 1 person');
  assert.match(opts.find((o) => o.value === 'here').hint, /here/);
  // No broadcasts in a DM.
  assert.deepEqual(mentionOptions({ nicks: ['bob'], channel: false }).map((o) => o.value), ['bob']);
  // Filtering: exact, then prefix, then substring; people before groups before broadcasts.
  assert.deepEqual(filterMentionOptions(opts, 'ch').map((o) => o.value), ['chen', 'channel']);
  assert.deepEqual(filterMentionOptions(opts, 'here').map((o) => o.value), ['here']);
  // 'e': prefix `everyone` first, then substring matches by type, then name.
  assert.deepEqual(filterMentionOptions(opts, 'e').map((o) => o.value), ['everyone', 'chen', 'design', 'channel', 'here']);
  const empty = filterMentionOptions(opts, '', 20).map((o) => o.value);
  assert.deepEqual(empty, ['bob', 'chen', 'design', 'ops', 'channel', 'everyone', 'here']);
  assert.equal(filterMentionOptions(opts, '', 3).length, 3);
  // Duplicates (a nick equal to a group handle) keep the first.
  assert.deepEqual(
    filterMentionOptions(mentionOptions({ nicks: ['ops'], groups: [{ handle: 'ops', members: [] }] }), 'ops').map((o) => o.type),
    ['nick'],
  );
});

test('confirm threshold: @channel / @everyone at or above the member count asks first', () => {
  assert.equal(DEFAULT_BROADCAST_CONFIRM, 20);
  const big = { channel: true, memberCount: 20 };
  assert.equal(needsBroadcastConfirm('@channel deploy', big), true);
  assert.equal(needsBroadcastConfirm('@everyone deploy', big), true);
  assert.equal(needsBroadcastConfirm('@channel deploy', { channel: true, memberCount: 19 }), false);
  assert.equal(needsBroadcastConfirm('@here standup', big), false, '@here does not ask');
  assert.equal(needsBroadcastConfirm('hi @bob', big), false);
  assert.equal(needsBroadcastConfirm('@channel deploy', { ...big, channel: false }), false, 'not in a DM');
  assert.equal(needsBroadcastConfirm('@channel deploy', { channel: true, memberCount: 3, threshold: 3 }), true);
  assert.equal(needsBroadcastConfirm('@channel deploy', { channel: true, memberCount: 500, threshold: 0 }), false, '0 turns it off');
  assert.equal(needsBroadcastConfirm('ops@channel.example', big), false);
  assert.equal(broadcastConfirmText('@Everyone ship', 42, '#lab'), '@everyone will notify 42 people in #lab. Send anyway?');
});
