// Profile UI nodes under the mini DOM: message headers keep the nick when no
// display name is set, avatars and status badges, and the profile card.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createProfiles } from '../public/js/core/profiles.js';
import { messageNode } from '../public/js/ui/messages-view.js';
import { appBadge, avatarNode, profileCard, statusBadge } from '../public/js/ui/profile-ui.js';
import { APP_NOTE } from '../public/js/core/profiles.js';
import { installMiniDom } from './helpers/mini-dom.mjs';

let uninstall;
before(() => {
  uninstall = installMiniDom();
});
after(() => uninstall());

const T0 = Date.parse('2026-12-29T15:00:00.000Z');
const AV = 'a'.repeat(32);

/** A loaded store over a stub API. */
async function store(profiles) {
  const api = {
    profiles: async () => ({ profiles }),
    avatarBlob: async () => ({}),
  };
  const p = createProfiles({ api, createObjectURL: () => 'blob:avatar-1', revokeObjectURL: () => {}, now: () => T0 });
  await p.refresh();
  return p;
}

function msg(extra = {}) {
  return {
    id: 1,
    msgid: 'm1',
    author: 'bob',
    account: 'bob',
    text: 'hello',
    time: T0,
    kind: 'privmsg',
    pending: false,
    failed: false,
    edited: false,
    deleted: false,
    pinned: false,
    replyCount: 0,
    reactions: [],
    ...extra,
  };
}

test('message header: exactly the nick without a profile; display name, avatar, and status with one', async () => {
  const plain = messageNode(msg(), true, { selfNick: 'alice', actions: {} });
  assert.equal(plain.byTestid('message-author')[0].textContent, 'bob');
  assert.equal(plain.byTestid('status-badge').length, 0);

  const none = await store([{ account: 'bob' }]);
  const opened = [];
  const opts = { selfNick: 'alice', actions: {}, profiles: { view: none, now: T0, open: (m, a) => opened.push([m.author, a]) } };
  const el = messageNode(msg(), true, opts);
  const author = el.byTestid('message-author')[0];
  assert.equal(author.textContent, 'bob', 'no display name: identical text');
  assert.equal(el.dataset.author, 'bob');
  assert.equal(el.byTestid('status-badge').length, 0);
  const av = el.byTestid('avatar')[0];
  assert.equal(av.dataset.where, 'message');
  assert.equal(av.dataset.image, 'false');
  assert.equal(av.textContent, 'B');
  author.click();
  av.click();
  assert.deepEqual(opened.map((o) => o[0]), ['bob', 'bob']);

  const full = await store([{ account: 'bob', display_name: 'Robert', avatar_id: AV, status_emoji: '🌴', status_text: 'Out' }]);
  full.avatarUrl('bob');
  await new Promise((r) => setImmediate(r));
  const el2 = messageNode(msg(), true, { ...opts, profiles: { view: full, now: T0, open: () => {} } });
  assert.equal(el2.byTestid('message-author')[0].textContent, 'Robert');
  assert.equal(el2.byTestid('message-author')[0].dataset.nick, 'bob', 'the nick stays for addressing');
  assert.equal(el2.dataset.author, 'bob');
  const img = el2.byTestid('avatar')[0];
  assert.equal(img.dataset.image, 'true');
  assert.equal(img.childNodes[0].src, 'blob:avatar-1');
  const badge = el2.byTestid('status-badge')[0];
  assert.equal(badge.dataset.where, 'message');
  assert.equal(badge.textContent, '🌴');
  assert.equal(badge.getAttribute('title'), 'Out');

  // A continuation row (no header) has no author, avatar, or badge.
  const cont = messageNode(msg(), false, opts);
  assert.equal(cont.byTestid('message-author').length, 0);
  assert.equal(cont.byTestid('avatar').length, 0);
});

