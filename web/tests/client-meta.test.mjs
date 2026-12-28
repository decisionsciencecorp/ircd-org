// Integration: thread replies, reactions, edits, deletes, and file messages
// through the IRC controller against a fake socket.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, MAX_REACTION_BYTES, MESSAGES } from '../public/js/core/client.js';
import { timelineItems, threadItems } from '../public/js/core/meta.js';
import { getConversation } from '../public/js/core/state.js';
import { memoryStorage } from '../public/js/core/storage.js';
import { createFakeClock, socketFactory } from './helpers/fakes.mjs';

const FULL_LS = ':srv CAP * LS :message-tags server-time account-tag batch sasl=PLAIN draft/chathistory echo-message';
const BARE_LS = ':srv CAP * LS :server-time batch sasl=PLAIN';

function makeClient({ ls = FULL_LS } = {}) {
  const clock = createFakeClock();
  const sf = socketFactory();
  const events = [];
  const client = createClient({
    config: { workspace: 'Org chat', ircUrl: '/irc', defaultChannels: [], allowInsecure: false },
    location: { protocol: 'https:', host: 'chat.test' },
    createSocket: sf.create,
    storage: memoryStorage(),
    timers: clock,
    now: clock.now,
    random: () => 1,
    pacing: { limit: 10_000 },
  });
  client.subscribe((_s, ev) => events.push(ev));
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  s.open();
  s.recv(ls);
  const req = s.sent.find((l) => l.startsWith('CAP REQ'));
  s.recv(`:srv CAP * ACK :${req.slice('CAP REQ :'.length)}`);
  s.recv('AUTHENTICATE +');
  s.recv(':srv 900 * alice!alice@dsc.local alice :You are now logged in as alice');
  s.recv(':srv 903 * :SASL authentication successful');
  s.recv(':srv 001 alice :Welcome');
  s.recv(':srv 005 alice CHATHISTORY=200 PREFIX=(o)@ :are supported');
  s.recv(':alice!alice@dsc.local JOIN #general');
  return { clock, client, s, events, state: client.state };
}

const of = (events, type) => events.filter((e) => e.type === type);

test('ready event fires on welcome; selfJoin and selfPart are emitted', () => {
  const { client, s, events } = makeClient();
  assert.equal(of(events, 'ready').length, 1);
  assert.deepEqual(of(events, 'selfJoin').map((e) => e.channel), ['#general']);
  assert.equal(client.hasCap('message-tags'), true);
  s.recv(':alice!alice@dsc.local PART #general :bye');
  assert.deepEqual(of(events, 'selfPart').map((e) => e.channel), ['#general']);
});

test('thread replies: tags in and out, reply counts, nested replies resolve to the root', () => {
  const { client, s, events, state } = makeClient();
  s.recv('@msgid=dsc1;account=bob :bob!bob@dsc.local PRIVMSG #general :root message');
  s.recv('@msgid=dsc2;account=bob;+draft/reply=dsc1 :bob!bob@dsc.local PRIVMSG #general :first reply');
  s.recv('@msgid=dsc3;account=carol;+draft/reply=dsc2 :carol!carol@dsc.local PRIVMSG #general :nested');
  const conv = getConversation(state, '#general');
  const root = conv.log.byMsgid.get('dsc1');
  assert.equal(root.replyCount, 2);
  assert.equal(conv.log.byMsgid.get('dsc3').replyTo, 'dsc1');
  assert.deepEqual(timelineItems(conv.log).map((m) => m.msgid), ['dsc1']);
  assert.deepEqual(threadItems(conv.log, 'dsc1').map((m) => m.msgid), ['dsc2', 'dsc3']);
  const inc = of(events, 'incoming');
  assert.equal(inc.length, 3);
  assert.equal(inc[1].msg.replyTo, 'dsc1');
  assert.equal(inc[0].channel, true);

  // Sending a reply tags every line; the echo reconciles the local copy.
  const n = s.sent.length;
  assert.equal(client.sendMessage('#general', 'my reply', { replyTo: 'dsc1' }), 1);
  assert.equal(s.since(n)[0], '@+draft/reply=dsc1 PRIVMSG #general :my reply');
  assert.equal(root.replyCount, 3);
  s.recv('@msgid=dsc4;account=alice;+draft/reply=dsc1 :alice!alice@dsc.local PRIVMSG #general :my reply');
  assert.equal(root.replyCount, 3, 'echo does not count twice');
  const mine = threadItems(conv.log, 'dsc1').at(-1);
  assert.equal(mine.msgid, 'dsc4');
  assert.equal(mine.pending, false);
  // A duplicate delivery is not counted either.
  s.recv('@msgid=dsc2;account=bob;+draft/reply=dsc1 :bob!bob@dsc.local PRIVMSG #general :first reply');
  assert.equal(root.replyCount, 3);
  assert.equal(of(events, 'incoming').length, 3);
});

