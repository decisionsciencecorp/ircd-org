// The emoji picker UI against a tiny fake DOM: search, Enter to pick,
// recently used, category tabs, grid keyboard navigation, custom emoji, and
// reaction mode (values over the 32-byte reaction cap are not offered), and
// composer `:shortcode:` autocomplete.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRecents, searchEmoji } from '../public/js/core/emoji.js';
import { createComposer } from '../public/js/ui/composer.js';
import { createEmojiPicker, GRID_COLS } from '../public/js/ui/emoji-picker.js';
import { installMiniDom } from './helpers/mini-dom.mjs';

let uninstall;
before(() => {
  uninstall = installMiniDom();
});
after(() => uninstall());

function stubCustom(names, { uploader = 'alice' } = {}) {
  return {
    loaded: true,
    names: () => [...names].sort(),
    has: (n) => names.includes(n),
    entry: (n) => (names.includes(n) ? { name: n, uploader, ts: '' } : null),
    url: (n) => (names.includes(n) ? `blob:${n}` : null),
    failed: () => false,
  };
}

function mount(opts = {}) {
  const picked = [];
  const recents = opts.recents || createRecents({ storage: null });
  const p = createEmojiPicker({ onPick: (v, item) => picked.push({ v, item }), recents, ...opts });
  document.body.appendChild(p.el);
  const search = p.el.byTestid('emoji-search')[0];
  const options = () => p.el.byTestid('emoji-option');
  const type = (text) => {
    search.value = text;
    search.dispatch('input');
  };
  return { p, picked, recents, search, options, type };
}

test('search filters the grid and Enter picks the best match into recents', () => {
  const { picked, recents, search, options, type } = mount();
  // No recents yet: opens on the first category.
  assert.ok(options().length > 50);
  type('tada');
  assert.equal(options()[0].dataset.emoji, '🎉');
  const ev = search.dispatch('keydown', { key: 'Enter' });
  assert.ok(ev.defaultPrevented);
  assert.equal(picked[0].v, '🎉');
  assert.deepEqual(recents.list(), ['🎉']);
  type('zzzqqq');
  assert.equal(options().length, 0);
  assert.equal(search.parentNode.byTestid('emoji-empty').length, 1);
});

test('opens on recently used; tabs switch categories', () => {
  const recents = createRecents({ storage: null });
  recents.add('🔥');
  recents.add('👍');
  const { p, options } = mount({ recents });
  assert.deepEqual(options().map((o) => o.dataset.emoji), ['👍', '🔥']);
  const tabs = p.el.byTestid('emoji-tab');
  const food = tabs.find((t) => t.dataset.tab === 'food');
  food.click();
  assert.equal(p.el.byTestid('emoji-tab').find((t) => t.dataset.tab === 'food').getAttribute('aria-selected'), 'true');
  assert.ok(options().some((o) => o.dataset.emoji === '🍕'));
  assert.ok(!options().some((o) => o.dataset.emoji === '👍'));
  assert.equal(tabs.some((t) => t.dataset.tab === 'custom'), false, 'no custom tab without the sidecar');
});

test('keyboard: ArrowDown from search enters the grid, arrows move, ArrowUp on row one returns', () => {
  const { search, options } = mount();
  search.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(document.activeElement, options()[0]);
  options()[0].parentNode.dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(document.activeElement.dataset.index, '1');
  assert.equal(document.activeElement.getAttribute('tabindex'), '0', 'roving tabindex');
  options()[0].parentNode.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(document.activeElement.dataset.index, String(1 + GRID_COLS));
  options()[0].parentNode.dispatch('keydown', { key: 'ArrowUp' });
  assert.equal(document.activeElement.dataset.index, '1');
  options()[0].parentNode.dispatch('keydown', { key: 'ArrowUp' });
  assert.equal(document.activeElement, search);
});

test('custom emoji: tab, search, image cells, upload form and own-emoji delete', () => {
  const custom = stubCustom(['party_parrot', 'shipit']);
  const { p, options, type, picked } = mount({ custom, selfAccount: 'Alice' });
  p.el.byTestid('emoji-tab').find((t) => t.dataset.tab === 'custom').click();
  assert.deepEqual(options().map((o) => o.dataset.emoji), [':party_parrot:', ':shipit:']);
  const img = options()[1].findAll((e) => e.tagName === 'IMG')[0];
  assert.equal(img.src, 'blob:shipit');
  assert.equal(p.el.byTestid('emoji-upload').length, 1);
  assert.deepEqual(p.el.byTestid('emoji-delete').map((b) => b.dataset.name), ['party_parrot', 'shipit']);
  type('parrot');
  assert.equal(options()[0].dataset.emoji, ':party_parrot:');
  assert.equal(p.el.byTestid('emoji-upload').length, 0, 'management only on the custom tab');
  options()[0].click();
  assert.equal(picked[0].v, ':party_parrot:');
  assert.equal(picked[0].item.type, 'custom');

  // Someone else's emoji: no delete button.
  const other = mount({ custom: stubCustom(['wave'], { uploader: 'bob' }), selfAccount: 'alice' });
  other.p.el.byTestid('emoji-tab').find((t) => t.dataset.tab === 'custom').click();
  assert.equal(other.p.el.byTestid('emoji-delete').length, 0);
});

