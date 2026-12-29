// Slice 19: the alert rule (sidecar push decision order), levels, thread
// following, keywords (folding and matching parity with the sidecar's
// prefs.rs tests), the settings dialog's body, and the renderers that show
// keywords, keyword Activity items, and Follow actions.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import {
  ALERT_KINDS,
  alertBody,
  alertFor,
  alertKind,
  CONV_LEVEL_LABELS,
  DELIVERY_LABELS,
  DELIVERY_MODES,
  deliveryErrorText,
  DND_PRESETS,
  dndPresetLabel,
  effectiveLevel,
  emptyFollow,
  exceptionText,
  foldText,
  followsThread,
  keywordIn,
  keywordSegments,
  LEVEL_LABELS,
  matchesKeywords,
  MAX_KEYWORDS,
  mentionsMeDirectly,
  noteFollow,
  notifyExceptions,
  NOTIFY_LEVELS,
  parseKeywords,
  settingsBody,
  settingsForm,
  tzOffset,
  validHhmm,
} from '../public/js/core/notify-prefs.js';
import { messageActions, runMessageAction } from '../public/js/core/mobile.js';
import { notificationLink } from '../public/js/core/permalink.js';
import { threadEntry, createTriage } from '../public/js/core/triage.js';
import { createState, reduce } from '../public/js/core/state.js';
import { messageNode } from '../public/js/ui/messages-view.js';
import { renderActivity, renderThreads } from '../public/js/ui/panels.js';
import { profileCard } from '../public/js/ui/profile-ui.js';
import { createNotifySettings } from '../public/js/ui/notify-settings.js';
import { FakeElement, installMiniDom } from './helpers/mini-dom.mjs';
import { createFakeSidecar } from './helpers/fake-sidecar.mjs';

let uninstall;
before(() => {
  uninstall = installMiniDom();
});
after(() => uninstall());

const NOW = Date.parse('2026-12-29T12:00:00.000Z');

// ---------------------------------------------------------------- the rule

test('alertKind: the sidecar decision order (mention, followed reply, 1:1 DM, level all)', () => {
  assert.deepEqual(ALERT_KINDS, ['mention', 'reply', 'dm', 'message']);
  // 1. mention-like wins everywhere, even an unfollowed reply.
  assert.equal(alertKind({ mention: true, reply: true }), 'mention');
  assert.equal(alertKind({ mention: true, dm: true }), 'mention');
  // 2. followed reply with notify_threads.
  assert.equal(alertKind({ reply: true, follows: true }), 'reply');
  assert.equal(alertKind({ reply: true, follows: true, dm: true }), 'reply');
  assert.equal(alertKind({ reply: true, follows: true, notifyThreads: false }), null, 'channel thread with notify_threads off');
  // 3. 1:1 DM: top-level, or a reply in a followed thread (notify_threads off).
  assert.equal(alertKind({ dm: true }), 'dm');
  assert.equal(alertKind({ dm: true, reply: true, follows: true, notifyThreads: false }), 'dm');
  assert.equal(alertKind({ dm: true, reply: true, follows: false }), null, 'unfollowed DM thread');
  // 4. level all: top-level only.
  assert.equal(alertKind({ level: 'all' }), 'message');
  assert.equal(alertKind({ level: 'all', reply: true }), null, 'never an unfollowed reply');
  assert.equal(alertKind({ level: 'mentions' }), null);
  assert.equal(alertKind(), null);
});

test('alertFor: holds back for DND, desktop_mode none, and mutes (mute_mentions lets mention-like through)', () => {
  assert.equal(alertFor({ dm: true }), 'dm');
  assert.equal(alertFor({ mention: true }), 'mention', 'old callers still work');
  assert.equal(alertFor({}), null);
  assert.equal(alertFor({ dm: true, dnd: true }), null);
  assert.equal(alertFor({ mention: true, desktopMode: 'none' }), null);
  assert.equal(alertFor({ level: 'all', mute: { muted: true, muteMentions: true } }), null);
  assert.equal(alertFor({ mention: true, mute: { muted: true, muteMentions: true } }), 'mention');
  assert.equal(alertFor({ mention: true, mute: { muted: true, muteMentions: false } }), null);
  assert.equal(alertFor({ reply: true, follows: true, mute: { muted: true, muteMentions: true } }), null);
  assert.equal(alertFor({ dm: true, mute: null }), 'dm');
  assert.deepEqual(['dm', 'mention', 'reply', 'message', 'x'].map(alertBody), ['Sent you a message', 'Mentioned you', 'Replied in a thread', 'New message', 'Mentioned you']);
});

