import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  activeConversation,
  canEditTopic,
  channelList,
  createState,
  dmList,
  ensureConversation,
  getConversation,
  isOp,
  memberList,
  parseModeChanges,
  reduce,
  userAway,
  userOffline,
} from '../public/js/core/state.js';

const T = Date.parse('2026-12-28T12:00:00Z');

function signedIn() {
  const s = createState();
  reduce(s, { type: 'signedIn', nick: 'alice', account: 'alice' });
  reduce(s, { type: 'registered', nick: 'alice', caps: ['batch'], isupport: { PREFIX: '(o)@', CHANMODES: 'b,,,nti' } });
  reduce(s, { type: 'connection', status: 'ready' });
  return s;
}

function joined(s, chan = '#general', others = ['bob']) {
  reduce(s, { type: 'join', channel: chan, nick: 'alice' });
  reduce(s, { type: 'names', channel: chan, names: [{ nick: 'alice', op: true }, ...others.map((n) => ({ nick: n, op: false }))] });
  reduce(s, { type: 'namesEnd', channel: chan });
  return getConversation(s, chan);
}

test('rev increments on every action; unknown actions throw', () => {
  const s = createState();
  const r = s.rev;
  reduce(s, { type: 'toast', text: 'x' });
  assert.equal(s.rev, r + 1);
  assert.throws(() => reduce(s, { type: 'nope' }));
});

test('registration state', () => {
  const s = signedIn();
  assert.equal(s.registeredOnce, true);
  assert.equal(s.self.nick, 'alice');
  assert.deepEqual(s.caps, ['batch']);
  reduce(s, { type: 'isupport', tokens: { NICKLEN: '30' } });
  assert.equal(s.isupport.NICKLEN, '30');
  reduce(s, { type: 'connection', status: 'failed', error: 'x' });
  assert.equal(s.registeredOnce, false);
  assert.equal(s.connection.error, 'x');
});

test('self JOIN creates the channel, focuses it, and NAMES fills members', () => {
  const s = signedIn();
  const c = joined(s);
  assert.equal(c.joined, true);
  assert.equal(s.activeKey, '#general');
  assert.deepEqual(memberList(s, c).map((m) => [m.nick, m.op]), [['alice', true], ['bob', false]]);
  assert.equal(isOp(s, c), true);
  // A second NAMES burst replaces the member set atomically.
  reduce(s, { type: 'names', channel: '#general', names: [{ nick: 'carol', op: false }] });
  assert.equal(c.members.size, 2); // not applied until 366
  reduce(s, { type: 'namesEnd', channel: '#general' });
  assert.deepEqual([...c.members.keys()], ['carol']);
  reduce(s, { type: 'namesEnd', channel: '#nowhere' });
});

test('focus moves to a newly joined channel only when asked', () => {
  const s = signedIn();
  joined(s, '#general');
  reduce(s, { type: 'join', channel: '#other', nick: 'alice' });
  assert.equal(s.activeKey, '#general');
  reduce(s, { type: 'join', channel: '#third', nick: 'alice', focus: true });
  assert.equal(s.activeKey, '#third');
  assert.deepEqual(channelList(s).map((c) => c.name), ['#general', '#other', '#third']);
});