test('DMs: incoming and echoed lines land in the peer conversation', () => {
  const { client, s, events, state } = makeClient();
  s.recv('@msgid=dse-1;account=bob :bob!bob@dsc.local PRIVMSG alice :hi alice');
  const inc = of(events, 'incoming').at(-1);
  assert.equal(inc.target, 'bob');
  assert.equal(inc.channel, false);
  client.openDm('bob');
  client.sendMessage('bob', 'hello back');
  s.recv('@msgid=dse-2;account=alice :alice!alice@dsc.local PRIVMSG bob :hello back');
  const conv = getConversation(state, 'bob');
  assert.deepEqual(conv.log.items.map((m) => m.msgid), ['dse-1', 'dse-2']);
});

test('reactions: send, echo, others, unreact, length limit, escaping', () => {
  const { client, s, events, state } = makeClient();
  s.recv('@msgid=dsc1;account=alice :alice!alice@dsc.local PRIVMSG #general :mine');
  s.recv('@msgid=dsc2;account=bob :bob!bob@dsc.local PRIVMSG #general :theirs');
  const conv = getConversation(state, '#general');
  const mine = conv.log.byMsgid.get('dsc1');

  let n = s.sent.length;
  assert.equal(client.react('#general', 'dsc2', '👍'), true);
  assert.equal(s.since(n)[0], '@+draft/react=👍;+draft/reply=dsc2 TAGMSG #general');
  const theirs = conv.log.byMsgid.get('dsc2');
  assert.deepEqual(theirs.reactions, [{ reaction: '👍', count: 1, accounts: ['alice'] }]);
  // Our own echo is idempotent.
  s.recv('@account=alice;+draft/react=👍;+draft/reply=dsc2 :alice!alice@dsc.local TAGMSG #general');
  assert.equal(theirs.reactions[0].count, 1);

  // Someone reacting to our message emits `reacted`.
  s.recv('@account=bob;+draft/react=🎉;+draft/reply=dsc1 :bob!bob@dsc.local TAGMSG #general');
  assert.equal(mine.reactions[0].count, 1);
  const r = of(events, 'reacted');
  assert.equal(r.length, 1);
  assert.equal(r[0].actor, 'bob');
  assert.equal(r[0].msg, mine);
  // A repeat does not emit again.
  s.recv('@account=bob;+draft/react=🎉;+draft/reply=dsc1 :bob!bob@dsc.local TAGMSG #general');
  assert.equal(of(events, 'reacted').length, 1);
  // Older tag spellings and unreact.
  s.recv('@account=bob;+unreact=🎉;+reply=dsc1 :bob!bob@dsc.local TAGMSG #general');
  assert.deepEqual(mine.reactions, []);

  // Removing our reaction.
  n = s.sent.length;
  assert.equal(client.react('#general', 'dsc2', '👍', { remove: true }), true);
  assert.equal(s.since(n)[0], '@+draft/unreact=👍;+draft/reply=dsc2 TAGMSG #general');
  assert.deepEqual(theirs.reactions, []);

  // Tag values are escaped.
  n = s.sent.length;
  client.react('#general', 'dsc2', 'a b;c');
  assert.equal(s.since(n)[0], '@+draft/react=a\\sb\\:c;+draft/reply=dsc2 TAGMSG #general');
  s.recv('@account=bob;+draft/react=x\\sy;+draft/reply=dsc2 :bob!bob@dsc.local TAGMSG #general');
  assert.ok(theirs.reactions.some((g) => g.reaction === 'x y'));

  // Too long, missing parts, typing-only TAGMSG, unknown target.
  assert.equal(client.react('#general', 'dsc2', 'x'.repeat(MAX_REACTION_BYTES + 1)), false);
  assert.equal(client.react('#general', '', '👍'), false);
  s.recv(`@account=bob;+draft/react=${'y'.repeat(40)};+draft/reply=dsc2 :bob!bob@dsc.local TAGMSG #general`);
  assert.ok(!theirs.reactions.some((g) => g.reaction.startsWith('yyy')));
  s.recv('@+typing=active :bob!bob@dsc.local TAGMSG #general');
  s.recv('@+draft/react=👍;+draft/reply=nope :bob!bob@dsc.local TAGMSG #general');
  s.recv('@+draft/react=👍 TAGMSG #general');
});