test('levels: override, then group DMs all, then the account default', () => {
  assert.deepEqual(NOTIFY_LEVELS, ['mentions', 'all']);
  assert.equal(effectiveLevel(null), 'mentions');
  assert.equal(effectiveLevel(null, { defaultLevel: 'all' }), 'all');
  assert.equal(effectiveLevel(null, { defaultLevel: 'loud' }), 'mentions');
  assert.equal(effectiveLevel(null, { groupDm: true }), 'all');
  assert.equal(effectiveLevel('mentions', { groupDm: true, defaultLevel: 'all' }), 'mentions');
  assert.equal(effectiveLevel('all'), 'all');
  assert.equal(effectiveLevel('bogus', { defaultLevel: 'all' }), 'all');
  assert.equal(LEVEL_LABELS.mentions, 'Direct messages and mentions');
  assert.equal(LEVEL_LABELS.all, 'Everything');
  assert.equal(CONV_LEVEL_LABELS.all, 'All new messages');
  assert.equal(CONV_LEVEL_LABELS.mentions, 'Just mentions');
});

// ---------------------------------------------------------------- following

test('following: explicit unfollow wins, then followed, then the sidecar\'s no, then the default rule', () => {
  const f = emptyFollow();
  assert.equal(followsThread(f, null), false);
  assert.equal(followsThread(f, 'r1'), false);
  assert.equal(followsThread(null, 'r1', { dm: true }), true);
  assert.equal(followsThread(f, 'r1', { rootMine: true }), true);
  assert.equal(followsThread(f, 'r1', { rootMentionsMe: true }), true);
  assert.equal(followsThread(f, 'r1', { replied: true }), true);

  assert.equal(noteFollow(f, 'r1', false), true);
  assert.equal(followsThread(f, 'r1', { dm: true, replied: true }), false, 'an explicit unfollow beats the default');
  assert.equal(noteFollow(f, 'r1', 'mention'), false, 'a mention does not undo an unfollow');
  assert.equal(noteFollow(f, 'r1', 'known', true), true);
  assert.equal(followsThread(f, 'r1'), true);
  assert.equal(noteFollow(f, 'r1', false), true);
  assert.equal(noteFollow(f, 'r1', 'reply'), true, 'replying undoes the unfollow');
  assert.equal(followsThread(f, 'r1'), true);

  assert.equal(noteFollow(f, 'r2', 'known', false), true);
  assert.equal(followsThread(f, 'r2', { rootMine: true }), false, 'the sidecar said no');
  assert.equal(noteFollow(f, 'r2', 'mention'), true);
  assert.equal(followsThread(f, 'r2'), true);
  assert.equal(noteFollow(f, 'r3', false), true);
  assert.equal(noteFollow(f, 'r3', 'known', false), false, 'a no keeps the explicit unfollow');
  assert.equal(noteFollow(f, 'r4', true), true);
  assert.equal(noteFollow(f, 'r4', true), false);
  assert.equal(noteFollow(f, 'r4', 'other'), false);
  assert.equal(noteFollow(null, 'r4', true), false);
  assert.equal(noteFollow(f, '', true), false);
  assert.ok(f.rev > 0);
});

test('following: direct @mentions only (no groups or broadcasts)', () => {
  assert.equal(mentionsMeDirectly('hi @Alice', { nick: 'alice' }), true);
  assert.equal(mentionsMeDirectly('hi @al', { nick: 'alice', account: 'al' }), true);
  assert.equal(mentionsMeDirectly('@channel @here', { nick: 'alice' }), false);
  assert.equal(mentionsMeDirectly('mail alice@example.com', { nick: 'alice' }), false);
  assert.equal(mentionsMeDirectly('@alice', {}), false);
  assert.equal(mentionsMeDirectly(null, { nick: 'alice' }), false);
});