test('reaction mode hides custom names too long for a reaction and the upload form', () => {
  const long = 'a'.repeat(31);
  const custom = stubCustom([long, 'ok_1']);
  const { p, options } = mount({ custom, forReaction: true, selfAccount: 'alice' });
  p.el.byTestid('emoji-tab').find((t) => t.dataset.tab === 'custom').click();
  assert.deepEqual(options().map((o) => o.dataset.emoji), [':ok_1:']);
  assert.equal(p.el.byTestid('emoji-upload').length, 0);
});

// ---------------------------------------------------------------- composer autocomplete


function composerFixture({ custom = [] } = {}) {
  const form = document.createElement('form');
  const input = document.createElement('textarea');
  const list = document.createElement('ul');
  document.body.appendChild(form);
  form.appendChild(input);
  form.appendChild(list);
  input.value = '';
  input.scrollHeight = 20;
  input.setSelectionRange = (a, b) => {
    input.selectionStart = a;
    input.selectionEnd = b;
  };
  const sent = [];
  const inputs = [];
  const used = [];
  const c = createComposer({
    form,
    input,
    list,
    getCandidates: () => ['bob', 'carol'],
    onSend: (t) => sent.push(t),
    onInput: (t) => inputs.push(t),
    emoji: {
      search: (q) => searchEmoji(q, { custom, limit: 8 }),
      imageFor: (n) => `blob:${n}`,
      used: (v) => used.push(v),
    },
  });
  const type = (text) => {
    input.value = text;
    input.selectionStart = input.selectionEnd = text.length;
    input.dispatch('input');
  };
  const key = (k, extra = {}) => input.dispatch('keydown', { key: k, ...extra });
  return { c, input, list, sent, inputs, used, type, key };
}

test('composer: :shortcode: suggestions, Enter inserts the emoji instead of sending', () => {
  const f = composerFixture();
  f.type('ship it :tad');
  const opts = f.list.byTestid('emoji-suggestion');
  assert.equal(f.list.hidden, false);
  assert.equal(opts[0].dataset.value, '🎉');
  f.key('Enter');
  assert.equal(f.input.value, 'ship it 🎉 ');
  assert.deepEqual(f.sent, [], 'picking does not send');
  assert.deepEqual(f.used, ['🎉'], 'recorded as recently used');
  assert.equal(f.list.hidden, true);
  assert.equal(f.inputs.at(-1), 'ship it 🎉 ', 'typing notifier sees the change');
  f.key('Enter');
  assert.deepEqual(f.sent, ['ship it 🎉 ']);
});

test('composer: arrows choose among suggestions; custom emoji insert :name:', () => {
  const f = composerFixture({ custom: ['party_parrot'] });
  f.type(':part');
  const values = f.list.byTestid('emoji-suggestion').map((o) => o.dataset.value);
  assert.equal(values[0], ':party_parrot:');
  assert.equal(f.list.byTestid('emoji-suggestion')[0].findAll((e) => e.tagName === 'IMG')[0].src, 'blob:party_parrot');
  f.key('ArrowDown');
  assert.equal(f.list.byTestid('emoji-suggestion')[1].getAttribute('aria-selected'), 'true');
  f.key('ArrowUp');
  f.key('Tab');
  assert.equal(f.input.value, ':party_parrot: ');
});

test('composer: mentions still win after @, times and URLs never trigger emoji', () => {
  const f = composerFixture();
  f.type('hi @bo');
  assert.equal(f.list.byTestid('mention-option')[0].dataset.nick, 'bob');
  assert.equal(f.list.byTestid('emoji-suggestion').length, 0);
  f.type('at 10:30');
  assert.equal(f.list.hidden, true);
  f.type('see https://x.test');
  assert.equal(f.list.hidden, true);
  f.key('Escape');
  f.type('ok :thumbsup');
  f.key('Escape');
  assert.equal(f.list.hidden, true);
  f.key('Enter');
  assert.deepEqual(f.sent, ['ok :thumbsup'], 'Enter sends once suggestions are closed');
});

test('composer: insert() puts a picked emoji over the selection', () => {
  const f = composerFixture();
  f.type('ab');
  f.input.setSelectionRange(1, 1);
  f.c.insert('👍');
  assert.equal(f.input.value, 'a👍b');
  assert.equal(f.input.selectionStart, 1 + '👍'.length);
  assert.equal(f.inputs.at(-1), 'a👍b');
});

test('composer: setValue restores a draft without onInput; a send reports "" so the draft is deleted', () => {
  const f = composerFixture();
  f.c.setValue('restored draft');
  assert.equal(f.input.value, 'restored draft');
  assert.equal(f.c.value(), 'restored draft');
  assert.deepEqual(f.inputs, [], 'no typing notification and no re-save for a restore');
  f.type('restored draft!');
  assert.deepEqual(f.inputs, ['restored draft!']);
  f.key('Enter');
  assert.deepEqual(f.sent, ['restored draft!']);
  assert.equal(f.inputs.at(-1), '', 'cleared after the send');
  f.c.setValue('');
  assert.equal(f.inputs.length, 2);
});