test('JOIN/PART/KICK/QUIT/NICK keep members current', () => {
  const s = signedIn();
  const c = joined(s, '#general', []);
  reduce(s, { type: 'join', channel: '#general', nick: 'bob', account: 'bob' });
  reduce(s, { type: 'join', channel: '#general', nick: 'carol' });
  assert.equal(c.members.size, 3);
  assert.equal(s.users.get('bob').account, 'bob');
  reduce(s, { type: 'part', channel: '#general', nick: 'carol' });
  assert.equal(c.members.has('carol'), false);
  reduce(s, { type: 'nick', from: 'bob', to: 'Robert' });
  assert.equal(c.members.get('robert').nick, 'Robert');
  assert.equal(s.users.has('bob'), false);
  reduce(s, { type: 'kick', channel: '#general', nick: 'Robert', by: 'alice', reason: 'bye', time: T });
  assert.equal(c.members.has('robert'), false);
  assert.match(c.log.items.at(-1).text, /Robert was removed by alice \(bye\)/);
  reduce(s, { type: 'join', channel: '#general', nick: 'dave' });
  reduce(s, { type: 'quit', nick: 'dave' });
  assert.equal(c.members.has('dave'), false);
  assert.equal(s.users.get('dave').offline, true);
  reduce(s, { type: 'quit', nick: 'ghost' });
  reduce(s, { type: 'part', channel: '#missing', nick: 'x' });
  reduce(s, { type: 'kick', channel: '#missing', nick: 'x', by: 'y' });
});

test('self PART removes the conversation and picks another', () => {
  const s = signedIn();
  joined(s, '#a');
  joined(s, '#b');
  reduce(s, { type: 'setActive', name: '#b' });
  reduce(s, { type: 'part', channel: '#b', nick: 'alice' });
  assert.equal(getConversation(s, '#b'), null);
  assert.equal(s.activeKey, '#a');
  reduce(s, { type: 'part', channel: '#a', nick: 'alice' });
  assert.equal(s.activeKey, null);
});

test('being kicked keeps the channel with an explanation', () => {
  const s = signedIn();
  const c = joined(s);
  reduce(s, { type: 'kick', channel: '#general', nick: 'alice', by: 'bob', reason: 'bob', time: T });
  assert.equal(c.joined, false);
  assert.equal(c.members.size, 0);
  assert.equal(c.log.items.at(-1).text, 'You were removed from #general by bob');
});

test('self NICK change and DM rename', () => {
  const s = signedIn();
  reduce(s, { type: 'openDm', nick: 'bob' });
  assert.equal(s.activeKey, 'bob');
  reduce(s, { type: 'nick', from: 'bob', to: 'bobby' });
  assert.equal(getConversation(s, 'bobby').name, 'bobby');
  assert.equal(s.activeKey, 'bobby');
  reduce(s, { type: 'nick', from: 'alice', to: 'alice2' });
  assert.equal(s.self.nick, 'alice2');
  // A rename onto an existing conversation keeps both.
  reduce(s, { type: 'openDm', nick: 'x', focus: false });
  reduce(s, { type: 'openDm', nick: 'y', focus: false });
  reduce(s, { type: 'nick', from: 'x', to: 'y' });
  assert.ok(getConversation(s, 'x'));
});

test('MODE parsing with CHANMODES and PREFIX', () => {
  const isup = { CHANMODES: 'b,k,l,nti', PREFIX: '(o)@' };
  assert.deepEqual(parseModeChanges('+i', [], isup), [{ add: true, mode: 'i', param: null }]);
  assert.deepEqual(parseModeChanges('+o-i+b', ['bob', '*!*@x'], isup), [
    { add: true, mode: 'o', param: 'bob' },
    { add: false, mode: 'i', param: null },
    { add: true, mode: 'b', param: '*!*@x' },
  ]);
  assert.deepEqual(parseModeChanges('+l-l+k', ['5', 'key'], isup), [
    { add: true, mode: 'l', param: '5' },
    { add: false, mode: 'l', param: null },
    { add: true, mode: 'k', param: 'key' },
  ]);
  assert.deepEqual(parseModeChanges('+o', [], {}), [{ add: true, mode: 'o', param: null }]);
  assert.deepEqual(parseModeChanges('', []), []);
  assert.deepEqual(parseModeChanges('+n', [], { PREFIX: 'weird' }), [{ add: true, mode: 'n', param: null }]);
});