test('reducer: your own replies (local and echoed) follow their thread', () => {
  const state = createState();
  noteFollow(state.side.follow, 'r1', false);
  reduce(state, { type: 'localEcho', id: 'l1', target: '#lab', text: 'hi', time: NOW, pending: true, replyTo: 'r1' });
  assert.equal(followsThread(state.side.follow, 'r1'), true);
  reduce(state, { type: 'echo', target: '#lab', text: 'other session', msgid: 'm2', time: NOW, tags: {}, account: 'alice', replyTo: 'r2' });
  assert.ok(state.side.follow.roots.has('r2'));
});

// ---------------------------------------------------------------- keywords

test('keywords: folding and whole-word matching match the sidecar test vectors', () => {
  const hit = (text, k) => matchesKeywords(text, k);
  assert.ok(hit('Time to DEPLOY now', ['deploy']));
  assert.ok(hit('deploy', ['deploy']));
  assert.ok(hit('(deploy)', ['deploy']));
  assert.ok(!hit('redeploy later', ['deploy']), 'whole words only');
  assert.ok(!hit('deployed', ['deploy']));
  assert.ok(!hit('deploy_now', ['deploy']), '_ is a word character');
  assert.ok(hit('the Release\n  Train leaves', ['release train']), 'whitespace folds');
  assert.ok(!hit('release trains', ['release train']));
  assert.ok(hit('learning c++ today', ['c++']), 'literal, not a pattern');
  assert.ok(hit('c++', ['C++']));
  assert.ok(!hit('cxx', ['c..']), 'never a regex');
  assert.ok(hit('a.b matches', ['a.b']));
  assert.ok(hit('Ünïcode rocks', ['ünïcode']), 'Unicode case folding');
  assert.ok(!hit('xÜnïcode', ['ünïcode']), 'Unicode letters are word characters');
  assert.ok(hit('日本語 テスト', ['日本語']));
  assert.ok(hit('\u0002bold\u0002 deploy', ['bold deploy']), 'formatting codes dropped');
  assert.ok(hit('redeploy then deploy', ['deploy']), 'a later occurrence counts');
  assert.ok(hit('emoji 😀deploy', ['deploy']), 'a non-word astral character is a boundary');
  assert.ok(!hit('𝐀deploy', ['deploy']), 'an astral letter is a word character');
  assert.ok(!hit('anything', []));
  assert.ok(!hit('anything', null));
  assert.ok(!keywordIn('text', ''));
  assert.equal(foldText('  A\tB  '), 'a b');
  assert.equal(foldText(null), '');
});

test('keywords: segments for highlighting keep the original spelling', () => {
  assert.deepEqual(keywordSegments('We DEPLOY  now, redeploy; Release\n Train!', ['deploy', 'release train']), [
    { text: 'We ', keyword: false },
    { text: 'DEPLOY', keyword: true },
    { text: '  now, redeploy; ', keyword: false },
    { text: 'Release\n Train', keyword: true },
    { text: '!', keyword: false },
  ]);
  assert.deepEqual(keywordSegments('no match', ['deploy']), [{ text: 'no match', keyword: false }]);
  assert.deepEqual(keywordSegments('', ['deploy']), []);
  assert.deepEqual(keywordSegments('x', []), [{ text: 'x', keyword: false }]);
  // Overlapping keywords merge into one highlight.
  assert.deepEqual(keywordSegments('big release train', ['release train', 'release', 'train', '  ']), [
    { text: 'big ', keyword: false },
    { text: 'release train', keyword: true },
  ]);
  // Case folding that changes length (İ lowercases to two code units).
  assert.deepEqual(keywordSegments('İstanbul deploy', ['deploy']), [
    { text: 'İstanbul ', keyword: false },
    { text: 'deploy', keyword: true },
  ]);
});

