// Integration: drive the controller against a fake socket through sign-in,
// join, send, history, DM, away, reconnect, and failure paths.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoffDelay, createClient, joinLines, MESSAGES, RECONNECT_MAX_MS, REGISTRATION_TIMEOUT_MS } from '../public/js/core/client.js';
import { getConversation, memberList, userAway } from '../public/js/core/state.js';
import { memoryStorage } from '../public/js/core/storage.js';
import { typersFor } from '../public/js/core/typing.js';
import { createFakeClock, socketFactory } from './helpers/fakes.mjs';

const LS = ':srv CAP * LS :cap-notify message-tags server-time account-tag batch away-notify sasl=PLAIN draft/chathistory';
const REQ = 'CAP REQ :sasl message-tags server-time account-tag batch away-notify draft/chathistory';
const HTTPS = { protocol: 'https:', host: 'chat.test' };

function makeClient(opts = {}) {
  const clock = createFakeClock();
  const sf = socketFactory();
  const storage = opts.storage || memoryStorage();
  const events = [];
  const client = createClient({
    config: { workspace: 'Org chat', ircUrl: '/irc', defaultChannels: ['#general'], allowInsecure: false, ...opts.config },
    location: opts.location || HTTPS,
    createSocket: sf.create,
    storage,
    timers: clock,
    now: clock.now,
    random: () => 1,
    pacing: opts.pacing || { limit: 10_000 },
  });
  client.subscribe((_s, ev) => events.push(ev));
  return { clock, sf, client, storage, events, state: client.state };
}

/** Run the CAP/SASL/registration exchange on socket `s`. */
function register(s, { nick = 'alice', ls = LS, ack = REQ.slice('CAP REQ :'.length), isupport = true } = {}) {
  s.open();
  assert.equal(s.last(), 'CAP LS 302');
  s.recv(ls);
  s.recv(`:srv CAP * ACK :${ack}`);
  assert.equal(s.last(), 'AUTHENTICATE PLAIN');
  s.recv('AUTHENTICATE +');
  s.recv(`:srv 900 * ${nick}!${nick}@dsc.local ${nick} :You are now logged in as ${nick}`);
  s.recv(':srv 903 * :SASL authentication successful');
  s.recv(`:srv 001 ${nick} :Welcome to DSC`);
  if (isupport) s.recv(`:srv 005 ${nick} CHATHISTORY=200 CHANMODES=b,,,nti PREFIX=(o)@ NICKLEN=30 :are supported by this server`);
}

function historyBatch(s, target, n, { start = 1, author = 'bob', baseTime = Date.parse('2026-12-28T09:00:00Z') } = {}) {
  s.recv(':srv BATCH +chathist draft/chathistory');
  for (let i = start; i < start + n; i++) {
    const t = new Date(baseTime + i * 1000).toISOString();
    s.recv(`@batch=chathist;msgid=dsc${i};time=${t} :${author}!${author}@dsc.local PRIVMSG ${target} :history ${i}`);
  }
  s.recv(':srv BATCH -chathist');
}