test('channel modes: +i lock, ops, 324 query', () => {
  const s = signedIn();
  const c = joined(s);
  assert.ok(c.modes.has('t')); // default until 324
  reduce(s, { type: 'modeIs', channel: '#general', modes: '+nti' });
  assert.deepEqual([...c.modes].sort(), ['i', 'n', 't']);
  reduce(s, { type: 'mode', channel: '#general', changes: parseModeChanges('-i+o', ['bob']) });
  assert.equal(c.modes.has('i'), false);
  assert.equal(c.members.get('bob').op, true);
  reduce(s, { type: 'mode', channel: '#general', changes: parseModeChanges('+b-o', ['x!*@*', 'alice']) });
  assert.equal(c.members.get('alice').op, false);
  assert.equal(c.modes.has('b'), false);
  reduce(s, { type: 'mode', channel: '#general', changes: [{ add: true, mode: 'o', param: null }] });
  reduce(s, { type: 'mode', channel: '#none', changes: [] });
  reduce(s, { type: 'modeIs', channel: '#none', modes: '+i' });
  reduce(s, { type: 'modeIs', channel: '#general', modes: '' });
  assert.equal(c.modes.size, 0);
});

test('topic and canEditTopic', () => {
  const s = signedIn();
  const c = joined(s);
  reduce(s, { type: 'topic', channel: '#general', topic: 'Welcome' });
  assert.equal(c.topic, 'Welcome');
  assert.equal(c.log.items.length, 0);
  reduce(s, { type: 'topic', channel: '#general', topic: 'New', by: 'bob', time: T });
  assert.match(c.log.items.at(-1).text, /bob set the topic: New/);
  reduce(s, { type: 'topic', channel: '#general', topic: '', by: 'bob', time: T });
  assert.match(c.log.items.at(-1).text, /bob cleared the topic/);
  assert.equal(canEditTopic(s, c), true); // op
  reduce(s, { type: 'mode', channel: '#general', changes: parseModeChanges('-o', ['alice']) });
  assert.equal(canEditTopic(s, c), false); // +t and not op
  reduce(s, { type: 'modeIs', channel: '#general', modes: '+n' });
  assert.equal(canEditTopic(s, c), true); // -t
  assert.equal(canEditTopic(s, null), false);
  assert.equal(isOp(s, null), false);
});

test('away tracking from away-notify, WHO, and 305/306', () => {
  const s = signedIn();
  const c = joined(s);
  reduce(s, { type: 'away', nick: 'bob', message: 'lunch' });
  assert.equal(userAway(s, 'bob'), true);
  assert.equal(memberList(s, c).find((m) => m.nick === 'bob').awayMessage, 'lunch');
  reduce(s, { type: 'away', nick: 'bob', message: null });
  assert.equal(userAway(s, 'bob'), false);
  reduce(s, { type: 'who', channel: '#general', nick: 'bob', away: true, op: true });
  assert.equal(userAway(s, 'bob'), true);
  assert.equal(c.members.get('bob').op, true);
  reduce(s, { type: 'who', channel: null, nick: 'zed', away: false });
  assert.equal(userAway(s, 'zed'), false);
  reduce(s, { type: 'who', channel: '#general', nick: 'alice', away: true });
  assert.equal(s.self.away, true);
  reduce(s, { type: 'selfAway', away: false });
  assert.equal(s.self.away, false);
  reduce(s, { type: 'selfAway', away: true, message: 'brb' });
  assert.equal(s.self.awayMessage, 'brb');
  assert.equal(userAway(s, 'alice'), true);
  reduce(s, { type: 'away', nick: 'alice', message: null });
  assert.equal(s.self.away, false);
});

