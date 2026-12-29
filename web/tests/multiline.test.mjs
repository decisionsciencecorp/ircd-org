// Multi-line messages (IRCv3 draft/multiline): planning, wire lines,
// reassembly, and the client's send / receive / history / edit / forward
// paths against a fake socket.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../public/js/core/client.js';
import { parseLine } from '../public/js/core/irc.js';
import {
  batchLines,
  combineLines,
  createMultilineAssembler,
  DEFAULT_MAX_BYTES,
  flattenText,
  multilineFailText,
  multilinePlan,
  needsBatch,
  normalizeMultiline,
  overLimitMessage,
  parseMultilineCap,
  splitWireLine,
  WIRE_LINE_BYTES,
} from '../public/js/core/multiline.js';
import { createPacer } from '../public/js/core/pacer.js';
import { getConversation } from '../public/js/core/state.js';
import { memoryStorage } from '../public/js/core/storage.js';
import { stripFormatting, tokenize } from '../public/js/core/text.js';
import { createFakeClock, socketFactory } from './helpers/fakes.mjs';

// ---------------------------------------------------------------- pure helpers

test('parseMultilineCap reads max-bytes and max-lines', () => {
  assert.deepEqual(parseMultilineCap('max-bytes=16384,max-lines=200'), { maxBytes: 16384, maxLines: 200 });
  assert.deepEqual(parseMultilineCap('max-bytes=4096'), { maxBytes: 4096, maxLines: Infinity });
  assert.deepEqual(parseMultilineCap(''), { maxBytes: DEFAULT_MAX_BYTES, maxLines: Infinity });
  assert.deepEqual(parseMultilineCap('max-bytes=x,max-lines=-3,other=1'), { maxBytes: DEFAULT_MAX_BYTES, maxLines: Infinity });
  assert.deepEqual(parseMultilineCap(undefined).maxBytes, DEFAULT_MAX_BYTES);
});

test('normalizeMultiline keeps paragraphs and drops controls and edge blanks', () => {
  assert.equal(normalizeMultiline('\n\n  hello  \r\n\r\nworld\t\n\n'), '  hello\n\nworld');
  assert.equal(normalizeMultiline('a\rb\u2028c'), 'a\nb\nc');
  assert.equal(normalizeMultiline('bo\u0002ld\u0000 \u0085x'), 'bold x');
  assert.equal(normalizeMultiline(' \n\t\n '), '');
  assert.equal(normalizeMultiline(null), '');
  assert.equal(normalizeMultiline('one\n\n\nthree'), 'one\n\n\nthree');
});

test('splitWireLine keeps every byte and prefers spaces', () => {
  const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
  const pieces = splitWireLine(words, 50);
  assert.equal(pieces.join(''), words, 'pieces join back exactly');
  for (const p of pieces) assert.ok(Buffer.byteLength(p) <= 50, p);
  assert.ok(pieces.slice(0, -1).every((p) => p.endsWith(' ')), 'breaks after a space');
  // No space: hard split, never inside a code point.
  const emoji = '😀'.repeat(30); // 4 bytes each
  const e = splitWireLine(emoji, 10);
  assert.equal(e.join(''), emoji);
  assert.ok(e.every((p) => Buffer.byteLength(p) <= 10 && !/�/.test(p)));
  // A whitespace-only piece folds into the one before it.
  const spaced = `${'a'.repeat(8)}${' '.repeat(12)}b`;
  const s = splitWireLine(spaced, 8);
  assert.equal(s.join(''), spaced);
  assert.ok(s.every((p) => p.trim()), 'no blank concat piece');
  assert.deepEqual(splitWireLine('', 8), []);
  assert.throws(() => splitWireLine('x', 2), /too small/);
  assert.deepEqual(splitWireLine('short'), ['short']);
});