test('full session: sign in, join, history, send, mention, DM, away, paging', () => {
  const { clock, sf, client, state, events, storage } = makeClient();
  assert.equal(client.signIn('alice', 'pw'), true);
  assert.equal(state.connection.status, 'connecting');
  const s = sf.sockets[0];
  assert.equal(s.url, 'wss://chat.test/irc');
  assert.deepEqual(s.protocols, ['irc']);

  register(s);
  const sent = s.sent.join('\n');
  assert.match(sent, new RegExp(`^${REQ}$`, 'm'));
  assert.match(sent, /^AUTHENTICATE AGFsaWNlAHB3$/m);
  const iEnd = s.sent.indexOf('CAP END');
  assert.ok(iEnd > s.sent.indexOf('AUTHENTICATE AGFsaWNlAHB3'));
  assert.deepEqual(s.sent.slice(iEnd, iEnd + 3), ['CAP END', 'NICK alice', 'USER alice 0 * :alice']);
  assert.equal(state.connection.status, 'ready');
  assert.equal(state.registeredOnce, true);
  assert.equal(state.self.nick, 'alice');
  assert.ok(client.caps().includes('draft/chathistory'));
  assert.equal(s.last(), 'JOIN #general');

  // Password never lands in state or storage.
  assert.doesNotMatch(JSON.stringify(state, (k, v) => (v instanceof Map || v instanceof Set ? [...v] : v)), /"pw"/);
  for (const k of storage.keys()) assert.doesNotMatch(storage.getItem(k), /pw/);

  // JOIN → MODE, WHO, CHATHISTORY LATEST.
  let mark = s.sent.length;
  s.recv(':alice!alice@dsc.local JOIN :#general');
  assert.deepEqual(s.since(mark), ['MODE #general', 'WHO #general', 'CHATHISTORY LATEST #general * 50']);
  s.recv(':srv 332 alice #general :Welcome all');
  s.recv(':srv 353 alice = #general :@alice bob');
  s.recv(':srv 366 alice #general :End of /NAMES list');
  s.recv(':srv 324 alice #general +nt');
  s.recv(':srv 352 alice #general bob dsc.local srv bob G :0 realname');
  s.recv(':srv 352 alice #general alice dsc.local srv alice H@ :0 realname');
  s.recv(':srv 315 alice #general :End of /WHO list');
  const gen = getConversation(state, '#general');
  assert.equal(gen.topic, 'Welcome all');
  assert.equal(state.activeKey, '#general');
  assert.deepEqual(memberList(state, gen).map((m) => [m.nick, m.op, m.away]), [
    ['alice', true, false],
    ['bob', false, true],
  ]);
  assert.deepEqual(JSON.parse(storage.getItem(storage.keys()[0])), ['#general']);

  // History batch (50 lines: a full page, so older pages may exist).
  historyBatch(s, '#general', 50);
  assert.equal(gen.log.items.length, 50);
  assert.equal(gen.log.reachedStart, false);
  assert.equal(gen.log.items[0].msgid, 'dsc1');
  assert.equal(client.canLoadOlder('#general'), true);

  // Send two lines; no echo-message, so they are marked sent at once.
  mark = s.sent.length;
  assert.equal(client.sendMessage('#general', 'hello @bob\r\n\nsecond\u0007 line'), 2);
  assert.deepEqual(s.since(mark), ['PRIVMSG #general :hello @bob', 'PRIVMSG #general :second line']);
  const mine = gen.log.items.filter((m) => m.author === 'alice');
  assert.equal(mine.length, 2);
  assert.ok(mine.every((m) => !m.pending && !m.failed));

  // Incoming mention.
  s.recv('@msgid=dsc100;time=2026-12-28T12:00:05.000Z;account=bob :bob!bob@dsc.local PRIVMSG #general :hey @alice look https://x.test');
  const last = gen.log.items.at(-1);
  assert.equal(last.msgid, 'dsc100');
  assert.equal(last.account, 'bob');
  const mention = events.find((e) => e.type === 'mention');
  assert.equal(mention.target, '#general');

  // CTCP ACTION and other CTCP.
  s.recv(':bob!bob@dsc.local PRIVMSG #general :\u0001ACTION waves\u0001');
  assert.ok(gen.log.items.some((m) => m.kind === 'action' && m.text === 'waves'));
  const before = gen.log.items.length;
  s.recv(':bob!bob@dsc.local PRIVMSG alice :\u0001VERSION\u0001');
  assert.equal(gen.log.items.length, before);
  assert.equal(getConversation(state, 'bob'), null);

  // Older history page.
  mark = s.sent.length;
  assert.equal(client.loadOlder('#general'), true);
  assert.equal(client.loadOlder('#general'), false, 'no duplicate while loading');
  assert.deepEqual(s.since(mark), ['CHATHISTORY BEFORE #general msgid=dsc1 50']);
  assert.equal(gen.log.loadingOlder, true);
  historyBatch(s, '#general', 10, { start: -20, baseTime: Date.parse('2026-12-27T09:00:00Z') });
  assert.equal(gen.log.loadingOlder, false);
  assert.equal(gen.log.reachedStart, true);
  assert.equal(gen.log.items[0].text, 'history -20');
  assert.equal(client.loadOlder('#general'), false);

  // DM.
  mark = s.sent.length;
  assert.equal(client.openDm('@bob'), 'bob');
  assert.deepEqual(s.since(mark), ['WHO bob']);
  assert.equal(state.activeKey, 'bob');
  client.sendMessage('bob', 'psst');
  assert.equal(s.last(), 'PRIVMSG bob :psst');
  s.recv('@account=bob :bob!bob@dsc.local PRIVMSG alice :reply');
  const dm = getConversation(state, 'bob');
  assert.equal(dm.type, 'dm');
  assert.deepEqual(dm.log.items.map((m) => [m.author, m.text]), [['alice', 'psst'], ['bob', 'reply']]);
  assert.ok(events.some((e) => e.type === 'mention' && e.direct));

  // DM to an offline nick: 401.
  client.openDm('carol');
  client.sendMessage('carol', 'are you there');
  s.recv(':srv 401 alice carol :No such nick/channel');
  const carol = getConversation(state, 'carol');
  assert.equal(carol.log.items[0].failed, true);
  assert.equal(carol.log.items.at(-1).text, 'carol is not online.');
  assert.equal(client.openDm('bad nick!'), null);

  // Away: our own (305/306) and others (away-notify, 301).
  mark = s.sent.length;
  client.setAway('lunch');
  assert.equal(s.last(), 'AWAY :lunch');
  s.recv(':srv 306 alice :You have been marked as being away');
  assert.equal(state.self.away, true);
  assert.equal(state.self.awayMessage, 'lunch');
  client.setAway(null);
  assert.equal(s.last(), 'AWAY');
  s.recv(':srv 305 alice :You are no longer marked as being away');
  assert.equal(state.self.away, false);
  client.setAway('');
  assert.equal(s.last(), 'AWAY :Away');
  s.recv(':bob!bob@dsc.local AWAY');
  assert.equal(userAway(state, 'bob'), false);
  s.recv(':bob!bob@dsc.local AWAY :brb');
  assert.equal(userAway(state, 'bob'), true);
  s.recv(':srv 301 alice dave :in a meeting');
  assert.equal(userAway(state, 'dave'), true);

  // PING answered ahead of anything queued.
  s.recv('PING :tok123');
  assert.equal(s.last(), 'PONG :tok123');

  // Server notices are not conversations.
  const convs = state.conversations.size;
  s.recv(':srv NOTICE alice :*** server notice');
  assert.equal(state.conversations.size, convs);

  client.signOut();
  assert.equal(s.closed, true);
  assert.equal(client.hasCredentials(), false);
  assert.equal(state.registeredOnce, false);
  assert.equal(state.conversations.size, 0);
  clock.advance(120_000);
  assert.equal(sf.sockets.length, 1, 'no reconnect after sign-out');
});