test('keywords: validation mirrors the sidecar (trim, collapse, 2-60, letter or digit, no repeats, at most 20)', () => {
  assert.deepEqual(parseKeywords([' Deploy ', 'release\ttrain', 'DEPLOY', 'c++', 'Ünïcode']), { keywords: ['Deploy', 'release train', 'c++', 'Ünïcode'] });
  assert.deepEqual(parseKeywords(['', '   ']), { keywords: [] }, 'blank editor lines are skipped');
  assert.match(parseKeywords(['a']).error, /2 to 60/);
  assert.match(parseKeywords(['x'.repeat(61)]).error, /2 to 60/);
  assert.deepEqual(parseKeywords(['é'.repeat(60)]).keywords.length, 1, 'counted in characters');
  assert.match(parseKeywords(['!!']).error, /letter or digit/);
  assert.match(parseKeywords(['a\u0003b']).error, /control/);
  assert.match(parseKeywords([5]).error, /text/);
  const many = Array.from({ length: MAX_KEYWORDS + 1 }, (_, i) => `word${i}`);
  assert.match(parseKeywords(many).error, /At most 20/);
  assert.deepEqual(parseKeywords(null), { keywords: [] });
});

// ---------------------------------------------------------------- the settings dialog

test('settings: form defaults, body, quiet hours (22:00-08:00 prefilled, equal times refused)', () => {
  assert.deepEqual(settingsForm(null), { level: 'mentions', threads: true, keywords: [], quietOn: false, quietStart: '22:00', quietEnd: '08:00' });
  assert.deepEqual(settingsForm({ notify_level: 'all', notify_threads: false, keywords: ['x1'], quiet_start: '23:00', quiet_end: '06:30' }), {
    level: 'all', threads: false, keywords: ['x1'], quietOn: true, quietStart: '23:00', quietEnd: '06:30',
  });
  const r = settingsBody({ level: 'all', threads: false, keywords: 'deploy\n\nRelease  Train', quietOn: true, quietStart: '22:00', quietEnd: '08:00' }, NOW);
  assert.deepEqual(r.body, { notify_level: 'all', notify_threads: false, keywords: ['deploy', 'Release Train'], quiet_start: '22:00', quiet_end: '08:00', quiet_tz: tzOffset(NOW) });
  assert.deepEqual(settingsBody({ quietOn: false }, NOW).body, { notify_level: 'mentions', notify_threads: true, keywords: [], quiet_start: null, quiet_end: null, quiet_tz: null });
  assert.match(settingsBody({ quietOn: true, quietStart: '22:00', quietEnd: '22:00' }, NOW).error, /different start and end/);
  assert.match(settingsBody({ quietOn: true, quietStart: '25:00', quietEnd: '08:00' }, NOW).error, /HH:MM/);
  assert.match(settingsBody({ keywords: ['a'] }, NOW).error, /2 to 60/);
  assert.match(settingsBody(null, NOW).body.notify_level, /mentions/);
  assert.equal(validHhmm(' 07:05 '), '07:05');
  assert.equal(validHhmm('7:05'), null);
});

test('settings: the quiet-hours preset shows the chosen times', () => {
  const quiet = DND_PRESETS.find((p) => p.id === 'quiet');
  assert.equal(dndPresetLabel(quiet, null), 'Quiet hours (22:00–08:00)');
  assert.equal(dndPresetLabel(quiet, { quiet_start: '23:30', quiet_end: '06:00' }), 'Quiet hours (23:30–06:00)');
  assert.equal(dndPresetLabel(DND_PRESETS[0], { quiet_start: '23:30', quiet_end: '06:00' }), '30 minutes');
  assert.equal(dndPresetLabel(null, null), '');
});