test('multilinePlan: lines, concat pieces, blank lines, limits', () => {
  const long = 'x'.repeat(WIRE_LINE_BYTES + 10);
  const p = multilinePlan(`first\n\n${long}\nlast`, { maxBytes: 1000, maxLines: 10 });
  assert.equal(p.ok, true);
  assert.equal(p.text, `first\n\n${long}\nlast`);
  assert.deepEqual(
    p.lines.map((l) => [l.text.length, l.concat]),
    [[5, false], [0, false], [WIRE_LINE_BYTES, false], [10, true], [4, false]],
  );
  assert.equal(combineLines(p.lines), p.text, 'reassembles to the same value');
  assert.equal(p.lineCount, 5);

  const big = multilinePlan('y'.repeat(DEFAULT_MAX_BYTES + 616));
  assert.equal(big.ok, false);
  assert.equal(big.overBytes, 616);
  assert.equal(overLimitMessage(big), 'This message is 616 characters over the limit of 16,384. Shorten it to send it.');
  const wide = multilinePlan('é'.repeat(10), { maxBytes: 15 });
  assert.equal(overLimitMessage(wide, { maxBytes: 15 }), 'This message is 5 bytes over the limit of 15. Shorten it to send it.');
  const tall = multilinePlan('a\n'.repeat(12), { maxLines: 10 });
  assert.equal(tall.overLines, 2);
  assert.equal(overLimitMessage(tall, { maxLines: 10 }), 'This message is 2 lines over the limit of 10. Shorten it to send it.');
  assert.equal(overLimitMessage(multilinePlan('a\nb\nc', { maxLines: 2 }), { maxLines: 2 }), 'This message is 1 line over the limit of 2. Shorten it to send it.');
  assert.equal(overLimitMessage(p), '');
  const empty = multilinePlan(' \n ');
  assert.equal(empty.empty, true);
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.lines, []);
});

test('needsBatch: a line break or more than one line', () => {
  assert.equal(needsBatch('a\nb', 400), true);
  assert.equal(needsBatch('x'.repeat(401), 400), true);
  assert.equal(needsBatch('x'.repeat(400), 400), false);
});

test('batchLines frames a batch with tags on the opening line only', () => {
  const plan = multilinePlan(`  hello\n\nhow is ${'e'.repeat(4)}`, { lineBytes: 8 });
  const lines = batchLines('b1', 'PRIVMSG', '#lab', plan, { '+draft/reply': 'dsc41' });
  assert.equal(lines[0], '@+draft/reply=dsc41 BATCH +b1 draft/multiline #lab');
  assert.equal(lines[1], '@batch=b1 PRIVMSG #lab :  hello');
  assert.equal(lines[2], '@batch=b1 PRIVMSG #lab :');
  assert.equal(lines[3], '@batch=b1 PRIVMSG #lab :how is ');
  assert.equal(lines[4], '@batch=b1;draft/multiline-concat PRIVMSG #lab :eeee');
  assert.equal(lines.at(-1), 'BATCH -b1');
  assert.equal(batchLines('b2', 'PRIVMSG', 'bob', multilinePlan('a\nb'))[0], 'BATCH +b2 draft/multiline bob');
});

test('multilineFailText maps FAIL BATCH codes', () => {
  assert.match(multilineFailText(['BATCH', 'MULTILINE_MAX_BYTES', '16384', 'x']), /too long for the server \(at most 16,384 bytes\)/);
  assert.match(multilineFailText(['BATCH', 'MULTILINE_MAX_LINES', '200', 'x']), /too many lines for the server \(at most 200\)/);
  assert.match(multilineFailText(['BATCH', 'MULTILINE_MAX_LINES', 'x']), /too many lines for the server\. It/);
  assert.equal(
    multilineFailText(['BATCH', 'MULTILINE_INVALID', 'Invalid multiline batch with control characters']),
    'The server refused that multi-line message: Invalid multiline batch with control characters. It was not sent.',
  );
  assert.equal(multilineFailText(['BATCH', 'MULTILINE_INVALID', '']), 'The server refused that multi-line message. It was not sent.');
  assert.equal(multilineFailText(['BATCH', 'OTHER', 'x']), null);
  assert.equal(multilineFailText(['BATCH']), null);
});