test('echo-message: pending until echoed, then reconciled with msgid and time', () => {
  const { sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  const ls = `${LS} echo-message`;
  register(s, { ls, ack: `${REQ.slice('CAP REQ :'.length)} echo-message` });
  assert.ok(s.sent.includes(`${REQ} echo-message`));
  s.recv(':alice!alice@dsc.local JOIN :#general');
  client.sendMessage('#general', 'same');
  client.sendMessage('#general', 'same');
  const gen = getConversation(state, '#general');
  assert.deepEqual(gen.log.items.map((m) => m.pending), [true, true]);
  s.recv('@msgid=dsc7;time=2026-12-28T12:00:01.000Z;account=alice :alice!alice@dsc.local PRIVMSG #general :same');
  const confirmed = gen.log.items.find((m) => m.msgid === 'dsc7');
  assert.equal(confirmed.pending, false);
  assert.equal(confirmed.time, Date.parse('2026-12-28T12:00:01.000Z'));
  assert.equal(gen.log.items.filter((m) => m.pending).length, 1);
  s.recv('@msgid=dsc8;time=2026-12-28T12:00:02.000Z :alice!alice@dsc.local PRIVMSG #general :same');
  assert.equal(gen.log.items.filter((m) => m.pending).length, 0);
  assert.equal(gen.log.items.length, 2);
  // DM echo lands in the DM with the target nick.
  client.openDm('bob');
  client.sendMessage('bob', 'hi bob');
  s.recv('@msgid=dse-1 :alice!alice@dsc.local PRIVMSG bob :hi bob');
  const dm = getConversation(state, 'bob');
  assert.equal(dm.log.items.length, 1);
  assert.equal(dm.log.items[0].msgid, 'dse-1');
  // 404 fails the oldest pending message.
  client.sendMessage('#general', 'blocked');
  s.recv(':srv 404 alice #general :Cannot send to channel');
  assert.equal(gen.log.items.find((m) => m.text === 'blocked').failed, true);
});

test('outbound lines are paced below the flood limit', () => {
  const { clock, sf, client } = makeClient({ pacing: {} }); // default 24 / 10s
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  register(s);
  const count = () => s.sent.filter((l) => l.startsWith('PRIVMSG')).length;
  client.sendMessage('#general', Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n'));
  const firstWindow = s.sent.length;
  assert.equal(firstWindow, 24);
  clock.advance(10_000);
  assert.equal(s.sent.length, 48);
  clock.advance(10_000);
  assert.equal(count(), 40);
});

test('wrong password: 904 closes, shows Sign-in failed, drops credentials, no retry', () => {
  const { clock, sf, client, state } = makeClient();
  client.signIn('alice', 'wrong');
  const s = sf.sockets[0];
  s.open();
  s.recv(LS);
  s.recv(`:srv CAP * ACK :${REQ.slice('CAP REQ :'.length)}`);
  s.recv('AUTHENTICATE +');
  s.recv(':srv 904 * :SASL authentication failed');
  assert.equal(s.closed, true);
  assert.equal(state.connection.status, 'failed');
  assert.equal(state.connection.error, MESSAGES.authFailed);
  assert.match(state.connection.error, /^Sign-in failed/);
  assert.equal(client.hasCredentials(), false);
  assert.equal(state.registeredOnce, false);
  clock.advance(120_000);
  assert.equal(sf.sockets.length, 1);
});

test('TLS-required 904 shows a specific message', () => {
  const { sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  s.open();
  s.recv(LS);
  s.recv(`:srv CAP * ACK :${REQ.slice('CAP REQ :'.length)}`);
  s.recv(':srv 904 * :TLS required for authentication');
  assert.equal(state.connection.error, MESSAGES.tlsRequired);
  assert.match(state.connection.error, /Sign-in failed/);
});

test('refuses to send credentials over ws: unless allowInsecure', () => {
  const plain = { protocol: 'http:', host: '127.0.0.1:8080' };
  const a = makeClient({ location: plain });
  assert.equal(a.client.signIn('alice', 'pw'), false);
  assert.equal(a.sf.sockets.length, 0);
  assert.equal(a.state.connection.error, MESSAGES.insecure);

  const b = makeClient({ location: plain, config: { allowInsecure: true } });
  assert.equal(b.client.signIn('alice', 'pw'), true);
  assert.equal(b.sf.sockets[0].url, 'ws://127.0.0.1:8080/irc');

  const c = makeClient({ config: { ircUrl: 'ws://elsewhere.test/irc' } });
  assert.equal(c.client.signIn('alice', 'pw'), false);
  const d = makeClient({ config: { ircUrl: 'ftp://x/' } });
  assert.equal(d.client.signIn('alice', 'pw'), false);
  assert.match(d.state.connection.error, /unsupported/);
  const e = makeClient();
  assert.equal(e.client.signIn('', 'pw'), false);
  assert.equal(e.client.signIn('alice', ''), false);
});

test('server without SASL PLAIN is refused', () => {
  const { sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  s.open();
  s.recv(':srv CAP * LS :message-tags batch');
  assert.equal(state.connection.error, MESSAGES.noSasl);
  assert.equal(s.closed, true);
});

test('CAP NAK retries without optional caps, then sasl alone', () => {
  const { sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  s.open();
  s.recv(`${LS} echo-message`);
  assert.equal(s.last(), `${REQ} echo-message`);
  s.recv(`:srv CAP * NAK :${REQ.slice('CAP REQ :'.length)} echo-message`);
  assert.equal(s.last(), REQ);
  s.recv(`:srv CAP * NAK :${REQ.slice('CAP REQ :'.length)}`);
  assert.equal(s.last(), 'CAP REQ :sasl');
  s.recv(':srv CAP * ACK :sasl');
  assert.equal(s.last(), 'AUTHENTICATE PLAIN');
  s.recv(':srv CAP * NAK :x'); // ignored once past capreq
  const t = makeClient();
  t.client.signIn('alice', 'pw');
  const u = t.sf.sockets[0];
  u.open();
  u.recv(LS);
  u.recv(':srv CAP * NAK :a');
  u.recv(':srv CAP * NAK :a');
  u.recv(':srv CAP * NAK :a');
  assert.equal(t.state.connection.error, MESSAGES.noSasl);
  assert.equal(state.connection.status, 'authenticating');
});

test('ACK without sasl is refused; CAP DEL removes caps', () => {
  const { sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  s.open();
  s.recv(LS);
  s.recv(':srv CAP * ACK :batch');
  assert.equal(state.connection.error, MESSAGES.noSasl);

  const b = makeClient();
  b.client.signIn('alice', 'pw');
  register(b.sf.sockets[0]);
  b.sf.sockets[0].recv(':srv CAP alice DEL :batch');
  assert.ok(!b.client.caps().includes('batch'));
  assert.equal(b.client.canLoadOlder('#general'), false);
});

test('multiline CAP LS 302 is collected before CAP REQ', () => {
  const { sf, client } = makeClient();
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  s.open();
  s.recv(':srv CAP * LS * :cap-notify message-tags server-time account-tag');
  assert.equal(s.last(), 'CAP LS 302');
  s.recv(':srv CAP * LS :batch away-notify sasl=PLAIN draft/chathistory');
  assert.equal(s.last(), REQ);
});

test('nick taken at first sign-in is an error; account names are sanitized', () => {
  const { sf, client, state } = makeClient();
  client.signIn('a.lice', 'pw');
  assert.equal(state.self.nick, 'a_lice');
  const s = sf.sockets[0];
  s.open();
  s.recv(LS);
  s.recv(`:srv CAP * ACK :${REQ.slice('CAP REQ :'.length)}`);
  s.recv('AUTHENTICATE +');
  assert.match(s.last(), /^AUTHENTICATE /);
  assert.equal(Buffer.from(s.last().slice(13), 'base64').toString(), '\0a.lice\0pw');
  s.recv(':srv 903 * :SASL authentication successful');
  assert.ok(s.sent.includes('NICK a_lice'));
  s.recv(':srv 433 * a_lice :Nickname is already in use');
  assert.match(state.connection.error, /already in use/);
  assert.equal(client.hasCredentials(), false);

  const b = makeClient();
  b.client.signIn('alice', 'pw');
  const t = b.sf.sockets[0];
  t.open();
  t.recv(LS);
  t.recv(`:srv CAP * ACK :${REQ.slice('CAP REQ :'.length)}`);
  t.recv('AUTHENTICATE +');
  t.recv(':srv 903 * :ok');
  t.recv(':srv 432 * alice :Erroneous Nickname');
  assert.match(b.state.connection.error, /cannot be used/);
});

test('unexpected drop reconnects with backoff using in-memory credentials and rejoins', () => {
  const { clock, sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  register(s);
  s.recv(':alice!alice@dsc.local JOIN :#general');
  client.join('#extra', { focus: false });
  s.recv(':alice!alice@dsc.local JOIN :#extra');
  client.openDm('bob');
  client.setAway('gone');
  s.recv(':srv 306 alice :away');
  s.recv('ERROR :Closing Link: [x] (Ping timeout)');
  s.serverClose();
  assert.equal(state.connection.status, 'reconnecting');
  assert.equal(state.connection.retryInMs, 1000);
  assert.equal(state.registeredOnce, true);
  assert.equal(getConversation(state, '#general').joined, false);
  clock.advance(999);
  assert.equal(sf.sockets.length, 1);
  clock.advance(1);
  assert.equal(sf.sockets.length, 2);

  // Attempt 2 fails before opening; backoff doubles.
  sf.sockets[1].serverClose();
  assert.equal(state.connection.retryInMs, 2000);
  clock.advance(2000);
  const s3 = sf.sockets[2];
  register(s3);
  assert.ok(s3.sent.includes('AUTHENTICATE AGFsaWNlAHB3'));
  const after = s3.sent.slice(s3.sent.indexOf('USER alice 0 * :alice') + 1);
  assert.deepEqual(after.slice(0, 3), ['JOIN #general,#extra', 'WHO bob', 'AWAY :gone']);
  assert.equal(state.connection.status, 'ready');

  // Backoff resets after a good connection.
  s3.serverClose();
  assert.equal(state.connection.retryInMs, 1000);
  client.reconnectNow();
  assert.equal(sf.sockets.length, 4);
  client.signOut();
});

test('nick still held by our ghost while reconnecting: retry later', () => {
  const { clock, sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  register(sf.sockets[0]);
  sf.sockets[0].serverClose();
  clock.advance(1000);
  const s = sf.sockets[1];
  s.open();
  s.recv(LS);
  s.recv(`:srv CAP * ACK :${REQ.slice('CAP REQ :'.length)}`);
  s.recv('AUTHENTICATE +');
  s.recv(':srv 903 * :ok');
  s.recv(':srv 433 * alice :Nickname is already in use');
  assert.equal(state.connection.status, 'reconnecting');
  assert.equal(client.hasCredentials(), true);
  assert.equal(client._debug.retryNick, true);
  clock.advance(2000);
  assert.equal(sf.sockets.length, 3);
});

test('first connection failure returns to login with a message', () => {
  const { sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  sf.sockets[0].serverClose();
  assert.equal(state.connection.status, 'failed');
  assert.equal(state.connection.error, MESSAGES.unreachable);

  const b = makeClient();
  b.client.signIn('alice', 'pw');
  b.sf.sockets[0].open();
  b.clock.advance(REGISTRATION_TIMEOUT_MS);
  assert.equal(b.state.connection.error, MESSAGES.timeout);

  const c = makeClient();
  c.client.signIn('alice', 'pw');
  c.sf.sockets[0].open();
  c.sf.sockets[0].recv('ERROR :Closing Link: banned');
  c.sf.sockets[0].serverClose();
  assert.equal(c.state.connection.error, 'Closing Link: banned');

  const throwing = createClient({
    config: {},
    location: HTTPS,
    createSocket: () => {
      throw new Error('blocked');
    },
    timers: createFakeClock(),
  });
  throwing.signIn('a', 'b');
  assert.equal(throwing.state.connection.error, MESSAGES.unreachable);
});

test('channels: create private, invite, accept invite, topic, part, kick, list', () => {
  const { sf, client, state, storage } = makeClient();
  storage.setItem('ircd-chat:v1:channels:alice', JSON.stringify(['#remembered']));
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  register(s);
  assert.equal(s.last(), 'JOIN #general,#remembered');
  s.recv(':alice!alice@dsc.local JOIN :#general');

  // Create a private channel: JOIN then MODE +i.
  assert.equal(client.createChannel('Secret Plans', { isPrivate: true }), '#Secret-Plans');
  assert.equal(s.last(), 'JOIN #Secret-Plans');
  let mark = s.sent.length;
  s.recv(':alice!alice@dsc.local JOIN :#Secret-Plans');
  assert.deepEqual(s.since(mark).slice(0, 3), ['MODE #Secret-Plans', 'WHO #Secret-Plans', 'MODE #Secret-Plans +i']);
  assert.equal(state.activeKey, '#secret-plans');
  s.recv(':alice!alice@dsc.local MODE #Secret-Plans +i');
  assert.ok(getConversation(state, '#secret-plans').modes.has('i'));

  // Invite.
  assert.equal(client.invite('@bob', '#Secret-Plans'), true);
  assert.equal(s.last(), 'INVITE bob #Secret-Plans');
  s.recv(':srv 341 alice bob #Secret-Plans');
  assert.match(getConversation(state, '#secret-plans').log.items.at(-1).text, /Invited bob/);
  assert.equal(client.invite('not valid!', '#x'), false);
  s.recv(':srv 443 alice bob #Secret-Plans :is already on channel');
  assert.match(state.toasts.at(-1).text, /already in/);

  // 482 surfaces as readable errors, keyed by what we tried.
  client.setTopic('#general', 'New\r\ntopic\u0002!');
  assert.equal(s.last(), 'TOPIC #general :New topic!');
  s.recv(":srv 482 alice #general :You're not channel operator");
  assert.equal(state.toasts.at(-1).text, 'Only channel operators can change the topic in #general.');
  client.invite('bob', '#general');
  s.recv(":srv 482 alice #general :You're not channel operator");
  assert.match(state.toasts.at(-1).text, /invite people/);
  client.join('#general', { isPrivate: true });
  assert.equal(s.last(), 'MODE #general +i');
  s.recv(":srv 482 alice #general :You're not channel operator");
  assert.match(state.toasts.at(-1).text, /settings/);
  s.recv(":srv 482 alice #general :You're not channel operator");
  assert.match(state.toasts.at(-1).text, /channel operator in #general/);
  s.recv(':alice!alice@dsc.local TOPIC #general :ok now');
  assert.equal(getConversation(state, '#general').topic, 'ok now');
  s.recv(':srv 331 alice #general :No topic is set');
  assert.equal(getConversation(state, '#general').topic, '');
  s.recv(':dan!d@dsc.local JOIN :#general');
  s.recv(':alice!alice@dsc.local KICK #general dan :spam');
  assert.equal(getConversation(state, '#general').members.has('dan'), false);
  assert.match(getConversation(state, '#general').log.items.at(-1).text, /dan was removed by alice \(spam\)/);

  // Incoming invite and accept.
  s.recv(':bob!bob@dsc.local INVITE alice :#hidden');
  assert.equal(state.invites.length, 1);
  client.acceptInvite(state.invites[0].id);
  assert.equal(s.last(), 'JOIN #hidden');
  s.recv(':bob!bob@dsc.local INVITE carol :#elsewhere'); // not for us
  assert.equal(state.invites.length, 0);
  s.recv(':bob!bob@dsc.local INVITE alice :#later');
  client.dismissInvite(state.invites[0].id);
  assert.equal(state.invites.length, 0);
  client.acceptInvite(999);

  // Join errors.
  client.join('#closed');
  s.recv(':srv 473 alice #closed :Cannot join channel (+i)');
  assert.match(state.toasts.at(-1).text, /#closed is private/);
  s.recv(':srv 474 alice #b :Cannot join channel (+b)');
  s.recv(':srv 471 alice #f :Cannot join channel (+l)');
  s.recv(':srv 405 alice #g :You have joined too many channels');
  s.recv(':srv 403 alice #h :No such channel');
  assert.match(state.toasts.at(-1).text, /No such channel/);
  s.recv(':srv 442 alice #h :not on');
  assert.match(state.toasts.at(-1).text, /not in #h/);
  s.recv(':srv 417 alice :Input line too long');
  assert.match(state.toasts.at(-1).text, /too long/);
  s.recv('FAIL PRIVMSG SOMETHING :Generic failure');
  assert.equal(state.toasts.at(-1).text, 'Generic failure');
  assert.equal(client.join('  '), null);

  // Already joined: focus only.
  mark = s.sent.length;
  client.join('#general');
  assert.equal(s.sent.length, mark);
  assert.equal(state.activeKey, '#general');

  // LIST.
  client.listChannels();
  assert.equal(s.last(), 'LIST');
  s.recv(':srv 321 alice Channel :Users Name');
  s.recv(':srv 322 alice #general 2 :Welcome');
  s.recv(':srv 322 alice #empty 1 :');
  s.recv(':srv 323 alice :End of /LIST');
  assert.deepEqual(state.directory.items.map((i) => [i.channel, i.users, i.topic]), [
    ['#empty', 1, ''],
    ['#general', 2, 'Welcome'],
  ]);

  // Kicked: memory forgets the channel.
  s.recv(':bob!bob@dsc.local KICK #Secret-Plans alice :bye');
  assert.equal(getConversation(state, '#secret-plans').joined, false);
  assert.ok(!JSON.parse(storage.getItem('ircd-chat:v1:channels:alice')).includes('#Secret-Plans'));
  client.leave('#Secret-Plans'); // not joined: just closes locally
  assert.equal(getConversation(state, '#secret-plans'), null);

  // Leave (PART) and others' PART/QUIT/NICK/MODE.
  s.recv(':bob!bob@dsc.local JOIN :#general');
  s.recv(':alice!alice@dsc.local MODE #general +o bob');
  assert.equal(getConversation(state, '#general').members.get('bob').op, true);
  s.recv(':bob!bob@dsc.local NICK :rob');
  assert.ok(getConversation(state, '#general').members.has('rob'));
  s.recv(':rob!bob@dsc.local PART #general :later');
  s.recv(':carol!c@dsc.local QUIT :gone');
  client.leave('#general');
  assert.equal(s.last(), 'PART #general');
  s.recv(':alice!alice@dsc.local PART #general');
  assert.equal(getConversation(state, '#general'), null);
  assert.ok(!JSON.parse(storage.getItem('ircd-chat:v1:channels:alice')).includes('#general'));
  client.leave('#nothing');

  // DMs close locally.
  client.openDm('zoe');
  client.leave('zoe');
  assert.equal(getConversation(state, 'zoe'), null);
  client.setActive('#hidden');
});

test('history: error numerics, short pages, and no-history servers', () => {
  const { sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  register(s);
  s.recv(':alice!alice@dsc.local JOIN :#a');
  s.recv(':alice!alice@dsc.local JOIN :#b');
  assert.equal(s.last(), 'WHO #b'); // LATEST #b waits for #a
  s.recv(':srv 400 alice CHATHISTORY :Invalid parameters');
  assert.equal(s.last(), 'CHATHISTORY LATEST #b * 50');
  s.recv(":srv 442 alice #b :You're not on that channel");
  assert.equal(client._debug.history.active, null);
  // loadOlder with an empty log asks for LATEST.
  assert.equal(client.loadOlder('#a'), true);
  assert.equal(s.last(), 'CHATHISTORY LATEST #a * 50');
  s.recv('FAIL CHATHISTORY MESSAGE_ERROR #a :nope');
  assert.equal(client._debug.history.active, null);
  assert.equal(client.loadOlder('#zzz'), false);
  client.loadOlder('#a');
  s.recv(':srv 421 alice CHATHISTORY :Unknown command');
  assert.equal(client._debug.history.active, null);
  client.loadOlder('#a');
  s.recv(':srv 403 alice #a :No such channel');
  assert.equal(client._debug.history.active, null);
  assert.equal(getConversation(state, '#a').log.items.length, 0);

  // A server without draft/chathistory: no LATEST on join, auto-replay lines are live messages.
  const b = makeClient();
  b.client.signIn('alice', 'pw');
  const t = b.sf.sockets[0];
  register(t, {
    ls: ':srv CAP * LS :sasl=PLAIN message-tags server-time',
    ack: 'sasl message-tags server-time',
    isupport: false,
  });
  const mark = t.sent.length;
  t.recv(':alice!alice@dsc.local JOIN :#general');
  assert.deepEqual(t.since(mark), ['MODE #general', 'WHO #general']);
  t.recv('@msgid=dsc1;time=2026-12-28T10:00:00.000Z :bob!b@h PRIVMSG #general :replayed');
  t.recv('@msgid=dsc1;time=2026-12-28T10:00:00.000Z :bob!b@h PRIVMSG #general :replayed');
  assert.equal(getConversation(b.state, '#general').log.items.length, 1);
  assert.equal(b.client.loadOlder('#general'), false);
  assert.equal(b.client.canLoadOlder('#general'), false);
});

test('actions require a live connection', () => {
  const { sf, client, state } = makeClient();
  assert.equal(client.sendMessage('#x', 'hi'), 0);
  assert.match(state.toasts.at(-1).text, /Not connected/);
  assert.equal(client.sendMessage('', 'hi'), 0);
  client.listChannels();
  client.setTopic('#x', 't');
  client.setAway('x');
  assert.equal(client.invite('bob', '#x'), false);
  assert.equal(client.join('#x'), null);
  assert.equal(client.loadOlder('#x'), false);
  assert.equal(client.canLoadOlder('#x'), false);
  client.reconnectNow();
  client.toast('custom', 'info');
  client.dismissToast(state.toasts[0].id);
  assert.equal(client.isReady(), false);
  assert.equal(sf.sockets.length, 0);
  assert.equal(client.config.workspace, 'Org chat');
});

test('helpers: backoff and JOIN packing', () => {
  assert.equal(backoffDelay(0, () => 1), 1000);
  assert.equal(backoffDelay(0, () => 0), 500);
  assert.equal(backoffDelay(3, () => 1), 8000);
  assert.equal(backoffDelay(50, () => 1), RECONNECT_MAX_MS);
  const many = Array.from({ length: 60 }, (_, i) => `#channel-number-${i}`);
  const lines = joinLines(many);
  assert.ok(lines.length > 1);
  for (const l of lines) assert.ok(l.length <= 410, l);
  assert.deepEqual(lines.flatMap((l) => l.slice(5).split(',')), many);
  assert.deepEqual(joinLines([]), []);
});

test('listener errors do not break dispatch', () => {
  const logs = [];
  const clock = createFakeClock();
  const sf = socketFactory();
  const client = createClient({
    config: {},
    location: HTTPS,
    createSocket: sf.create,
    timers: clock,
    now: clock.now,
    logger: (...a) => logs.push(a[0]),
  });
  client.subscribe(() => {
    throw new Error('boom');
  });
  const unsub = client.subscribe(() => {});
  unsub();
  client.toast('x');
  assert.ok(logs.includes('listener error'));
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  s.open();
  s.send = () => {
    throw new Error('socket gone');
  };
  client._debug.pacer.enqueue('PING :x');
  assert.ok(logs.includes('send failed'));
});

test('group DM invite and error notices never show the raw #gdm- name', () => {
  const { sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  register(s);
  s.recv(':alice!alice@dsc.local JOIN :#general');
  s.recv(':srv BATCH +g draft/chathistory');
  s.recv(':srv BATCH -g');
  const gdm = '#gdm-d96a0f6d8f09';
  s.recv(`:alice!alice@dsc.local JOIN :${gdm}`);
  s.recv(':srv BATCH +h draft/chathistory');
  s.recv(':srv BATCH -h');
  s.recv(`:srv 341 alice bob ${gdm}`);
  const invited = getConversation(state, gdm).log.items.at(-1).text;
  assert.match(invited, /Invited bob/);
  assert.doesNotMatch(invited, /#gdm-/i);
  s.recv(`:srv 442 alice ${gdm} :not on`);
  assert.match(state.toasts.at(-1).text, /this group message/);
  assert.doesNotMatch(state.toasts.at(-1).text, /#gdm-/i);
  s.recv(`:srv 443 alice bob ${gdm} :already on channel`);
  assert.match(state.toasts.at(-1).text, /this group message/);
  assert.doesNotMatch(state.toasts.at(-1).text, /#gdm-/i);
  s.recv(`:srv 404 alice ${gdm} :Cannot send to channel`);
  const failed = getConversation(state, gdm).log.items.at(-1).text;
  assert.match(failed, /this group message/);
  assert.doesNotMatch(failed, /#gdm-/i);
});

test('sendLimit from config paces traffic and hasUnsent reports queued messages', () => {
  const { clock, sf, client } = makeClient({ pacing: {}, config: { sendLimit: 10 } });
  client.refreshPresence(); // not connected yet: nothing to send
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  register(s);
  assert.equal(client.hasUnsent(), false);
  for (let i = 0; i < 12; i++) client.sendMessage('bob', `line ${i}`);
  assert.equal(s.sent.length, 10);
  assert.equal(client.hasUnsent(), true);
  clock.advance(30_000);
  assert.equal(client.hasUnsent(), false);
});

test('typing: sendTyping emits +typing TAGMSGs (thread adds +draft/reply), best effort only', () => {
  const { sf, client, state } = makeClient();
  assert.equal(client.sendTyping('#general', 'active'), false, 'not connected: silent no-op');
  assert.equal(state.toasts.length, 0);
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  register(s);
  s.recv(':alice!alice@dsc.local JOIN #general');
  const n = s.sent.length;
  assert.equal(client.sendTyping('#general', 'active'), true);
  assert.equal(client.sendTyping('#general', 'paused'), true);
  assert.equal(client.sendTyping('#general', 'done', { replyTo: 'dsc1' }), true);
  assert.equal(client.sendTyping('bob', 'active'), true);
  assert.equal(client.sendTyping('#general', 'typing'), false);
  assert.equal(client.sendTyping('', 'active'), false);
  assert.equal(client.sendTyping('ALICE', 'active'), false, 'never to ourselves');
  const sent = s.since(n).filter((l) => l.includes('TAGMSG'));
  assert.deepEqual(sent, [
    '@+typing=active TAGMSG #general',
    '@+typing=paused TAGMSG #general',
    '@+typing=done;+draft/reply=dsc1 TAGMSG #general',
    '@+typing=active TAGMSG bob',
  ]);
  assert.equal(state.toasts.length, 0);
});

test('typing: a 401 for a DM typing TAGMSG is silent; the one for the message still shows', () => {
  const { clock, sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  register(s);
  client.openDm('carol');
  const carol = getConversation(state, 'carol');
  const offline = () => carol.log.items.filter((m) => m.text === 'carol is not online.').length;
  client.sendTyping('carol', 'active');
  client.sendMessage('carol', 'anyone there?');
  client.sendTyping('carol', 'done');
  s.recv(':srv 401 alice carol :No such nick/channel');
  assert.equal(offline(), 0);
  assert.ok(!carol.log.items[0].failed);
  s.recv(':srv 401 alice carol :No such nick/channel');
  assert.equal(offline(), 1);
  assert.equal(carol.log.items[0].failed, true);
  s.recv(':srv 401 alice carol :No such nick/channel');
  assert.equal(offline(), 1);

  // Delivered sends are settled by their echo or expire, so a later 401 counts.
  client.sendTyping('carol', 'active');
  s.recv('@+typing=active :alice!alice@dsc.local TAGMSG carol');
  client.sendMessage('carol', 'back?');
  s.recv('@msgid=dsc9 :alice!alice@dsc.local PRIVMSG carol :back?');
  s.recv('@msgid=dsc10 :alice!alice@dsc.local PRIVMSG carol :from another session');
  client.sendTyping('carol', 'active');
  clock.advance(20_000);
  s.recv(':srv 401 alice carol :No such nick/channel');
  assert.equal(offline(), 2);
});

test('typing: no message-tags, no typing sends and no toast', () => {
  const { sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  register(s, { ls: ':srv CAP * LS :server-time batch sasl=PLAIN', ack: 'sasl server-time batch' });
  const n = s.sent.length;
  assert.equal(client.sendTyping('#general', 'active'), false);
  assert.deepEqual(s.since(n), []);
  assert.equal(state.toasts.length, 0);
});

test('typing: inbound typers per conversation and thread, 7s expiry, self ignored', () => {
  const { clock, sf, client, state } = makeClient();
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  register(s);
  s.recv(':alice!alice@dsc.local JOIN #general');
  s.recv('@msgid=dsc1;account=bob :bob!bob@dsc.local PRIVMSG #general :root');
  const now = () => clock.now();
  const main = () => typersFor(state.typing, '#general', null, now());

  s.recv('@account=bob;+typing=active :bob!bob@dsc.local TAGMSG #general');
  assert.deepEqual(main(), ['bob']);
  s.recv('@+typing=active :alice!alice@dsc.local TAGMSG #general');
  assert.deepEqual(main(), ['bob'], 'our own echo is ignored');
  s.recv('@+typing=bogus :carol!carol@dsc.local TAGMSG #general');
  assert.deepEqual(main(), ['bob'], 'unknown status ignored');

  // Thread typing: tracked under the root, not the channel.
  s.recv('@+typing=active;+draft/reply=dsc1 :carol!carol@dsc.local TAGMSG #general');
  assert.deepEqual(typersFor(state.typing, '#general', 'dsc1', now()), ['carol']);
  assert.deepEqual(main(), ['bob']);
  assert.equal(getConversation(state, '#general').log.byMsgid.get('dsc1').reactions.length, 0, 'not a reaction');

  // DM typing lands on the sender's conversation.
  s.recv('@+typing=active :dan!dan@dsc.local TAGMSG alice');
  assert.deepEqual(typersFor(state.typing, 'dan', null, now()), ['dan']);

  // Bob keeps typing: his window moves out while the others expire at 7s.
  clock.advance(4000);
  s.recv('@+typing=active :bob!bob@dsc.local TAGMSG #general');
  clock.advance(3000);
  assert.deepEqual(typersFor(state.typing, '#general', 'dsc1', now()), [], 'carol expired');
  assert.deepEqual(typersFor(state.typing, 'dan', null, now()), []);
  assert.ok(![...state.typing.keys()].includes('dan'), 'expiry timer pruned the state');
  assert.deepEqual(main(), ['bob']);
  clock.advance(4000);
  assert.equal(state.typing.size, 0, 'bob expired 7s after his last active');

  // done / paused clear at once.
  s.recv('@+typing=active :bob!bob@dsc.local TAGMSG #general');
  s.recv('@+typing=done :bob!bob@dsc.local TAGMSG #general');
  assert.deepEqual(main(), []);
  s.recv('@+typing=active :bob!bob@dsc.local TAGMSG #general');
  s.recv('@+typing=paused :bob!bob@dsc.local TAGMSG #general');
  assert.deepEqual(main(), []);

  // Sending a message ends typing; a drop clears everything and the timer.
  s.recv('@+typing=active :bob!bob@dsc.local TAGMSG #general');
  s.recv('@msgid=dsc2 :bob!bob@dsc.local PRIVMSG #general :done typing');
  assert.deepEqual(main(), []);
  s.recv('@+typing=active :erin!erin@dsc.local TAGMSG #general');
  s.serverClose();
  assert.equal(state.typing.size, 0);
});