test('messages, local echo, echo reconciliation, and send failures', () => {
  const s = signedIn();
  const c = joined(s);
  reduce(s, { type: 'message', target: '#general', convType: 'channel', author: 'bob', account: 'bob', text: 'hi', time: T, msgid: 'dsc1', tags: {} });
  reduce(s, { type: 'localEcho', id: 'local-1', target: '#general', text: 'yo', time: T + 1, pending: true });
  assert.equal(c.log.items.at(-1).pending, true);
  assert.equal(c.log.items.at(-1).author, 'alice');
  reduce(s, { type: 'echo', target: '#general', text: 'yo', msgid: 'dsc2', time: T + 2, tags: {} });
  assert.equal(c.log.items.at(-1).pending, false);
  assert.equal(c.log.items.at(-1).msgid, 'dsc2');
  assert.equal(c.log.items.length, 2);
  // An echo with no pending twin becomes a new message (own message from elsewhere).
  reduce(s, { type: 'echo', target: '#general', text: 'other tab', msgid: 'dsc3', time: T + 3, tags: {} });
  assert.equal(c.log.items.length, 3);
  // DM echo creates the DM.
  reduce(s, { type: 'echo', target: 'bob', text: 'dm', time: T + 4, tags: {} });
  assert.equal(getConversation(s, 'bob').type, 'dm');
  // Failure on a pending message.
  reduce(s, { type: 'localEcho', id: 'local-2', target: '#general', text: 'fail me', time: T + 5, pending: true });
  reduce(s, { type: 'sendFailed', target: '#general', reason: 'nope', time: T + 6 });
  const failed = c.log.items.find((m) => m.text === 'fail me');
  assert.equal(failed.failed, true);
  assert.equal(c.log.items.at(-1).text, 'nope');
  // Failure without echo-message marks the latest own unconfirmed message.
  reduce(s, { type: 'localEcho', id: 'local-3', target: '#general', text: 'sent', time: T + 7, pending: false });
  reduce(s, { type: 'sendFailed', target: '#general', time: T + 8 });
  assert.equal(c.log.items.find((m) => m.text === 'sent').failed, true);
  reduce(s, { type: 'sendFailed', target: '#missing' });
});

test('history action merges and detects the start', () => {
  const s = signedIn();
  const c = joined(s);
  reduce(s, { type: 'historyLoading', target: '#general' });
  assert.equal(c.log.loadingOlder, true);
  const msgs = Array.from({ length: 3 }, (_, i) => ({ msgid: `dsc${i}`, author: 'bob', text: `m${i}`, time: T + i }));
  reduce(s, { type: 'history', target: '#general', kind: 'latest', limit: 50, ok: true, messages: msgs });
  assert.equal(c.log.items.length, 3);
  assert.equal(c.log.reachedStart, true);
  assert.equal(c.log.loadingOlder, false);
  const c2 = joined(s, '#two');
  const full = Array.from({ length: 2 }, (_, i) => ({ msgid: `dsc${i}`, author: 'b', text: 'x', time: T + i }));
  reduce(s, { type: 'history', target: '#two', kind: 'latest', limit: 2, ok: true, messages: full });
  assert.equal(c2.log.reachedStart, false);
  reduce(s, { type: 'history', target: '#two', kind: 'before', limit: 2, ok: false, messages: [] });
  assert.equal(c2.log.reachedStart, true);
  reduce(s, { type: 'history', target: '#missing', ok: true, messages: [] });
  reduce(s, { type: 'historyLoading', target: '#missing' });
});

test('disconnect marks channels unjoined and fails pending messages', () => {
  const s = signedIn();
  const c = joined(s);
  reduce(s, { type: 'localEcho', id: 'l', target: '#general', text: 'x', time: T, pending: true });
  reduce(s, { type: 'connection', status: 'reconnecting', retryInMs: 1000 });
  assert.equal(c.joined, false);
  assert.equal(c.log.items[0].failed, true);
  assert.equal(s.connection.retryInMs, 1000);
  assert.equal(s.registeredOnce, true);
});