test('avatars, status badges (generic icon for text only), and the profile card', async () => {
  const view = await store([
    { account: 'bob', display_name: 'Robert', title: 'SRE', bio: 'On call', timezone: 'UTC', status_text: 'Busy', status_expires_at: '2026-12-29T16:00:00.000Z' },
    { account: 'carol', status_emoji: ':party_parrot:' },
    { account: 'alice' },
  ]);
  const a = avatarNode(view, 'carol', { where: 'member' });
  assert.equal(a.tagName.toLowerCase(), 'span');
  assert.equal(a.dataset.initials, 'C');
  assert.equal(a.textContent, '', 'initials are drawn by CSS');
  const opened = [];
  const b = avatarNode(view, 'bob', { where: 'member', onOpen: (anchor) => opened.push(anchor) });
  assert.equal(b.getAttribute('aria-label'), 'View profile of Robert');
  b.dispatch('click', { stopPropagation() {}, currentTarget: b });
  assert.equal(opened.length, 1);
  assert.equal(avatarNode(null, 'x', { where: 'dm', onOpen: () => {} }).getAttribute('aria-label'), 'View profile of x');

  const text = statusBadge(view, 'bob', { where: 'dm', now: T0 });
  assert.equal(text.dataset.text, 'Busy');
  assert.equal(text.childNodes[0].tagName.toLowerCase(), 'svg', 'generic icon');
  assert.match(text.getAttribute('title'), /^Busy · Until /);
  // Custom emoji: the image when the registry knows it, else the generic icon.
  const custom = { has: (n) => n === 'party_parrot', url: () => 'blob:emoji-1' };
  assert.equal(statusBadge(view, 'carol', { where: 'member', customEmoji: custom, now: T0 }).childNodes[0].src, 'blob:emoji-1');
  assert.equal(statusBadge(view, 'carol', { where: 'member', customEmoji: { has: () => true, url: () => null }, now: T0 }).childNodes[0].className, 'custom-emoji pending');
  assert.equal(statusBadge(view, 'carol', { where: 'member', now: T0 }).childNodes[0].tagName.toLowerCase(), 'svg');
  assert.equal(statusBadge(view, 'alice', { where: 'self', now: T0 }), null);
  assert.equal(statusBadge(null, 'bob', { where: 'self' }), null);

  const calls = [];
  const card = profileCard({
    view,
    nick: 'bob',
    isSelf: false,
    presence: 'away',
    now: T0,
    onMessage: () => calls.push('message'),
    onEdit: () => calls.push('edit'),
    onStatus: () => calls.push('status'),
  });
  assert.equal(card.byTestid('profile-card-name')[0].textContent, 'Robert');
  assert.equal(card.byTestid('profile-card-account')[0].textContent, '@bob');
  assert.equal(card.byTestid('profile-card-title')[0].textContent, 'SRE');
  assert.equal(card.byTestid('profile-card-bio')[0].textContent, 'On call');
  assert.equal(card.byTestid('profile-card-presence')[0].dataset.presence, 'away');
  assert.match(card.byTestid('profile-card-status')[0].textContent, /Busy/);
  assert.equal(card.byTestid('profile-card-timezone')[0].dataset.tz, 'UTC');
  assert.match(card.byTestid('profile-card-timezone')[0].textContent, /local time/);
  card.byTestid('profile-card-message')[0].click();
  assert.equal(card.byTestid('profile-card-edit').length, 0);

  const mine = profileCard({ view: null, nick: 'alice', isSelf: true, presence: 'dnd', onMessage: () => {}, onEdit: () => calls.push('edit'), onStatus: () => calls.push('status') });
  assert.equal(mine.byTestid('profile-card-name')[0].textContent, 'alice');
  assert.equal(mine.byTestid('profile-card-message').length, 0);
  assert.equal(mine.byTestid('profile-card-status').length, 0);
  assert.equal(mine.byTestid('profile-card-timezone').length, 0);
  mine.byTestid('profile-card-edit')[0].click();
  mine.byTestid('profile-card-set-status')[0].click();
  assert.deepEqual(calls, ['message', 'edit', 'status']);
});

test('App label: integration bot accounts in the message header, lists, and the profile card', async () => {
  const view = await store([
    { account: 'deploy-bot', display_name: 'Deploys', integration: true },
    { account: 'bob', display_name: 'Robert' },
  ]);
  const opts = { selfNick: 'alice', actions: {}, profiles: { view, now: T0, open: () => {} } };
  const bot = messageNode(msg({ author: 'deploy-bot', account: 'deploy-bot', text: 'api 4.2.1 is live' }), true, opts);
  assert.equal(bot.byTestid('message-author')[0].textContent, 'Deploys');
  const label = bot.byTestid('app-badge')[0];
  assert.equal(label.textContent, 'App');
  assert.equal(label.dataset.where, 'message');
  assert.equal(label.getAttribute('title'), APP_NOTE);
  // The flag follows the server-set account, not a look-alike nick.
  const person = messageNode(msg(), true, opts);
  assert.equal(person.byTestid('app-badge').length, 0, 'people have no label');
  const spoof = messageNode(msg({ author: 'deploy-bot', account: 'bob' }), true, opts);
  assert.equal(spoof.byTestid('app-badge').length, 0, 'labelled by account, not nick');
  // A continuation row has no header, so no label either.
  assert.equal(messageNode(msg({ author: 'deploy-bot', account: 'deploy-bot' }), false, opts).byTestid('app-badge').length, 0);

  // Member and DM lists use the same node.
  assert.equal(appBadge(view, 'Deploy-Bot', { where: 'member' }).dataset.where, 'member');
  assert.equal(appBadge(view, 'bob', { where: 'member' }), null);
  assert.equal(appBadge(null, 'deploy-bot', { where: 'dm' }), null, 'no sidecar: no label');

  const card = profileCard({ view, nick: 'deploy-bot', isSelf: false, presence: 'offline', now: T0, onMessage: () => {}, onEdit: () => {}, onStatus: () => {} });
  assert.equal(card.byTestid('app-badge')[0].dataset.where, 'card');
  assert.equal(card.byTestid('profile-card-account')[0].textContent, '@deploy-bot');
  assert.equal(card.byTestid('profile-card-app-note')[0].textContent, 'Posts from an outside tool. Replies are not sent back.');
  const bobCard = profileCard({ view, nick: 'bob', isSelf: false, presence: 'online', now: T0, onMessage: () => {}, onEdit: () => {}, onStatus: () => {} });
  assert.equal(bobCard.byTestid('app-badge').length, 0);
  assert.equal(bobCard.byTestid('profile-card-app-note').length, 0);
  assert.equal(bobCard.byTestid('profile-card-name')[0].textContent, 'Robert', 'no trailing label text');
});

test('App label: an older sidecar without the field shows none', async () => {
  // The same bot account, from a sidecar that predates integrations.
  const view = await store([{ account: 'deploy-bot', display_name: 'Deploys' }]);
  const opts = { selfNick: 'alice', actions: {}, profiles: { view, now: T0, open: () => {} } };
  const el = messageNode(msg({ author: 'deploy-bot', account: 'deploy-bot' }), true, opts);
  assert.equal(el.byTestid('app-badge').length, 0);
  assert.equal(view.isApp('deploy-bot'), false);
  const card = profileCard({ view, nick: 'deploy-bot', isSelf: false, presence: 'offline', now: T0, onMessage: () => {}, onEdit: () => {}, onStatus: () => {} });
  assert.equal(card.byTestid('profile-card-app-note').length, 0);
  // A view object without isApp (a stub) is treated the same way.
  assert.equal(appBadge({ get: () => null }, 'deploy-bot', { where: 'member' }), null);
});