test('settings: exceptions list levels and mutes, sorted by title', () => {
  const levels = new Map([['#lab', { conv: '#lab', level: 'all' }], ['#gdm-x', { conv: '#gdm-x', level: 'mentions' }], ['#bad', { conv: '#bad', level: 'loud' }]]);
  const mutes = new Map([['bob', { muteMentions: true }], ['#lab', { muteMentions: false }]]);
  const rows = notifyExceptions({ levels, mutes, title: (l) => (l === '#gdm-x' ? 'carol, dave' : l) });
  assert.deepEqual(rows.map((r) => [r.conv, r.title, r.level, r.muted]), [
    ['@bob', '@bob', null, true],
    ['#lab', '#lab', 'all', true],
    ['#gdm-x', 'carol, dave', 'mentions', false],
  ]);
  assert.equal(exceptionText(rows[0]), 'Muted, mentions notify');
  assert.equal(exceptionText(rows[1]), 'All new messages · Muted');
  assert.equal(exceptionText(rows[2]), 'Just mentions');
  assert.deepEqual(notifyExceptions(), []);
});

test('delivery: labels and error text for the Android setting', () => {
  assert.deepEqual(DELIVERY_MODES, ['standard', 'private']);
  assert.equal(DELIVERY_LABELS.standard, 'Standard (Google push)');
  assert.equal(DELIVERY_LABELS.private, 'Private (UnifiedPush)');
  assert.equal(deliveryErrorText(null), '');
  assert.equal(deliveryErrorText(''), '');
  assert.match(deliveryErrorText('no-distributor'), /ntfy/);
  assert.match(deliveryErrorText('standard-unavailable'), /Google Play services/);
  assert.match(deliveryErrorText('denied'), /Android settings/);
  assert.match(deliveryErrorText('timeout'), /could not be turned on/);
});

// ---------------------------------------------------------------- API, actions, links

test('API: notify levels and thread follow routes', async () => {
  const sc = createFakeSidecar();
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch });
  api.setCredentials('alice', 'pw');
  assert.deepEqual(await api.putNotifyLevel('#lab', 'all'), { conv: '#lab', level: 'all' });
  assert.equal(sc.callsTo('PUT', '/v1/notify-levels/.*').at(-1).path, '/v1/notify-levels/%23lab');
  assert.deepEqual(await api.notifyLevels(), { levels: [{ conv: '#lab', level: 'all' }] });
  assert.equal(await api.deleteNotifyLevel('#lab'), null);
  await assert.rejects(api.putNotifyLevel('@bob', 'all'), (e) => e.status === 400);
  assert.equal((await api.unfollowThread('r1')).following, false);
  assert.equal(sc.callsTo('DELETE', '/v1/threads/r1/follow').length, 1);
  assert.deepEqual(await api.threadFollowing({ limit: 5 }), { roots: [], unfollowed: ['r1'], has_more: false });
  assert.equal(sc.callsTo('GET', '/v1/threads/following').at(-1).url.includes('limit=5'), true);
  assert.equal((await api.followThread('r1')).following, true);
  assert.deepEqual(sc.callsTo('PUT', '/v1/threads/r1/follow').at(-1).body, {});
});

test('message actions: Follow / Unfollow thread for a top-level message', () => {
  const ids = (xs) => xs.map((x) => x.id);
  assert.deepEqual(ids(messageActions({ following: false })), ['reply', 'follow', 'pin', 'save', 'unread', 'copy-link']);
  assert.equal(messageActions({ following: false }).find((x) => x.id === 'follow').label, 'Follow thread');
  assert.equal(messageActions({ following: true }).find((x) => x.id === 'follow').label, 'Unfollow thread');
  assert.ok(!ids(messageActions({ following: true, threads: false })).includes('follow'));
  assert.ok(!ids(messageActions({})).includes('follow'), 'not offered without a follow state');
  let called = 0;
  assert.equal(runMessageAction('follow', { features: {}, conv: '#lab', msg: {}, ui: { follow: () => (called += 1) } }), 1);
  assert.equal(runMessageAction('follow', { features: {}, conv: '#lab', msg: {} }), false);
});

test('notification links: a reply push with its root opens the thread', () => {
  assert.deepEqual(notificationLink('#lab', 'r2', 'r1'), { conv: '#lab', msgid: 'r2', root: 'r1', notification: true });
  assert.deepEqual(notificationLink('#lab', null, 'r1'), { conv: '#lab', msgid: null, root: 'r1', notification: true });
  assert.deepEqual(notificationLink('#lab', 'm1'), { conv: '#lab', msgid: 'm1', root: null, notification: true });
  assert.equal(notificationLink('#lab', 'bad id', 'also bad'), null);
  assert.equal(notificationLink('', 'm1', 'r1'), null);
});