test('assembler joins lines, concat pieces, and keeps the opening tags', () => {
  const a = createMultilineAssembler();
  const feed = (l) => a.feed(parseLine(l));
  assert.equal(feed(':srv BATCH +chathist draft/chathistory'), null, 'other batch types pass through');
  assert.equal(feed('@batch=chathist :bob!b@h PRIVMSG #lab :plain'), null);
  assert.equal(feed(':srv PING :x'), null);
  assert.equal(a.feed(null), null);
  assert.deepEqual(feed('@+draft/reply=dsc41;msgid=dsc4190;time=2026-12-29T10:00:00.000Z :alice!alice@dsc.local BATCH +ml42 draft/multiline #lab'), { message: null });
  assert.equal(a.pending, 1);
  feed('@batch=ml42 :alice!alice@dsc.local PRIVMSG #lab :  hello  ');
  feed('@batch=ml42 :alice!alice@dsc.local PRIVMSG #lab :');
  feed('@batch=ml42 :alice!alice@dsc.local PRIVMSG #lab :how is ');
  feed('@batch=ml42;draft/multiline-concat :alice!alice@dsc.local PRIVMSG #lab :everyone?');
  assert.deepEqual(feed('@batch=ml42 :alice!alice@dsc.local TAGMSG #lab'), { message: null }, 'other commands in the batch are dropped');
  const done = feed(':alice!alice@dsc.local BATCH -ml42');
  assert.equal(done.message.command, 'PRIVMSG');
  assert.equal(done.message.nick, 'alice');
  assert.deepEqual(done.message.params, ['#lab', '  hello  \n\nhow is everyone?']);
  assert.equal(done.message.tags.msgid, 'dsc4190');
  assert.equal(done.message.tags['+draft/reply'], 'dsc41');
  assert.equal(a.pending, 0);
  assert.equal(feed(':srv BATCH -ml42'), null, 'an unknown close passes through');

  // Empty batch, missing ref, and the receive guard.
  feed(':a!a@h BATCH +e draft/multiline #lab');
  assert.deepEqual(feed(':a!a@h BATCH -e'), { message: null });
  assert.equal(feed(':a!a@h BATCH + draft/multiline #lab'), null);
  feed(':a!a@h BATCH +g draft/multiline');
  feed(`@batch=g :a!a@h NOTICE bob :${'z'.repeat(60 * 1024)}`);
  feed(`@batch=g :a!a@h NOTICE bob :${'z'.repeat(8 * 1024)}`); // over the guard: dropped
  const g = feed(':a!a@h BATCH -g');
  assert.equal(g.message.command, 'NOTICE');
  assert.deepEqual([g.message.params[0], g.message.params[1].length], ['bob', 60 * 1024], 'target from the lines');
  feed(':a!a@h BATCH +r draft/multiline #lab');
  a.reset();
  assert.equal(a.pending, 0);
});

test('flattenText turns line breaks into spaces', () => {
  assert.equal(flattenText('one\n\ntwo  \r\n three\u2028four'), 'one two three four');
  assert.equal(flattenText(null), '');
});

test('stripFormatting and tokenize keep line breaks', () => {
  assert.equal(stripFormatting('a\r\nb\rc\n\u0002d'), 'a\nb\nc\nd');
  const segs = tokenize('hi @bob\n\nsee https://x.test/a\nbye', 'bob');
  assert.equal(segs.map((s) => s.text).join(''), 'hi @bob\n\nsee https://x.test/a\nbye');
  assert.ok(segs.some((s) => s.type === 'mention' && s.self));
  assert.ok(segs.some((s) => s.type === 'link' && s.href === 'https://x.test/a'));
});

