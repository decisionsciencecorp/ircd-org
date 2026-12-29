// Slash commands: parsing, the composer palette, and each command against the
// real controller over a fake socket. Unknown and not-yet-shipped commands
// must never become a PRIVMSG.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../public/js/core/client.js';
import {
  activeSlashQuery,
  COMMANDS,
  completeCommand,
  filterCommands,
  findCommand,
  parseSlash,
  runSlash,
  SLASH_ERRORS,
} from '../public/js/core/slash.js';
import { getConversation } from '../public/js/core/state.js';
import { memoryStorage } from '../public/js/core/storage.js';
import { createComposer } from '../public/js/ui/composer.js';
import { messageNode } from '../public/js/ui/messages-view.js';
import { createFakeClock, socketFactory } from './helpers/fakes.mjs';
import { installMiniDom } from './helpers/mini-dom.mjs';

let uninstall;
before(() => {
  uninstall = installMiniDom();
});
after(() => uninstall());

// ---------------------------------------------------------------- controller fixture

const LS = ':srv CAP * LS :cap-notify message-tags server-time account-tag batch away-notify sasl=PLAIN draft/chathistory';
const ACK = 'sasl message-tags server-time account-tag batch away-notify draft/chathistory';

function connected({ ls = LS, ack = ACK } = {}) {
  const clock = createFakeClock();
  const sf = socketFactory();
  const client = createClient({
    config: { workspace: 'Org chat', ircUrl: '/irc', defaultChannels: ['#general'], allowInsecure: false },
    location: { protocol: 'https:', host: 'chat.test' },
    createSocket: sf.create,
    storage: memoryStorage(),
    timers: clock,
    now: clock.now,
    random: () => 1,
    pacing: { limit: 10_000 },
  });
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  s.open();
  s.recv(ls);
  s.recv(`:srv CAP * ACK :${ack}`);
  s.recv('AUTHENTICATE +');
  s.recv(':srv 900 * alice!alice@dsc.local alice :You are now logged in as alice');
  s.recv(':srv 903 * :SASL authentication successful');
  s.recv(':srv 001 alice :Welcome to DSC');
  s.recv(':srv 005 alice CHATHISTORY=200 PREFIX=(o)@ NICKLEN=30 :are supported by this server');
  s.recv(':alice!alice@dsc.local JOIN #general');
  const general = () => getConversation(client.state, '#general');
  const mark = () => s.sent.length;
  const since = (n) => s.sent.slice(n);
  const run = (text, extra = {}) =>
    runSlash(parseSlash(text), { client, conversation: extra.conversation === undefined ? general() : extra.conversation, ...extra });
  return { client, s, state: client.state, general, mark, since, run };
}

const privmsgs = (lines) => lines.filter((l) => /(^|\s)PRIVMSG\s/.test(l));

// ---------------------------------------------------------------- parsing

test('parseSlash: commands, escapes and plain messages', () => {
  assert.equal(parseSlash('hello'), null);
  assert.equal(parseSlash(' /not a command'), null, 'only a leading slash counts');
  assert.deepEqual(parseSlash('/away  out to lunch '), { name: 'away', args: 'out to lunch' });
  assert.deepEqual(parseSlash('/ME waves'), { name: 'me', args: 'waves' });
  assert.deepEqual(parseSlash('/leave'), { name: 'leave', args: '' });
  assert.deepEqual(parseSlash('/'), { name: '', args: '' });
  assert.deepEqual(parseSlash('//shrug'), { escaped: '/shrug' });
  assert.deepEqual(parseSlash('/me line one\nline two'), { name: 'me', args: 'line one\nline two' });
});

test('activeSlashQuery: open only while typing the command word', () => {
  assert.deepEqual(activeSlashQuery('/', 1), { start: 0, query: '' });
  assert.deepEqual(activeSlashQuery('/to', 3), { start: 0, query: 'to' });
  assert.equal(activeSlashQuery('/topic hi', 9), null, 'closed once arguments start');
  assert.equal(activeSlashQuery('hi /to', 6), null, 'not mid-message');
  assert.equal(activeSlashQuery('//x', 3), null, 'escape is not a command');
  assert.equal(activeSlashQuery('/to', 0), null);
  assert.deepEqual(activeSlashQuery('/to hi', 3), { start: 0, query: 'to' }, 'caret at the end of the word');
  assert.equal(activeSlashQuery('/topic', 2), null, 'caret inside the word');
});