test('DMs, invites, directory, toasts, system lines, and reset', () => {
  const s = signedIn();
  joined(s);
  reduce(s, { type: 'openDm', nick: 'Zed' });
  reduce(s, { type: 'openDm', nick: 'amy', focus: false });
  assert.deepEqual(dmList(s).map((d) => d.name), ['amy', 'Zed']);
  assert.equal(activeConversation(s).name, 'Zed');
  assert.deepEqual(memberList(s, getConversation(s, 'zed')).map((m) => m.nick), ['alice', 'Zed']);
  reduce(s, { type: 'closeConversation', name: 'zed' });
  assert.equal(s.activeKey, '#general');
  reduce(s, { type: 'setActive', name: '#nope' });
  assert.equal(s.activeKey, '#general');

  reduce(s, { type: 'invite', channel: '#secret', from: 'bob' });
  reduce(s, { type: 'invite', channel: '#SECRET', from: 'bob' });
  assert.equal(s.invites.length, 1);
  reduce(s, { type: 'join', channel: '#secret', nick: 'alice' });
  assert.equal(s.invites.length, 0);
  reduce(s, { type: 'invite', channel: '#x', from: 'bob' });
  reduce(s, { type: 'dismissInvite', id: s.invites[0].id });
  assert.equal(s.invites.length, 0);

  reduce(s, { type: 'listStart' });
  assert.equal(s.directory.loading, true);
  reduce(s, { type: 'listItem', channel: '#b', users: 2, topic: '' });
  reduce(s, { type: 'listItem', channel: '#A', users: 1, topic: 't' });
  reduce(s, { type: 'listEnd' });
  assert.deepEqual(s.directory.items.map((i) => i.channel), ['#A', '#b']);
  assert.equal(s.directory.loading, false);

  for (let i = 0; i < 7; i++) reduce(s, { type: 'toast', text: `t${i}` });
  assert.equal(s.toasts.length, 5);
  reduce(s, { type: 'dismissToast', id: s.toasts[0].id });
  assert.equal(s.toasts.length, 4);

  reduce(s, { type: 'system', target: '#general', text: 'note', time: T });
  assert.equal(getConversation(s, '#general').log.items.at(-1).text, 'note');
  reduce(s, { type: 'system', target: '#nowhere', text: 'as toast', level: 'info' });
  assert.equal(s.toasts.at(-1).text, 'as toast');

  const rev = s.rev;
  reduce(s, { type: 'reset' });
  assert.equal(s.conversations.size, 0);
  assert.equal(s.self.nick, null);
  assert.ok(s.rev > rev);
});

test('selectors handle empty input', () => {
  const s = createState();
  assert.deepEqual(memberList(s, null), []);
  assert.equal(activeConversation(s), null);
  assert.equal(getConversation(s, null), null);
  const c = ensureConversation(s, 'bob');
  assert.equal(c.type, 'dm');
  assert.deepEqual(memberList(s, c).map((m) => m.nick), ['bob']);
  reduce(s, { type: 'message', target: '#c', convType: 'channel', author: 'x', text: 'hi', time: T });
  assert.equal(getConversation(s, '#c').type, 'channel');
});

test('presence is offline until seen, and WHO sweeps clear who left', () => {
  const s = signedIn();
  joined(s);
  assert.equal(userOffline(s, 'bob'), false);
  assert.equal(userOffline(s, 'nobody'), true);
  reduce(s, { type: 'openDm', nick: 'carol' });
  assert.equal(userOffline(s, 'carol'), true);
  reduce(s, { type: 'who', channel: null, nick: 'carol', away: true });
  assert.equal(userOffline(s, 'carol'), false);
  reduce(s, { type: 'whoEnd', mask: 'carol', seen: [] });
  assert.equal(userOffline(s, 'carol'), true);
  assert.equal(userAway(s, 'carol'), false);
  assert.equal(userOffline(s, 'bob'), false);
  reduce(s, { type: 'whoEnd', mask: '*', seen: ['alice'] });
  assert.equal(userOffline(s, 'bob'), true);
  assert.equal(userOffline(s, 'alice'), false);
  reduce(s, { type: 'away', nick: 'bob', message: null });
  assert.equal(userOffline(s, 'bob'), false);
  reduce(s, { type: 'whoEnd', mask: '*' });
  assert.equal(userOffline(s, 'bob'), true);
});