test('pacer sends a group back to back and counts it once', () => {
  const sent = [];
  const clock = createFakeClock();
  const pacer = createPacer({ send: (l) => sent.push(l), now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, limit: 2, windowMs: 1000 });
  pacer.enqueueGroup(['B+', 'l1', 'l2', 'l3', 'B-']);
  pacer.enqueueGroup([]);
  pacer.enqueue('one');
  assert.deepEqual(sent, ['B+', 'l1', 'l2', 'l3', 'B-', 'one'], 'the group used one slot of two');
  pacer.enqueueGroup(['C+', 'C-']);
  assert.equal(pacer.pending(), 1, 'the window is full');
  clock.advance(1000);
  assert.deepEqual(sent.slice(-2), ['C+', 'C-']);
});

// ---------------------------------------------------------------- client

const ML_LS = ':srv CAP * LS :message-tags server-time account-tag batch sasl=PLAIN draft/chathistory echo-message draft/multiline=max-bytes=16384,max-lines=200';
const PLAIN_LS = ':srv CAP * LS :message-tags server-time account-tag batch sasl=PLAIN draft/chathistory echo-message';
const HTTPS = { protocol: 'https:', host: 'chat.test' };

function signedIn({ ls = ML_LS, nick = 'alice' } = {}) {
  const clock = createFakeClock();
  const sf = socketFactory();
  const client = createClient({
    config: { workspace: 'Org chat', ircUrl: '/irc', defaultChannels: [], allowInsecure: false },
    location: HTTPS,
    createSocket: sf.create,
    storage: memoryStorage(),
    timers: clock,
    now: clock.now,
    random: () => 1,
    pacing: { limit: 10_000 },
  });
  const events = [];
  client.subscribe((_s, ev) => events.push(ev));
  client.signIn(nick, 'pw');
  const s = sf.sockets[0];
  s.open();
  s.recv(ls);
  const req = s.sent.find((l) => l.startsWith('CAP REQ'));
  s.recv(`:srv CAP * ACK :${req.slice('CAP REQ :'.length)}`);
  s.recv('AUTHENTICATE +');
  s.recv(':srv 903 * :SASL authentication successful');
  s.recv(`:srv 001 ${nick} :Welcome`);
  s.recv(`:${nick}!${nick}@dsc.local JOIN #lab`);
  return { client, s, clock, events, state: client.state, req };
}

const sentSince = (s, n) => s.sent.slice(n);

test('client requests draft/multiline and sends multi-paragraph text as one batch', () => {
  const { client, s, state, req } = signedIn();
  assert.match(req, / batch /);
  assert.match(req, / draft\/multiline$/);
  assert.deepEqual(client.multilineLimits(), { maxBytes: 16384, maxLines: 200 });

  const n = s.sent.length;
  assert.equal(client.sendMessage('#lab', 'Hello team,\n\nfirst point\r\nsecond point\n\n'), 1);
  const out = sentSince(s, n);
  assert.deepEqual(out, [
    'BATCH +ml1 draft/multiline #lab',
    '@batch=ml1 PRIVMSG #lab :Hello team,',
    '@batch=ml1 PRIVMSG #lab :',
    '@batch=ml1 PRIVMSG #lab :first point',
    '@batch=ml1 PRIVMSG #lab :second point',
    'BATCH -ml1',
  ]);
  const conv = getConversation(state, '#lab');
  const own = conv.log.items.filter((m) => m.author === 'alice');
  assert.equal(own.length, 1, 'one local message');
  assert.equal(own[0].text, 'Hello team,\n\nfirst point\nsecond point');
  assert.equal(own[0].pending, true);

  // The echo (same batch, server tags on the opening line) settles it.
  s.recv('@msgid=dsc77;time=2026-12-28T12:00:01.000Z;account=alice :alice!alice@dsc.local BATCH +ml9 draft/multiline #lab');
  s.recv('@batch=ml9 :alice!alice@dsc.local PRIVMSG #lab :Hello team,');
  s.recv('@batch=ml9 :alice!alice@dsc.local PRIVMSG #lab :');
  assert.equal(conv.log.items.filter((m) => m.author === 'alice').length, 1, 'nothing shows before the batch closes');
  s.recv('@batch=ml9 :alice!alice@dsc.local PRIVMSG #lab :first point');
  s.recv('@batch=ml9 :alice!alice@dsc.local PRIVMSG #lab :second point');
  s.recv(':alice!alice@dsc.local BATCH -ml9');
  const after = conv.log.items.filter((m) => m.author === 'alice');
  assert.equal(after.length, 1);
  assert.equal(after[0].msgid, 'dsc77');
  assert.equal(after[0].pending, false);

  // A single short line is still one ordinary PRIVMSG.
  const m = s.sent.length;
  assert.equal(client.sendMessage('#lab', 'just one line  '), 1);
  assert.deepEqual(sentSince(s, m), ['PRIVMSG #lab :just one line']);
  assert.equal(client.sendMessage('#lab', ' \n '), 0, 'blank text sends nothing');
});