test('filterCommands: prefix matches first, then substring; findCommand is case-insensitive', () => {
  assert.equal(filterCommands('').length, COMMANDS.length);
  assert.deepEqual(filterCommands('m').map((c) => c.name), ['me', 'msg', 'mute', 'dm', 'rename', 'remind']);
  assert.deepEqual(filterCommands('ve').map((c) => c.name), ['active', 'leave']);
  assert.deepEqual(filterCommands('zzz'), []);
  assert.equal(findCommand('TOPIC').name, 'topic');
  assert.equal(findCommand('bogus'), null);
  assert.equal(completeCommand(findCommand('topic')), '/topic ');
  assert.equal(completeCommand(findCommand('leave')), '/leave');
  for (const n of ['away', 'active', 'topic', 'invite', 'kick', 'leave', 'dm', 'msg', 'me', 'mute', 'dnd', 'status', 'remind']) {
    assert.ok(findCommand(n), `${n} is listed`);
  }
});

// ---------------------------------------------------------------- composer palette

function composerFixture({ onCommand } = {}) {
  const form = document.createElement('form');
  const input = document.createElement('textarea');
  const list = document.createElement('ul');
  const errorEl = document.createElement('div');
  errorEl.hidden = true;
  document.body.appendChild(form);
  form.appendChild(input);
  form.appendChild(list);
  form.appendChild(errorEl);
  input.value = '';
  input.scrollHeight = 20;
  input.setSelectionRange = (a, b) => {
    input.selectionStart = a;
    input.selectionEnd = b;
  };
  const sent = [];
  const commands = [];
  const inputs = [];
  const c = createComposer({
    form,
    input,
    list,
    getCandidates: () => ['bob', 'carol'],
    onSend: (t) => sent.push(t),
    onInput: (t) => inputs.push(t),
    onCommand:
      onCommand ||
      ((p) => {
        commands.push(p);
        return { ok: true };
      }),
    errorEl,
  });
  const type = (text, caret = text.length) => {
    input.value = text;
    input.selectionStart = input.selectionEnd = caret;
    input.dispatch('input');
  };
  const key = (k, extra = {}) => input.dispatch('keydown', { key: k, ...extra });
  const names = () => list.byTestid('slash-option').map((li) => li.dataset.command);
  return { c, input, list, errorEl, sent, commands, inputs, type, key, names };
}

test('palette: "/" opens the full list, typing filters it, Escape closes', () => {
  const f = composerFixture();
  f.type('/');
  assert.equal(f.list.hidden, false);
  assert.deepEqual(f.names(), COMMANDS.map((c) => c.name));
  const first = f.list.byTestid('slash-option')[0];
  assert.match(first.textContent, /\/away/);
  assert.match(first.textContent, /Set yourself away/);
  f.type('/to');
  assert.deepEqual(f.names(), ['topic']);
  f.type('/zzz');
  assert.equal(f.list.hidden, true, 'nothing matches: closed');
  f.type('/');
  f.key('Escape');
  assert.equal(f.list.hidden, true);
  assert.deepEqual(f.sent, []);
  // Not at the start: no palette.
  f.type('see /topic');
  assert.equal(f.names().length, 0);
});

test('palette: arrows move, Tab/Enter complete the command, args keep going', () => {
  const f = composerFixture();
  f.type('/m');
  assert.deepEqual(f.names(), ['me', 'msg', 'mute', 'dm', 'rename', 'remind']);
  f.key('ArrowDown');
  assert.equal(f.list.byTestid('slash-option')[1].getAttribute('aria-selected'), 'true');
  f.key('Tab');
  assert.equal(f.input.value, '/msg ');
  assert.equal(f.input.selectionStart, 5);
  assert.equal(f.list.hidden, true);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.commands, []);
  f.type('/m');
  f.key('ArrowUp');
  f.key('Enter');
  assert.equal(f.input.value, '/remind ', 'ArrowUp wraps to the last match');
  assert.deepEqual(f.commands, [], 'completing does not run');
  // Enter on a fully typed no-argument command runs it.
  f.type('/leave');
  f.key('Enter');
  assert.deepEqual(f.commands, [{ name: 'leave', args: '' }]);
  assert.equal(f.input.value, '');
  assert.deepEqual(f.sent, []);
});