test('triage: listed threads carry `following`; an older sidecar means followed', () => {
  const root = { msgid: 'r1', account: 'bob', text: 'x', ts: '2026-12-29T10:00:00.000Z' };
  assert.equal(threadEntry({ conv: '#lab', root }).following, true);
  assert.equal(threadEntry({ conv: '#lab', root, following: false }).following, false);
  const tri = createTriage({ api: {} });
  assert.equal(tri.setFollowing('r1', false), false);
});

// ---------------------------------------------------------------- renderers

function msg(extra = {}) {
  return { id: 1, msgid: 'm1', author: 'bob', account: 'bob', text: 'hello', time: NOW, kind: 'privmsg', pending: false, failed: false, edited: false, deleted: false, pinned: false, replyCount: 0, reactions: [], ...extra };
}

test('messages: your keywords are highlighted in channels, not in 1:1 DMs or your own lines', () => {
  const el = messageNode(msg({ text: 'time to **deploy** the Release Train' }), true, { selfNick: 'alice', actions: {}, isChannel: true, keywords: ['deploy', 'release train'] });
  const hits = el.byTestid('keyword-hit');
  assert.deepEqual(hits.map((x) => x.textContent), ['deploy', 'Release Train']);
  assert.equal(hits[0].tagName, 'MARK');
  assert.ok(el.className.includes('mentions-self'), 'the row stands out like a mention');
  const dm = messageNode(msg({ text: 'deploy' }), true, { selfNick: 'alice', actions: {}, isChannel: false, keywords: ['deploy'] });
  assert.equal(dm.byTestid('keyword-hit').length, 0);
  const own = messageNode(msg({ author: 'alice', account: 'alice', text: 'deploy' }), true, { selfNick: 'alice', actions: {}, isChannel: true, keywords: ['deploy'] });
  assert.equal(own.byTestid('keyword-hit').length, 0);
  const none = messageNode(msg({ text: 'nothing here' }), true, { selfNick: 'alice', actions: {}, isChannel: true, keywords: ['deploy'] });
  assert.equal(none.byTestid('keyword-hit').length, 0);
});