test('a 3000-character line is one batch of concat pieces', () => {
  const { client, s, state } = signedIn();
  const text = Array.from({ length: 700 }, (_, i) => `w${String(i).padStart(3, "0")}`).join(" ").slice(0, 2999) + "!";
  const n = s.sent.length;
  assert.equal(client.sendMessage('#lab', text), 1);
  const out = sentSince(s, n);
  assert.equal(out[0], 'BATCH +ml1 draft/multiline #lab');
  assert.equal(out.at(-1), 'BATCH -ml1');
  const body = out.slice(1, -1).map(parseLine);
  assert.equal(text.length, 3000);
  assert.ok(body.length >= 9);
  assert.ok(body.slice(1).every((l) => 'draft/multiline-concat' in l.tags), 'later pieces concat');
  assert.ok(body.every((l) => Buffer.byteLength(l.params[1]) <= 350));
  assert.equal(body.map((l) => l.params[1]).join(''), text);
  assert.equal(getConversation(state, '#lab').log.items.filter((m) => m.author === 'alice')[0].text, text);
});

test('over the limit: nothing is sent and the error says how much', () => {
  const { client, s, state } = signedIn();
  const text = 'z'.repeat(16384 + 100);
  assert.deepEqual(client.checkMessage('#lab', text), { ok: false, error: 'This message is 100 characters over the limit of 16,384. Shorten it to send it.' });
  assert.deepEqual(client.checkMessage('#lab', 'fine\nok'), { ok: true });
  const n = s.sent.length;
  assert.equal(client.sendMessage('#lab', text), 0);
  assert.equal(s.sent.length, n, 'never split silently');
  assert.match(state.toasts.at(-1).text, /100 characters over/);
  assert.equal(client.editMessage('#lab', 'dsc1', text), false);
  assert.equal(client.sendForward('#lab', 'dsc1', text), false);
  assert.equal(s.sent.length, n);
  assert.deepEqual(client.checkMessage(null, 'x'), { ok: true });
});

test('thread replies, edits, and forwards use the same batch path', () => {
  const { client, s, state } = signedIn();
  s.recv('@msgid=dsc5;time=2026-12-28T11:00:00.000Z :bob!bob@dsc.local PRIVMSG #lab :root');
  let n = s.sent.length;
  assert.equal(client.sendMessage('#lab', 'reply one\nreply two', { replyTo: 'dsc5' }), 1);
  assert.equal(s.sent[n], '@+draft/reply=dsc5 BATCH +ml1 draft/multiline #lab');
  assert.ok(s.sent.slice(n + 1).every((l) => !l.includes('+draft/reply')), 'client tags only on BATCH +');

  // Edit our own message with paragraphs.
  s.recv('@msgid=dsc6;time=2026-12-28T12:00:00.000Z;account=alice :alice!alice@dsc.local PRIVMSG #lab :old');
  n = s.sent.length;
  assert.equal(client.editMessage('#lab', 'dsc6', 'new\n\ntext'), true);
  assert.equal(s.sent[n], '@+dsc/edit=dsc6 BATCH +ml2 draft/multiline #lab');
  const conv = getConversation(state, '#lab');
  assert.equal(conv.log.byMsgid.get('dsc6').text, 'new\n\ntext');
  n = s.sent.length;
  assert.equal(client.editMessage('#lab', 'dsc6', 'short'), true);
  assert.deepEqual(sentSince(s, n), ['@+dsc/edit=dsc6 PRIVMSG #lab :short']);
  assert.equal(client.editMessage('#lab', 'dsc6', '  \n '), false);

  // An incoming edit batch replaces the text.
  s.recv('@+dsc/edit=dsc5;account=bob :bob!bob@dsc.local BATCH +ml3 draft/multiline #lab');
  s.recv('@batch=ml3 :bob!bob@dsc.local PRIVMSG #lab :root,');
  s.recv('@batch=ml3 :bob!bob@dsc.local PRIVMSG #lab :edited');
  s.recv(':bob!bob@dsc.local BATCH -ml3');
  assert.equal(conv.log.byMsgid.get('dsc5').text, 'root,\nedited');

  // Forward with a multi-line note; and without a note.
  n = s.sent.length;
  assert.equal(client.sendForward('#lab', 'dsc5', 'look\nat this'), true);
  assert.equal(s.sent[n], '@+dsc/quote=dsc5 BATCH +ml3 draft/multiline #lab');
  n = s.sent.length;
  assert.equal(client.sendForward('#lab', 'dsc5', ' '), true);
  assert.deepEqual(sentSince(s, n), ['@+dsc/quote=dsc5 PRIVMSG #lab :Forwarded a message']);
});