test('composer: commands go to onCommand, never onSend; errors show inline and keep the text', () => {
  const f = composerFixture({
    onCommand: (p) => (p.name === 'bogus' ? { ok: false, error: SLASH_ERRORS.unknown('bogus') } : { ok: true }),
  });
  f.type('/bogus hello');
  f.key('Enter');
  assert.deepEqual(f.sent, [], 'never a chat message');
  assert.equal(f.errorEl.hidden, false);
  assert.match(f.errorEl.textContent, /Unknown command \/bogus/);
  assert.equal(f.input.getAttribute('aria-invalid'), 'true');
  assert.equal(f.input.value, '/bogus hello', 'kept so it can be fixed');
  f.type('/bogu');
  assert.equal(f.errorEl.hidden, true, 'editing clears the error');
  f.type('//shrug');
  f.key('Enter');
  assert.deepEqual(f.sent, ['/shrug'], '// sends a literal slash');
  f.type('hello');
  f.key('Enter');
  assert.deepEqual(f.sent, ['/shrug', 'hello']);
});

test('composer: without onCommand a slash line is refused inline, not sent', () => {
  const form = document.createElement('form');
  const input = document.createElement('textarea');
  const list = document.createElement('ul');
  const errorEl = document.createElement('div');
  form.appendChild(input);
  input.scrollHeight = 20;
  input.setSelectionRange = () => {};
  const sent = [];
  createComposer({ form, input, list, getCandidates: () => [], onSend: (t) => sent.push(t), errorEl });
  input.value = '/me waves';
  form.dispatch('submit');
  assert.deepEqual(sent, []);
  assert.match(errorEl.textContent, /not available/);
});

test('composer: mentions and :shortcode: still work beside the palette', () => {
  const f = composerFixture();
  f.type('hi @bo');
  assert.deepEqual(f.list.byTestid('mention-option').map((li) => li.dataset.nick), ['bob']);
  f.key('Enter');
  assert.equal(f.input.value, 'hi @bob ');
  // A mention inside /msg arguments is not a palette.
  f.type('/msg @ca');
  assert.deepEqual(f.list.byTestid('mention-option').map((li) => li.dataset.nick), ['carol']);
  assert.equal(f.names().length, 0);
});

// ---------------------------------------------------------------- commands against the controller

test('/away [msg] and /active send AWAY', () => {
  const t = connected();
  let n = t.mark();
  assert.deepEqual(t.run('/away out to lunch'), { ok: true });
  assert.deepEqual(t.since(n), ['AWAY :out to lunch']);
  n = t.mark();
  assert.deepEqual(t.run('/away'), { ok: true });
  assert.deepEqual(t.since(n), ['AWAY :Away']);
  n = t.mark();
  assert.deepEqual(t.run('/active'), { ok: true });
  assert.deepEqual(t.since(n), ['AWAY']);
});

test('/topic <text> sets the topic; needs a channel and text', () => {
  const t = connected();
  let n = t.mark();
  assert.deepEqual(t.run('/topic Ship it Friday'), { ok: true });
  assert.deepEqual(t.since(n), ['TOPIC #general :Ship it Friday']);
  n = t.mark();
  assert.equal(t.run('/topic').error, 'Usage: /topic <text>');
  t.client.openDm('bob', { focus: false });
  assert.equal(t.run('/topic hi', { conversation: getConversation(t.state, 'bob') }).error, SLASH_ERRORS.needsChannel('topic'));
  assert.equal(t.run('/topic hi', { conversation: null }).error, SLASH_ERRORS.noConversation);
  assert.deepEqual(privmsgs(t.since(n)), []);
  assert.deepEqual(t.since(n).filter((l) => l.startsWith('TOPIC')), []);
});