test('edits: own edits send a tagged PRIVMSG, others are ignored unless they are the author', () => {
  const { client, s, events, state } = makeClient();
  s.recv('@msgid=dsc1;account=alice :alice!alice@dsc.local PRIVMSG #general :typo heer');
  s.recv('@msgid=dsc2;account=bob :bob!bob@dsc.local PRIVMSG #general :bob says');
  s.recv('@msgid=dsc3;account=bob :bob!bob@dsc.local PRIVMSG #general :\x01ACTION waves\x01');
  const conv = getConversation(state, '#general');
  const n = s.sent.length;
  assert.equal(client.editMessage('#general', 'dsc1', 'typo here\nsecond line'), true);
  assert.equal(s.since(n)[0], '@+dsc/edit=dsc1 PRIVMSG #general :typo here second line');
  assert.equal(conv.log.byMsgid.get('dsc1').text, 'typo here second line');
  assert.equal(conv.log.byMsgid.get('dsc1').edited, true);
  // Not ours: nothing sent.
  assert.equal(client.editMessage('#general', 'dsc2', 'hijack'), false);
  assert.equal(client.editMessage('#general', 'dsc1', '   '), false);
  assert.equal(s.sent.length, n + 1);

  // The relayed edit from the author applies; it never becomes a message.
  const before = conv.log.items.length;
  s.recv('@msgid=dse-9;account=bob;+dsc/edit=dsc2 :bob!bob@dsc.local PRIVMSG #general :bob fixed');
  assert.equal(conv.log.byMsgid.get('dsc2').text, 'bob fixed');
  assert.equal(conv.log.items.length, before);
  // Edits of actions keep the action form.
  s.recv('@account=bob;+dsc/edit=dsc3 :bob!bob@dsc.local PRIVMSG #general :\x01ACTION waves hello\x01');
  assert.equal(conv.log.byMsgid.get('dsc3').text, 'waves hello');
  // A non-author edit is ignored.
  s.recv('@account=carol;+dsc/edit=dsc2 :carol!carol@dsc.local PRIVMSG #general :carol was here');
  assert.equal(conv.log.byMsgid.get('dsc2').text, 'bob fixed');
  assert.equal(of(events, 'incoming').filter((e) => e.msg.text === 'carol was here').length, 0);
});