test('DM batches arrive as one message and count once for 401 tracking', () => {
  const { client, s, state, events } = signedIn();
  client.openDm('bob');
  s.recv('@msgid=dse-1;time=2026-12-28T12:00:02.000Z;account=bob :bob!bob@dsc.local BATCH +ml1 draft/multiline alice');
  s.recv('@batch=ml1 :bob!bob@dsc.local PRIVMSG alice :hi @alice');
  s.recv('@batch=ml1 :bob!bob@dsc.local PRIVMSG alice :');
  s.recv('@batch=ml1 :bob!bob@dsc.local PRIVMSG alice :second paragraph');
  s.recv(':bob!bob@dsc.local BATCH -ml1');
  const dm = getConversation(state, 'bob');
  assert.equal(dm.log.items.length, 1);
  assert.equal(dm.log.items[0].text, 'hi @alice\n\nsecond paragraph');
  assert.ok(events.some((e) => e.type === 'mention' && e.direct));

  // Sending to an offline peer: one 401 fails the one message.
  assert.equal(client.sendMessage('bob', 'a\nb'), 1);
  s.recv(':srv 401 alice bob :No such nick');
  const own = dm.log.items.filter((m) => m.author === 'alice');
  assert.equal(own.length, 1);
  assert.equal(own[0].failed, true);
});

test('CHATHISTORY replays nested multiline batches as one message each', () => {
  const { s, state, events } = signedIn();
  assert.ok(s.sent.some((l) => l.startsWith('CHATHISTORY LATEST #lab')));
  s.recv(':srv BATCH +chathist draft/chathistory');
  s.recv('@batch=chathist;msgid=dsc1;time=2026-12-28T09:00:01.000Z :bob!bob@dsc.local PRIVMSG #lab :plain');
  s.recv('@batch=chathist;msgid=dsc2;time=2026-12-28T09:00:02.000Z :bob!bob@dsc.local BATCH +ml7 draft/multiline #lab');
  s.recv('@batch=ml7 :bob!bob@dsc.local PRIVMSG #lab :para one');
  s.recv('@batch=ml7 :bob!bob@dsc.local PRIVMSG #lab :');
  s.recv('@batch=ml7 :bob!bob@dsc.local PRIVMSG #lab :para two');
  s.recv(':bob!bob@dsc.local BATCH -ml7');
  s.recv('@batch=chathist;msgid=dsc3;time=2026-12-28T09:00:03.000Z :bob!bob@dsc.local BATCH +ml8 draft/multiline #lab');
  s.recv(`@batch=ml8 :bob!bob@dsc.local PRIVMSG #lab :${'a'.repeat(350)}`);
  s.recv(`@batch=ml8;draft/multiline-concat :bob!bob@dsc.local PRIVMSG #lab :${'b'.repeat(50)}`);
  s.recv(':bob!bob@dsc.local BATCH -ml8');
  s.recv(':srv BATCH -chathist');
  const conv = getConversation(state, '#lab');
  const texts = conv.log.items.filter((m) => m.kind === 'privmsg').map((m) => [m.msgid, m.text]);
  assert.deepEqual(texts, [
    ['dsc1', 'plain'],
    ['dsc2', 'para one\n\npara two'],
    ['dsc3', `${'a'.repeat(350)}${'b'.repeat(50)}`],
  ]);
  const hist = events.find((e) => e.type === 'history');
  assert.deepEqual(hist.msgids, ['dsc1', 'dsc2', 'dsc3']);
});