test('Activity: keyword items have their own text, icon, and tag', () => {
  const box = document.createElement('div');
  renderActivity(box, { items: [{ id: 1, kind: 'keyword', actor: 'bob', conv: '#lab', msgid: 'm1', text: 'deploy now', ts: '2026-12-29T11:00:00.000Z', read: false }], loaded: true, hasMore: false }, { now: NOW, onJump: () => {}, onMore: () => {} });
  const item = box.byTestid('activity-item')[0];
  assert.equal(item.dataset.kind, 'keyword');
  assert.match(item.textContent, /bob used one of your keywords in #lab/);
  assert.equal(box.byTestid('activity-tag')[0].textContent, 'Keyword');
});

test('Threads view: a Follow / Unfollow button per thread', () => {
  const box = document.createElement('div');
  const followed = [];
  const root = { id: 'x', msgid: 'r1', author: 'bob', text: 'root', time: NOW, kind: 'privmsg', reactions: [] };
  const items = [
    { conv: '#lab', root, rootId: 'r1', replies: [], replyCount: 0, participants: [], unreadCount: 0, following: true },
    { conv: '#lab', root: { ...root, msgid: 'r2' }, rootId: 'r2', replies: [], replyCount: 0, participants: [], unreadCount: 0, following: false },
  ];
  renderThreads(box, { items, loaded: true, hasMore: false }, {
    isUnread: () => false,
    renderMsgs: () => {},
    replyBox: () => null,
    onOpen: () => {},
    onMore: () => {},
    onFollow: (it) => followed.push(it.rootId),
  });
  const btns = box.byTestid('threads-follow');
  assert.deepEqual(btns.map((b) => [b.textContent, b.dataset.following]), [['Unfollow', 'true'], ['Follow', 'false']]);
  btns[1].click();
  assert.deepEqual(followed, ['r2']);
});

test('profile card: someone else paused shows a crescent row', () => {
  const card = profileCard({ view: null, nick: 'carol', isSelf: false, presence: 'online', paused: true });
  assert.equal(card.byTestid('profile-card-paused').length, 1);
  const self = profileCard({ view: null, nick: 'alice', isSelf: true, presence: 'dnd', paused: true });
  assert.equal(self.byTestid('profile-card-paused').length, 0, 'your own pause is the presence line');
});

// ---------------------------------------------------------------- the dialog (mini DOM)

/** The dialog's elements by id, plus the few DOM methods notify-settings.js uses. */
function dialogDom() {
  const els = new Map();
  const el = (id, tag = 'div', props = {}) => {
    const e = new FakeElement(tag);
    Object.assign(e, { hidden: false, disabled: false, value: '', checked: false }, props);
    els.set(id, e);
    return e;
  };
  const radio = (name, value) => {
    const label = new FakeElement('label');
    const input = new FakeElement('input');
    Object.assign(input, { name, value, checked: false, disabled: false });
    input.closest = () => label;
    label.appendChild(input);
    return input;
  };
  const form = el('notify-settings-form', 'form');
  const levels = [radio('notify-level', 'mentions'), radio('notify-level', 'all')];
  const delivery = [radio('push-delivery', 'standard'), radio('push-delivery', 'private')];
  form.querySelectorAll = (sel) => (sel.includes('notify-level') ? levels : delivery);
  for (const id of ['notify-threads', 'keyword-input', 'quiet-enabled', 'quiet-start', 'quiet-end']) el(id, 'input');
  for (const id of ['keyword-add', 'notify-settings-save']) el(id, 'button');
  for (const id of ['keyword-list', 'notify-exceptions']) el(id, 'ul');
  for (const id of ['notify-settings-error', 'notify-exceptions-empty', 'push-delivery', 'push-delivery-error', 'push-delivery-status', 'push-delivery-standard-unavailable']) el(id, 'p');
  const dialog = new FakeElement('dialog');
  dialog.open = false;
  dialog.showModal = () => (dialog.open = true);
  dialog.close = () => (dialog.open = false);
  dialog.querySelectorAll = () => [];
  return { $: (id) => els.get(id), dialog, form, levels, delivery };
}

function stubFeatures({ prefs = null, delivery = null } = {}) {
  const f = {
    saved: [],
    switched: [],
    reset: [],
    prefs,
    delivery,
    push: 'on',
    saveResult: { ok: true },
    state: { side: { notifyLevelsRev: 0, mutes: new Map() } },
    notificationPrefs: () => f.prefs,
    notifyExceptions: () => [{ key: '#lab', conv: '#lab', title: '#lab', level: 'all', muted: false, muteMentions: false }],
    resetException: (row) => f.reset.push(row.conv),
    pushDelivery: () => f.delivery,
    pushStatus: () => f.push,
    setPushDelivery: (m) => f.switched.push(m),
    refreshNotifySettings: () => {},
    loadPushDelivery: () => {},
    saveNotificationSettings: async (body) => {
      f.saved.push(body);
      return f.saveResult;
    },
  };
  return f;
}

test('dialog: fills from prefs, edits keywords, validates quiet hours, saves', async () => {
  const d = dialogDom();
  const features = stubFeatures({ prefs: { notify_level: 'all', notify_threads: true, keywords: ['deploy'] } });
  const ui = createNotifySettings({ dialog: d.dialog, features, $: d.$, now: () => NOW });
  ui.open({ quiet: true });
  assert.equal(ui.isOpen(), true);
  assert.equal(d.levels[1].checked, true);
  assert.equal(d.$('quiet-enabled').checked, true, 'the quiet preset turns the box on');
  assert.equal(d.$('quiet-start').value, '22:00');
  assert.equal(d.$('quiet-end').value, '08:00');
  assert.deepEqual(d.$('keyword-list').byTestid('keyword-item').map((x) => x.dataset.keyword), ['deploy']);
  assert.equal(d.$('push-delivery').hidden, true, 'not in the Android app');
  assert.deepEqual(d.$('notify-exceptions').byTestid('notify-exception').map((x) => x.dataset.conv), ['#lab']);
  d.$('notify-exceptions').byTestid('notify-exception-reset')[0].click();
  assert.deepEqual(features.reset, ['#lab']);

  // Keywords: Enter adds, a bad one is refused, remove drops it.
  d.$('keyword-input').value = 'Release  Train';
  const enter = d.$('keyword-input').dispatch('keydown', { key: 'Enter' });
  assert.equal(enter.defaultPrevented, true);
  d.$('keyword-input').value = 'x';
  d.$('keyword-add').click();
  assert.match(d.$('notify-settings-error').textContent, /2 to 60/);
  d.$('keyword-input').value = '';
  d.$('keyword-list').byTestid('keyword-remove')[0].click();
  assert.deepEqual(d.$('keyword-list').byTestid('keyword-item').map((x) => x.dataset.keyword), ['Release Train']);

  // Equal quiet times are refused.
  d.$('quiet-end').value = '22:00';
  await d.form.dispatch('submit');
  assert.match(d.$('notify-settings-error').textContent, /different start and end/);
  assert.equal(features.saved.length, 0);
  d.$('quiet-end').value = '07:00';
  d.$('keyword-input').value = 'ship it';
  await d.form.listeners.submit[0]({ preventDefault() {} });
  assert.deepEqual(features.saved[0], {
    notify_level: 'all', notify_threads: true, keywords: ['Release Train', 'ship it'], quiet_start: '22:00', quiet_end: '07:00', quiet_tz: tzOffset(NOW),
  });
  assert.equal(ui.isOpen(), false);

  // A refused save keeps the dialog open with the error.
  features.saveResult = { ok: false, error: 'nope' };
  ui.open();
  d.$('quiet-enabled').checked = false;
  await d.form.listeners.submit[0]({ preventDefault() {} });
  assert.equal(d.$('notify-settings-error').textContent, 'nope');
  assert.equal(ui.isOpen(), true);
  assert.equal(features.saved.at(-1).quiet_start, null);
});

test('dialog: the Android delivery choice (Standard default, unavailable without Play services, errors)', () => {
  const d = dialogDom();
  const features = stubFeatures({ delivery: { mode: 'standard', standard: true, private: true, error: null, busy: false } });
  const ui = createNotifySettings({ dialog: d.dialog, features, $: d.$, now: () => NOW });
  ui.open();
  assert.equal(d.$('push-delivery').hidden, false);
  assert.equal(d.delivery[0].checked, true);
  assert.equal(d.$('push-delivery-standard-unavailable').hidden, true);
  assert.match(d.$('push-delivery-status').textContent, /Standard \(Google push\)/);
  d.delivery[1].checked = true;
  d.delivery[1].dispatch('change');
  assert.deepEqual(features.switched, ['private']);

  // The app switched but has no distributor: the error shows, Private stays chosen.
  features.delivery = { mode: 'private', standard: true, private: false, error: 'no-distributor', busy: false };
  features.push = 'error';
  ui.refresh();
  assert.equal(d.delivery[1].checked, true);
  assert.match(d.$('push-delivery-error').textContent, /ntfy/);
  ui.refresh(); // unchanged: no redraw needed

  // No Google Play services: Standard is unavailable, Private offered.
  features.delivery = { mode: 'private', standard: false, private: true, error: null, busy: false };
  ui.refresh();
  assert.equal(d.$('push-delivery-standard-unavailable').hidden, false);
  assert.equal(d.delivery[0].disabled, true);
  assert.equal(d.delivery[0].closest().getAttribute('data-unavailable'), 'true');
  features.delivery = { ...features.delivery, busy: true };
  ui.refresh();
  assert.equal(d.$('push-delivery-status').textContent, 'Switching…');
  d.dialog.close();
  ui.refresh();
});