test('/invite <nick> sends INVITE; bad nick is an inline error', () => {
  const t = connected();
  let n = t.mark();
  assert.deepEqual(t.run('/invite @bob'), { ok: true });
  assert.deepEqual(t.since(n), ['INVITE bob #general']);
  n = t.mark();
  assert.equal(t.run('/invite').error, 'Usage: /invite <nick>');
  assert.equal(t.run('/invite b!ob').error, SLASH_ERRORS.badNick('b!ob'));
  assert.deepEqual(t.since(n), []);
});

test('/kick <nick> [reason] sends KICK; op error names the kick', () => {
  const t = connected();
  let n = t.mark();
  assert.deepEqual(t.run('/kick bob'), { ok: true });
  assert.deepEqual(t.since(n), ['KICK #general bob']);
  n = t.mark();
  assert.deepEqual(t.run('/kick bob please stop spamming'), { ok: true });
  assert.deepEqual(t.since(n), ['KICK #general bob :please stop spamming']);
  t.s.recv(':srv 482 alice #general :You\'re not channel operator');
  assert.match(t.state.toasts.at(-1).text, /Only channel operators can remove people from #general/);
  n = t.mark();
  assert.equal(t.run('/kick').error, 'Usage: /kick <nick> [reason]');
  assert.deepEqual(t.since(n), []);
});

test('/leave parts the channel (or uses the app leave flow)', () => {
  const t = connected();
  let n = t.mark();
  assert.deepEqual(t.run('/leave'), { ok: true });
  assert.deepEqual(t.since(n), ['PART #general']);
  const left = [];
  n = t.mark();
  assert.deepEqual(t.run('/leave', { leave: (c) => left.push(c.name) }), { ok: true });
  assert.deepEqual(left, ['#general']);
  assert.deepEqual(t.since(n), []);
  assert.equal(t.run('/leave', { conversation: null }).error, SLASH_ERRORS.noConversation);
});

test('/dm <nick> [text] opens and focuses the DM; text is sent there', () => {
  const t = connected();
  let n = t.mark();
  assert.deepEqual(t.run('/dm bob'), { ok: true });
  assert.equal(t.state.activeKey, 'bob');
  assert.deepEqual(privmsgs(t.since(n)), []);
  t.client.setActive('#general');
  n = t.mark();
  assert.deepEqual(t.run('/dm @carol hey there'), { ok: true });
  assert.equal(t.state.activeKey, 'carol');
  assert.deepEqual(privmsgs(t.since(n)), ['PRIVMSG carol :hey there']);
  assert.equal(t.run('/dm').error, 'Usage: /dm <nick> [message]');
  assert.equal(t.run('/dm #general').error, SLASH_ERRORS.badNick('#general'));
});

test('/msg <nick> <text> sends a DM without leaving the conversation', () => {
  const t = connected();
  t.client.setActive('#general');
  const n = t.mark();
  assert.deepEqual(t.run('/msg bob are you around?'), { ok: true });
  assert.deepEqual(privmsgs(t.since(n)), ['PRIVMSG bob :are you around?']);
  assert.equal(t.state.activeKey, '#general');
  assert.equal(getConversation(t.state, 'bob').log.items.at(-1).text, 'are you around?');
  assert.equal(t.run('/msg bob').error, 'Usage: /msg <nick> <message>');
});

test('/me <action> sends CTCP ACTION and renders as an action line', () => {
  const t = connected();
  const n = t.mark();
  assert.deepEqual(t.run('/me waves hello'), { ok: true });
  assert.deepEqual(t.since(n), ['PRIVMSG #general :\u0001ACTION waves hello\u0001']);
  const msg = t.general().log.items.at(-1);
  assert.equal(msg.kind, 'action');
  assert.equal(msg.text, 'waves hello');
  assert.doesNotMatch(msg.text, /\u0001|ACTION/);
  const node = messageNode(msg, true, { selfNick: 'alice' });
  assert.match(node.className, /\baction\b/);
  assert.match(node.byTestid('message-text')[0].textContent, /^alice waves hello/);
  assert.doesNotMatch(node.textContent, /\u0001|ACTION/);
  assert.equal(t.run('/me').error, 'Usage: /me <action>');
});

test('/me with echo-message reconciles to one action line; thread replies carry the reply tag', () => {
  const ls = ':srv CAP * LS :cap-notify message-tags server-time account-tag batch away-notify echo-message sasl=PLAIN draft/chathistory';
  const t = connected({ ls, ack: `${ACK} echo-message` });
  assert.ok(t.client.hasCap('echo-message'));
  t.run('/me dances');
  const before = t.general().log.items.length;
  assert.equal(t.general().log.items.at(-1).pending, true);
  t.s.recv('@msgid=dsc42;time=2026-12-29T10:00:00.000Z :alice!alice@dsc.local PRIVMSG #general :\u0001ACTION dances\u0001');
  const items = t.general().log.items;
  assert.equal(items.length, before, 'echo replaced the local copy');
  assert.equal(items.at(-1).kind, 'action');
  assert.equal(items.at(-1).msgid, 'dsc42');
  assert.equal(items.at(-1).pending, false);
  const n = t.mark();
  t.run('/me nods', { replyTo: 'dsc42' });
  assert.match(t.since(n)[0], /^@\S*dsc42\S* PRIVMSG #general :\u0001ACTION nods\u0001$/);
});

test('/bogus is an inline error and never a PRIVMSG', () => {
  const t = connected();
  const n = t.mark();
  const r = t.run('/bogus hello everyone');
  assert.equal(r.ok, false);
  assert.equal(r.error, SLASH_ERRORS.unknown('bogus'));
  assert.equal(t.run('/').error, SLASH_ERRORS.empty);
  assert.deepEqual(t.since(n), []);
  assert.equal(t.general().log.items.some((m) => /bogus/.test(m.text)), false);
});

test('/mute toggles mute and /dnd pauses or resumes, never posting', () => {
  const t = connected();
  const n = t.mark();
  const calls = [];
  let muted = false;
  const notify = {
    isOk: () => true,
    muteOf: () => ({ muted }),
    mute: (c) => calls.push(['mute', c.name]),
    unmute: (c) => calls.push(['unmute', c.name]),
    pauseNotifications: (id) => calls.push(['pause', id]),
    resumeNotifications: () => calls.push(['resume']),
  };
  const run = (text, ctx = {}) => runSlash(parseSlash(text), { client: t.client, conversation: t.general(), notify, ...ctx });
  assert.equal(run('/mute').ok, true);
  muted = true;
  assert.equal(run('/mute').ok, true);
  assert.equal(run('/dnd').ok, true);
  assert.equal(run('/dnd 30M').ok, true);
  assert.equal(run('/dnd off').ok, true);
  assert.deepEqual(calls, [['mute', '#general'], ['unmute', '#general'], ['pause', '1h'], ['pause', '30m'], ['resume']]);
  assert.equal(run('/mute', { conversation: null }).error, SLASH_ERRORS.noConversation);
  assert.equal(run('/mute now').error, SLASH_ERRORS.usage(findCommand('mute')));
  assert.equal(run('/dnd forever').error, SLASH_ERRORS.usage(findCommand('dnd')));
  for (const name of ['mute', 'dnd']) {
    assert.equal(run(`/${name}`, { notify: null }).error, SLASH_ERRORS.noSidecar(name));
    assert.equal(run(`/${name}`, { notify: { isOk: () => false } }).error, SLASH_ERRORS.noSidecar(name));
  }
  assert.equal(calls.length, 5);
  assert.deepEqual(t.since(n), []);
});

test('/status: needs the sidecar, sets, clears, opens the dialog, never posts', () => {
  const t = connected();
  const n = t.mark();
  assert.equal(findCommand('status').pending, undefined);
  // No sidecar (no profiles context, or it is down): a plain error.
  assert.equal(t.run('/status lunch').error, SLASH_ERRORS.noSidecar('status'));
  const calls = [];
  const profiles = {
    up: false,
    isOk() {
      return this.up;
    },
    setStatus: (s) => calls.push(['set', s]),
    clearStatus: () => calls.push(['clear']),
    openStatus: () => calls.push(['open']),
  };
  const run = (text) => runSlash(parseSlash(text), { client: t.client, conversation: t.general(), profiles });
  assert.equal(run('/status lunch').error, SLASH_ERRORS.noSidecar('status'));
  profiles.up = true;
  assert.deepEqual(run('/status :palm_tree: Out sick'), { ok: true });
  assert.deepEqual(run('/status 🍕 lunch'), { ok: true });
  assert.deepEqual(run('/status :party_parrot: launch'), { ok: true });
  assert.deepEqual(run('/status in a meeting'), { ok: true });
  assert.deepEqual(run('/status CLEAR'), { ok: true });
  assert.deepEqual(run('/status'), { ok: true });
  assert.equal(run(`/status ${'x'.repeat(121)}`).ok, false);
  assert.deepEqual(calls, [
    ['set', { emoji: '🌴', text: 'Out sick' }],
    ['set', { emoji: '🍕', text: 'lunch' }],
    ['set', { emoji: ':party_parrot:', text: 'launch' }],
    ['set', { emoji: '', text: 'in a meeting' }],
    ['clear'],
    ['open'],
  ]);
  assert.deepEqual(t.since(n), []);
  assert.equal(t.general().log.items.some((m) => /lunch|meeting/.test(m.text)), false);
});

test('a pending command errors inline', () => {
  const t = connected();
  const cmds = [{ name: 'later', args: '', description: 'x', pending: true }];
  assert.equal(filterCommands('lat', cmds)[0].name, 'later');
  // runSlash only knows the shipped list; pending entries are not in it.
  assert.equal(COMMANDS.some((c) => c.pending), false);
  assert.equal(t.run('/later').error, SLASH_ERRORS.unknown('later'));
});

test('offline: commands that need the server error inline instead of queueing', () => {
  const t = connected();
  const offline = {
    ...t.client,
    isReady: () => false,
  };
  const conversation = t.general();
  for (const text of ['/away x', '/active', '/topic x', '/invite bob', '/kick bob', '/me x', '/msg bob x']) {
    assert.equal(runSlash(parseSlash(text), { client: offline, conversation }).error, SLASH_ERRORS.notConnected, text);
  }
});

test('end to end: composer + runSlash never leaks /bogus or a stub as PRIVMSG', () => {
  const t = connected();
  const f = composerFixture({
    onCommand: (p) => runSlash(p, { client: t.client, conversation: t.general() }),
  });
  const n = t.mark();
  for (const text of ['/bogus hi', '/mute', '/dnd', '/status lunch', '/remind me x in 5 minutes', '/remind']) {
    f.type(text);
    f.key('Enter');
    assert.equal(f.errorEl.hidden, false, text);
  }
  assert.deepEqual(privmsgs(t.since(n)), []);
  assert.deepEqual(f.sent, []);
  f.type('/me waves');
  f.key('Enter');
  assert.equal(f.errorEl.hidden, true);
  assert.deepEqual(t.since(n), ['PRIVMSG #general :\u0001ACTION waves\u0001']);
});

test('/remind: parses, needs the sidecar, hands the reminder over, never posts', () => {
  const t = connected();
  const now = new Date(2026, 11, 29, 12, 0).getTime();
  const added = [];
  const reminders = { isOk: () => true, add: (r) => added.push(r) };
  const run = (text, extra = {}) => runSlash(parseSlash(text), { client: t.client, conversation: t.general(), reminders, now: () => now, ...extra });
  const n = t.mark();
  assert.deepEqual(run('/remind me to call Bob in 20 minutes'), { ok: true });
  assert.deepEqual(added, [{ text: 'call Bob', at: now + 20 * 60_000 }]);
  assert.equal(run('/remind me lunch at 13:00').ok, true);
  assert.equal(added[1].at, new Date(2026, 11, 29, 13, 0).getTime());
  assert.equal(run('/remind me x tomorrow').ok, true);
  assert.match(run('/remind').error, /^Usage: \/remind me/);
  assert.match(run('/remind me in 5 minutes').error, /^Say what/);
  assert.equal(run('/remind me x in 5 minutes', { reminders: null }).error, SLASH_ERRORS.noSidecar('remind'));
  assert.equal(run('/remind me x in 5 minutes', { reminders: { isOk: () => false } }).error, SLASH_ERRORS.noSidecar('remind'));
  assert.equal(added.length, 3);
  assert.deepEqual(privmsgs(t.since(n)), []);
  // Works without a conversation open, with the real clock.
  assert.equal(runSlash(parseSlash('/remind me x in 5 minutes'), { client: t.client, reminders }).ok, true);
});
