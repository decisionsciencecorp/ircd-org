// Custom emoji render path: `:name:` in message text and in reaction chips
// becomes the sidecar image (a blob: URL from the registry) when the name
// exists, a placeholder while it loads, and stays text when unknown, failed,
// or inside code. Runs the real renderers against a tiny fake DOM.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import { createCustomEmoji } from '../public/js/core/emoji.js';
import { messageNode, renderText } from '../public/js/ui/messages-view.js';
import { createFakeSidecar, flush } from './helpers/fake-sidecar.mjs';
import { installMiniDom } from './helpers/mini-dom.mjs';

let uninstall;
before(() => {
  uninstall = installMiniDom();
});
after(() => uninstall());

/** A registry stand-in: `loaded` names have blob URLs, `loading` do not yet. */
function stubEmoji({ loaded = {}, loading = [], failed = [] } = {}) {
  return {
    has: (n) => n in loaded || loading.includes(n) || failed.includes(n),
    url: (n) => loaded[n] || null,
    failed: (n) => failed.includes(n),
  };
}

function wrap(frag) {
  const div = document.createElement('div');
  div.appendChild(frag);
  return div;
}

test('known :name: renders as an image with a blob URL, unknown stays text', () => {
  const custom = stubEmoji({ loaded: { shipit: 'blob:emoji-1' } });
  const { frag } = renderText('ready :shipit: but not :nope:', 'me', custom);
  const div = wrap(frag);
  const imgs = div.byTestid('custom-emoji');
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].tagName, 'IMG');
  assert.equal(imgs[0].src, 'blob:emoji-1');
  assert.equal(imgs[0].getAttribute('alt'), ':shipit:', 'copyable, accessible text');
  assert.equal(imgs[0].dataset.name, 'shipit');
  assert.equal(div.textContent, 'ready  but not :nope:', 'the shortcode itself is not shown as text');
});

test('placeholder while loading, text when the image failed, untouched in code', () => {
  const custom = stubEmoji({ loading: ['wave'], failed: ['gone'] });
  const div = wrap(renderText('hi :wave: :gone:', 'me', custom).frag);
  const pending = div.byTestid('custom-emoji-pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].getAttribute('aria-label'), ':wave:');
  assert.equal(div.byTestid('custom-emoji').length, 0);
  assert.match(div.textContent, /:gone:/);

  const loaded = stubEmoji({ loaded: { shipit: 'blob:1' } });
  const code = wrap(renderText('`:shipit:` and\n```\n:shipit:\n```', 'me', loaded).frag);
  assert.equal(code.byTestid('custom-emoji').length, 0, 'code spans and blocks keep the text');
  assert.match(code.textContent, /:shipit:/);
});

test('mentions and links still render next to custom emoji; no registry means plain text', () => {
  const custom = stubEmoji({ loaded: { shipit: 'blob:1' } });
  const div = wrap(renderText('@me :shipit: https://example.com/:shipit:', 'me', custom).frag);
  assert.equal(div.byTestid('mention-self').length, 1);
  assert.equal(div.byTestid('message-link').length, 1);
  assert.equal(div.byTestid('custom-emoji').length, 1, 'not inside the link');
  const plain = wrap(renderText('ready :shipit:', 'me', null).frag);
  assert.equal(plain.byTestid('custom-emoji').length, 0);
  assert.equal(plain.textContent, 'ready :shipit:');
});

function msg(extra = {}) {
  return {
    id: 'l1',
    msgid: 'm1',
    kind: 'privmsg',
    author: 'bob',
    text: 'ship it :shipit:',
    time: Date.parse('2026-12-28T12:00:00Z'),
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

test('reaction chips show custom emoji images; Unicode and unknown stay text', () => {
  const custom = stubEmoji({ loaded: { shipit: 'blob:emoji-7' } });
  const el = messageNode(
    msg({
      reactions: [
        { reaction: ':shipit:', count: 2, accounts: ['alice', 'carol'] },
        { reaction: '🎉', count: 1, accounts: ['bob'] },
        { reaction: ':unknown:', count: 1, accounts: ['bob'] },
      ],
    }),
    true,
    { selfNick: 'alice', selfAccount: 'alice', actions: {}, customEmoji: custom },
  );
  const chips = el.byTestid('reaction-chip');
  assert.equal(chips.length, 3);
  assert.equal(chips[0].dataset.emoji, ':shipit:', 'the reaction value is unchanged');
  const img = chips[0].byTestid('reaction-custom-emoji');
  assert.equal(img.length, 1);
  assert.equal(img[0].src, 'blob:emoji-7');
  assert.equal(chips[0].dataset.mine, 'true');
  assert.equal(chips[1].textContent, '🎉1');
  assert.equal(chips[2].textContent, ':unknown:1');
  // The message text uses the same path.
  assert.equal(el.byTestid('message-text')[0].byTestid('custom-emoji')[0].src, 'blob:emoji-7');
});

test('end to end: the real registry fetches the image with the bearer token', async () => {
  const sc = createFakeSidecar();
  sc.addEmoji('shipit');
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch });
  api.setCredentials('alice', 'pw');
  const revoked = [];
  const reg = createCustomEmoji({
    api,
    createObjectURL: () => 'blob:real-1',
    revokeObjectURL: (u) => revoked.push(u),
  });
  reg.ensureLoaded();
  await flush();
  // First render starts the fetch and shows a placeholder.
  let div = wrap(renderText(':shipit:', 'me', reg).frag);
  assert.equal(div.byTestid('custom-emoji-pending').length, 1);
  await flush();
  div = wrap(renderText(':shipit:', 'me', reg).frag);
  assert.equal(div.byTestid('custom-emoji')[0].src, 'blob:real-1');
  const [call] = sc.callsTo('GET', '/v1/emoji/shipit/image');
  assert.match(call.headers.authorization, /^Bearer /);
  // Sign-out revokes it and the text goes back to the shortcode.
  reg.reset();
  assert.deepEqual(revoked, ['blob:real-1']);
  div = wrap(renderText(':shipit:', 'me', reg).frag);
  assert.equal(div.textContent, ':shipit:');
});