test('FAIL BATCH MULTILINE_* fails the pending message with a readable reason', () => {
  const { client, s, state } = signedIn();
  client.sendMessage('#lab', 'a\nb');
  s.recv(':srv FAIL BATCH MULTILINE_MAX_BYTES 16384 :Multiline batch max-bytes exceeded');
  const conv = getConversation(state, '#lab');
  assert.equal(conv.log.items.find((m) => m.author === 'alice').failed, true);
  assert.match(conv.log.items.at(-1).text, /too long for the server/);

  // An edit batch refused: a toast (the edit was not a pending message).
  s.recv('@msgid=dsc6;account=alice :alice!alice@dsc.local PRIVMSG #lab :old');
  client.editMessage('#lab', 'dsc6', 'x\ny');
  s.recv(':srv FAIL BATCH MULTILINE_INVALID :Invalid multiline batch');
  assert.match(state.toasts.at(-1).text, /refused that multi-line message: Invalid multiline batch/);
  // Other FAILs are unchanged.
  s.recv(':srv FAIL BATCH OTHER :Something else');
  assert.equal(state.toasts.at(-1).text, 'Something else');
});

test('without draft/multiline: the old splitting and joining stay', () => {
  const { client, s, req } = signedIn({ ls: PLAIN_LS });
  assert.doesNotMatch(req, /multiline/);
  assert.equal(client.multilineLimits(), null);
  let n = s.sent.length;
  assert.equal(client.sendMessage('#lab', 'one\n\ntwo'), 2);
  assert.deepEqual(sentSince(s, n), ['PRIVMSG #lab :one', 'PRIVMSG #lab :two']);
  n = s.sent.length;
  client.sendMessage('#lab', '- a\n- b');
  assert.deepEqual(sentSince(s, n), ['PRIVMSG #lab :- a\u2028- b'], 'block markup keeps the encoded form');
  assert.deepEqual(client.checkMessage('#lab', 'z'.repeat(20000)), { ok: true }, 'no multiline limit to check');
  n = s.sent.length;
  s.recv('@msgid=dsc6;account=alice :alice!alice@dsc.local PRIVMSG #lab :old');
  client.editMessage('#lab', 'dsc6', 'x\ny');
  assert.deepEqual(sentSince(s, n), ['@+dsc/edit=dsc6 PRIVMSG #lab :x y']);
  n = s.sent.length;
  client.sendForward('#lab', 'dsc6', 'a\nb');
  assert.deepEqual(sentSince(s, n), ['@+dsc/quote=dsc6 PRIVMSG #lab :a b']);
});

test('CAP NAK retry drops draft/multiline with echo-message', () => {
  const clock = createFakeClock();
  const sf = socketFactory();
  const client = createClient({
    config: { workspace: 'Org chat', ircUrl: '/irc', defaultChannels: [], allowInsecure: false },
    location: HTTPS,
    createSocket: sf.create,
    storage: memoryStorage(),
    timers: clock,
    now: clock.now,
    random: () => 1,
  });
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  s.open();
  s.recv(ML_LS);
  assert.match(s.last(), /draft\/multiline$/);
  s.recv(':srv CAP * NAK :x');
  assert.equal(s.last(), 'CAP REQ :sasl message-tags server-time account-tag batch draft/chathistory');
});