test('deletes: own delete sends TAGMSG, non-author deletes are ignored', () => {
  const { client, s, state } = makeClient();
  s.recv('@msgid=dsc1;account=alice :alice!alice@dsc.local PRIVMSG #general :oops');
  s.recv('@msgid=dsc2;account=bob :bob!bob@dsc.local PRIVMSG #general :bob msg');
  const conv = getConversation(state, '#general');
  const n = s.sent.length;
  assert.equal(client.deleteMessage('#general', 'dsc2'), false);
  assert.equal(client.deleteMessage('#general', 'dsc1'), true);
  assert.equal(s.since(n)[0], '@+dsc/delete=dsc1 TAGMSG #general');
  assert.equal(conv.log.byMsgid.get('dsc1').deleted, true);
  assert.equal(client.deleteMessage('#general', 'dsc1'), false, 'already deleted');
  assert.equal(client.deleteMessage('#general', ''), false);
  s.recv('@account=carol;+dsc/delete=dsc2 :carol!carol@dsc.local TAGMSG #general');
  assert.equal(conv.log.byMsgid.get('dsc2').deleted, false);
  s.recv('@account=bob;+dsc/delete=dsc2 :bob!bob@dsc.local TAGMSG #general');
  assert.equal(conv.log.byMsgid.get('dsc2').deleted, true);
  assert.equal(conv.log.byMsgid.get('dsc2').text, '');
});

test('files: sendFile tags the line and echoes locally with the file', () => {
  const { client, s, state, events } = makeClient();
  const file = { id: 'a'.repeat(32), name: 'cat.png', mime: 'image/png', size: 10 };
  const n = s.sent.length;
  assert.equal(client.sendFile('#general', file, 'https://chat.test/api/v1/files/x', { replyTo: 'dsc1' }), true);
  assert.equal(s.since(n)[0], `@+dsc/file=${file.id};+draft/reply=dsc1 PRIVMSG #general :https://chat.test/api/v1/files/x`);
  const conv = getConversation(state, '#general');
  const local = conv.log.items.at(-1);
  assert.equal(local.file, file);
  assert.equal(local.pending, true);
  s.recv(`@msgid=dsc5;account=alice;+dsc/file=${file.id};+draft/reply=dsc1 :alice!alice@dsc.local PRIVMSG #general :https://chat.test/api/v1/files/x`);
  assert.equal(conv.log.items.at(-1).msgid, 'dsc5');
  assert.equal(conv.log.items.at(-1).file, file);
  // Incoming file messages carry fileId for resolution.
  s.recv(`@msgid=dsc6;account=bob;+dsc/file=${'b'.repeat(32)} :bob!bob@dsc.local PRIVMSG #general :https://x/y`);
  assert.equal(of(events, 'incoming').at(-1).msg.fileId, 'b'.repeat(32));
  assert.equal(client.sendFile('#general', {}, 'u'), false);
});

test('without message-tags: replies, reactions, edits, deletes, files are refused with a notice', () => {
  const { client, s, state } = makeClient({ ls: BARE_LS });
  s.recv(':alice!alice@dsc.local PRIVMSG #general :x');
  const n = s.sent.length;
  assert.equal(client.sendMessage('#general', 'r', { replyTo: 'dsc1' }), 0);
  assert.equal(client.react('#general', 'dsc1', '👍'), false);
  assert.equal(client.editMessage('#general', 'dsc1', 'x'), false);
  assert.equal(client.deleteMessage('#general', 'dsc1'), false);
  assert.equal(client.sendFile('#general', { id: 'f' }, 'u'), false);
  assert.equal(s.sent.length, n);
  assert.ok(state.toasts.some((t) => t.text === MESSAGES.noTags));
});

test('apply() returns the reducer result', () => {
  const { client, s } = makeClient();
  s.recv('@msgid=dsc1;account=bob :bob!bob@dsc.local PRIVMSG #general :x');
  const r = client.apply({ type: 'reaction', target: '#general', msgid: 'dsc1', reaction: '✅', account: 'carol' });
  assert.equal(r.changed, true);
  assert.equal(client.apply({ type: 'reaction', target: '#nope', msgid: 'dsc1', reaction: '✅', account: 'c' }), undefined);
});
