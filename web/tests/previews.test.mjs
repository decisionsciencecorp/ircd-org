// Link previews: core/previews.js (normalizing, what shows, the per-account
// setting), the message plumbing in meta.js / messages.js, the API calls,
// the menu action, and features.js on the fake sidecar (the `previews`
// change refetch, preview images as blob: URLs, the setting, removal).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canRemovePreviews,
  createPreviewPrefs,
  hostOf,
  MAX_PREVIEWS,
  normalizePreview,
  normalizePreviews,
  PREVIEW_NOTICES,
  previewSource,
  previewsShown,
} from '../public/js/core/previews.js';
import { applyDelete, applyEdit, applyInfo, fromApiMessage } from '../public/js/core/meta.js';
import { addMessage, createLog, makeMessage } from '../public/js/core/messages.js';
import { ApiError, createApi } from '../public/js/core/api.js';
import { messageActions, runMessageAction } from '../public/js/core/mobile.js';
import { TOPICS } from '../public/js/core/changes.js';
import { createClient } from '../public/js/core/client.js';
import { createFeatures } from '../public/js/core/features.js';
import { memoryStorage } from '../public/js/core/storage.js';
import { createFakeClock, socketFactory } from './helpers/fakes.mjs';
import { createFakeSidecar, settle } from './helpers/fake-sidecar.mjs';

const IMG = '0123456789abcdef0123456789abcdef';
const raw = (over = {}) => ({
  url: 'https://www.example.com/notes',
  title: 'Lab notes',
  description: 'What we found',
  site_name: 'Example',
  image_id: IMG,
  ...over,
});

// ---------------------------------------------------------------- core

test('hostOf: http(s) hosts without www, else empty', () => {
  assert.equal(hostOf('https://www.Example.com/a'), 'example.com');
  assert.equal(hostOf('http://127.0.0.1:8080/x'), '127.0.0.1');
  assert.equal(hostOf('ftp://example.com/'), '');
  assert.equal(hostOf('javascript:alert(1)'), '');
  assert.equal(hostOf('not a url'), '');
  assert.equal(hostOf(null), '');
});

test('normalizePreview keeps only usable entries', () => {
  assert.deepEqual(normalizePreview(raw()), {
    url: 'https://www.example.com/notes',
    title: 'Lab notes',
    description: 'What we found',
    siteName: 'Example',
    imageId: IMG,
    host: 'example.com',
  });
  for (const bad of [null, 'x', {}, { url: 5 }, raw({ url: `https://e.com/${'x'.repeat(2048)}` }), raw({ url: 'javascript:alert(1)' }), raw({ title: ' ', description: '' })]) {
    assert.equal(normalizePreview(bad), null, JSON.stringify(bad)?.slice(0, 60));
  }
  const odd = normalizePreview(raw({ title: 7, description: 'only this', site_name: null, image_id: '../etc' }));
  assert.equal(odd.title, '');
  assert.equal(odd.siteName, '');
  assert.equal(odd.imageId, null);
  assert.equal(normalizePreview(raw({ title: 'x'.repeat(400) })).title.length, 300);
});

test('normalizePreviews: an array, deduplicated, at most three', () => {
  assert.deepEqual(normalizePreviews(undefined), []);
  assert.deepEqual(normalizePreviews('x'), []);
  const list = normalizePreviews([raw(), raw(), null, raw({ url: 'https://b.example/' }), raw({ url: 'https://c.example/' }), raw({ url: 'https://d.example/' })]);
  assert.equal(list.length, MAX_PREVIEWS);
  assert.deepEqual(list.map((p) => p.host), ['example.com', 'b.example', 'c.example']);
});

test('what a message shows and offers', () => {
  const p = normalizePreviews([raw()]);
  const msg = { msgid: 'm1', previews: p };
  assert.deepEqual(previewsShown(msg), p);
  assert.deepEqual(previewsShown(msg, { enabled: false }), []);
  for (const m of [null, { ...msg, deleted: true }, { ...msg, pending: true }, { ...msg, failed: true }, { msgid: 'x' }]) {
    assert.deepEqual(previewsShown(m), []);
  }
  assert.equal(canRemovePreviews(msg, true), true);
  assert.equal(canRemovePreviews(msg, false), false);
  assert.equal(canRemovePreviews({ ...msg, previews: [] }, true), false);
  assert.equal(canRemovePreviews({ ...msg, deleted: true }, true), false);
  assert.equal(canRemovePreviews({ previews: p }, true), false, 'not sent yet');
  assert.equal(canRemovePreviews(null, true), false);
  assert.equal(previewSource(p[0]), 'Example');
  assert.equal(previewSource({ ...p[0], siteName: '' }), 'example.com');
  assert.equal(previewSource(null), '');
});

test('the setting: load, 404 from an older sidecar, optimistic save with rollback', async () => {
  let changes = 0;
  const onChange = () => changes++;
  const none = createPreviewPrefs();
  assert.equal(await none.load(), false);
  assert.deepEqual(await none.set(false), { ok: false, error: PREVIEW_NOTICES.saveFailed });
  assert.equal(none.shown, true, 'unknown: shown');

  let answer = { enabled: false, available: true };
  let putFails = false;
  const api = {
    linkPreviewPrefs: async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    },
    putLinkPreviewPrefs: async (enabled) => {
      if (putFails) throw new ApiError(500, 'x');
      return { enabled, available: true };
    },
  };
  const prefs = createPreviewPrefs({ api, onChange });
  assert.equal(prefs.available, null);
  assert.equal(await prefs.load(), true);
  assert.equal(prefs.loaded, true);
  assert.equal(prefs.enabled, false);
  assert.equal(prefs.available, true);
  assert.equal(prefs.shown, false);
  assert.deepEqual(await prefs.set(true), { ok: true });
  assert.equal(prefs.enabled, true);
  assert.equal(prefs.saving, false);
  putFails = true;
  const pending = prefs.set(false);
  assert.equal(prefs.enabled, false, 'optimistic');
  assert.equal(prefs.saving, true);
  assert.deepEqual(await pending, { ok: false, error: PREVIEW_NOTICES.saveFailed });
  assert.equal(prefs.enabled, true, 'rolled back');
  assert.ok(changes >= 4);

  // A load answered after a newer save is ignored.
  putFails = false;
  answer = { enabled: false, available: true };
  const stale = prefs.load();
  await prefs.set(true);
  assert.equal(await stale, false);
  assert.equal(prefs.enabled, true);

  // Errors: a 404 means no previews on this sidecar; anything else changes nothing.
  answer = new ApiError(500, 'down');
  assert.equal(await prefs.load(), false);
  assert.equal(prefs.available, true);
  answer = new ApiError(404, 'not found');
  const staleErr = prefs.load();
  prefs.reset();
  assert.equal(await staleErr, false, 'reset meanwhile');
  assert.equal(prefs.available, null);
  assert.equal(await prefs.load(), false);
  assert.equal(prefs.available, false);
  assert.equal(prefs.shown, false);
  prefs.reset();
  assert.equal(prefs.enabled, true);
  assert.equal(prefs.loaded, false);

  // A save answered after a reset leaves the reset state alone.
  putFails = true;
  const late = prefs.set(false);
  prefs.reset();
  await late;
  assert.equal(prefs.enabled, true);
  assert.equal(prefs.saving, false);
});

// ---------------------------------------------------------------- messages

test('message objects carry previews; partial updates keep them; edits and deletes clear them', () => {
  const api = { msgid: 'm1', ts: '2026-12-29T10:00:00Z', command: 'PRIVMSG', prefix: 'bob!b@h', account: 'bob', text: 'see https://www.example.com/notes', previews: [raw()] };
  const fields = fromApiMessage(api);
  assert.equal(fields.previews.length, 1);
  assert.deepEqual(fromApiMessage({ ...api, deleted: true }).previews, []);
  assert.deepEqual(makeMessage({ text: 'x' }).previews, []);
  assert.deepEqual(makeMessage({ text: 'x', deleted: true, previews: fields.previews }).previews, []);

  const log = createLog();
  const msg = addMessage(log, fields).msg;
  assert.equal(msg.previews[0].title, 'Lab notes');
  applyInfo(msg, { msgid: 'm1', pinned: true });
  assert.equal(msg.previews.length, 1, 'a pin mark leaves previews alone');
  applyInfo(msg, { msgid: 'm1', previews: [] });
  assert.deepEqual(msg.previews, []);
  applyInfo(msg, { msgid: 'm1', previews: [raw()] });
  assert.equal(msg.previews.length, 1);
  applyEdit(log, 'm1', 'no link', { account: 'bob', nick: 'bob' });
  assert.deepEqual(msg.previews, [], 'an edit waits for the new previews');
  applyInfo(msg, { msgid: 'm1', previews: [raw()] });
  applyDelete(log, 'm1', { account: 'bob', nick: 'bob' });
  assert.deepEqual(msg.previews, []);
  applyInfo(msg, { msgid: 'm1', deleted: true, previews: [raw()] });
  assert.deepEqual(msg.previews, [], 'deleted messages never show previews');
});

test('the previews topic and the menu action', () => {
  assert.ok(TOPICS.includes('previews'));
  const ids = (o) => messageActions(o).map((a) => a.id);
  assert.ok(!ids({ own: true }).includes('remove-previews'));
  assert.ok(!ids({ own: false, removePreviews: true }).includes('remove-previews'));
  const own = ids({ own: true, removePreviews: true });
  assert.equal(own.indexOf('remove-previews'), own.indexOf('delete') - 1);
  const calls = [];
  assert.equal(runMessageAction('remove-previews', { features: {}, conv: '#a', msg: {}, ui: { removePreviews: () => calls.push(1) } }), 1);
  assert.equal(runMessageAction('remove-previews', { features: {}, conv: '#a', msg: {} }), false);
});

test('API: setting, removal, and bearer-fetched preview images', async () => {
  const sc = createFakeSidecar();
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch, setTimeout: (fn) => fn() });
  api.setCredentials('alice', 'pw');
  assert.deepEqual(await api.linkPreviewPrefs(), { enabled: true, available: true });
  assert.deepEqual(await api.putLinkPreviewPrefs(0), { enabled: false, available: true });
  assert.deepEqual(sc.callsTo('PUT', '/v1/preferences/link-previews')[0].body, { enabled: false });
  sc.previewAuthors.set('m/1', 'alice');
  assert.equal(await api.removePreviews('m/1'), null);
  assert.equal(sc.callsTo('DELETE', '/v1/messages/.+/previews')[0].path, '/v1/messages/m%2F1/previews');
  const blob = await api.previewImage(IMG);
  assert.equal(blob.id, IMG);
  await assert.rejects(api.previewImage('../x'), (e) => e.status === 400);
  sc.previewAuthors.set('b1', 'bob');
  await assert.rejects(api.removePreviews('b1'), (e) => e.status === 403);
});

// ---------------------------------------------------------------- features

const HTTPS = { protocol: 'https:', host: 'chat.test' };
const LS = ':srv CAP * LS :message-tags server-time account-tag batch sasl=PLAIN draft/chathistory echo-message';

function installFeed(sc) {
  const feed = { seq: 0, waiting: [] };
  feed.cursor = () => `b1-${feed.seq}`;
  sc.on('GET', '/v1/changes', (req) => {
    if (!req.query.get('since')) return { cursor: feed.cursor(), changes: [] };
    return new Promise((resolve, reject) => {
      const w = { resolve };
      feed.waiting.push(w);
      req.init.signal?.addEventListener('abort', () => {
        feed.waiting = feed.waiting.filter((x) => x !== w);
        reject(new TypeError('aborted'));
      });
    });
  });
  feed.emit = (changes) => {
    feed.seq += 1;
    for (const w of feed.waiting.splice(0)) w.resolve({ cursor: feed.cursor(), changes });
  };
  return feed;
}

async function boot({ setup = () => {} } = {}) {
  const clock = createFakeClock();
  const sc = createFakeSidecar();
  const feed = installFeed(sc);
  sc.on('GET', '/v1/channels/details', () => ({ channels: [{ name: '#general', archived: false, description: '', is_op: false }] }));
  setup(sc);
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch, setTimeout: clock.setTimeout });
  const sf = socketFactory();
  const client = createClient({
    config: { workspace: 'Org chat', ircUrl: '/irc', apiUrl: '/api', defaultChannels: [], allowInsecure: false, apiEnabled: true },
    location: HTTPS,
    createSocket: sf.create,
    storage: memoryStorage(),
    timers: clock,
    now: clock.now,
    random: () => 1,
    pacing: { limit: 10_000 },
  });
  const blobs = { made: [], revoked: [] };
  const features = createFeatures({
    client,
    api,
    timers: clock,
    now: clock.now,
    location: HTTPS,
    clientId: 'tab-one',
    createObjectURL: (b) => {
      const u = `blob:https://chat.test/${b.id}`;
      blobs.made.push(u);
      return u;
    },
    revokeObjectURL: (u) => blobs.revoked.push(u),
  });
  assert.equal(features.signIn('alice', 'pw'), true);
  const s = sf.sockets[0];
  s.open();
  s.recv(LS);
  const req = s.sent.find((l) => l.startsWith('CAP REQ'));
  s.recv(`:srv CAP * ACK :${req.slice('CAP REQ :'.length)}`);
  s.recv('AUTHENTICATE +');
  s.recv(':srv 900 * alice!alice@dsc.local alice :You are now logged in as alice');
  s.recv(':srv 903 * :SASL authentication successful');
  s.recv(':srv 001 alice :Welcome');
  s.recv(':srv 005 alice CHATHISTORY=200 PREFIX=(o)@ :are supported');
  s.recv('@account=alice :alice!alice@dsc.local JOIN #general');
  s.recv(':srv 353 alice = #general :alice bob carol');
  s.recv(':srv 366 alice #general :End of /NAMES list.');
  await settle(clock, 1000);
  return {
    clock,
    sc,
    feed,
    client,
    features,
    state: client.state,
    s,
    blobs,
    async emit(changes) {
      feed.emit(changes);
      await settle(clock, 400);
    },
  };
}

test('features: previews arrive with the change feed, images load as blobs, the author removes them', async () => {
  const tags = new Map(); // msgid -> previews
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/channels/([^/]+)/tags', (req) => ({
        channel: '#general',
        messages: req.query
          .get('msgids')
          .split(',')
          .map((id) => ({ msgid: id, reply_to: null, reply_count: 0, reactions: [], edited: false, deleted: false, pinned: false, file: null, broadcast: false, previews: tags.get(id) || [] })),
      }));
    },
  });
  const { features, state, sc } = t;
  assert.equal(features.previewPrefs.loaded, true, 'the setting loads at session start');
  assert.equal(features.previewsShown(), true);
  t.client.setActive('#general');
  t.s.recv('@msgid=m1;account=alice;time=2026-12-29T10:00:00.000Z :alice!alice@dsc.local PRIVMSG #general :see https://www.example.com/notes');
  t.s.recv('@msgid=m2;account=bob;time=2026-12-29T10:00:01.000Z :bob!bob@dsc.local PRIVMSG #general :and https://b.example/');
  await settle(t.clock, 500);
  const conv = state.conversations.get('#general');
  const m1 = conv.log.byMsgid.get('m1');
  const m2 = conv.log.byMsgid.get('m2');
  assert.deepEqual(m1.previews, []);

  // Another conversation's hint: nothing refetched.
  tags.set('m1', [raw()]);
  tags.set('m2', [raw({ url: 'https://b.example/', image_id: null })]);
  const before = sc.callsTo('GET', '/v1/channels/([^/]+)/tags').length;
  await t.emit([{ topic: 'previews', conv: '#random' }]);
  assert.equal(sc.callsTo('GET', '/v1/channels/([^/]+)/tags').length, before);
  await t.emit([{ topic: 'previews', conv: '#general' }]);
  assert.ok(sc.callsTo('GET', '/v1/channels/([^/]+)/tags').length > before);
  assert.equal(m1.previews[0].title, 'Lab notes');
  assert.equal(m2.previews[0].imageId, null);

  // The image: fetched from the sidecar with the bearer token, shown as a blob.
  assert.equal(features.previewImageUrl(m1.previews[0]), null, 'loading');
  await settle(t.clock, 100);
  assert.equal(features.previewImageUrl(m1.previews[0]), `blob:https://chat.test/${IMG}`);
  assert.equal(sc.callsTo('GET', '/v1/previews/images/.+').length, 1);
  assert.equal(features.previewImageFailed(m1.previews[0]), false);
  assert.equal(features.previewImageUrl(m2.previews[0]), null, 'no image');
  assert.equal(features.previewImageUrl(null), null);

  // Remove: only for the author, and only with previews.
  assert.equal(features.canRemovePreviews(m1), true);
  assert.equal(features.canRemovePreviews(m2), false, "bob's message");
  assert.equal(await features.removePreviews('#general', m2), false);
  sc.previewAuthors.set('m1', 'alice');
  assert.equal(await features.removePreviews('#general', m1), true);
  assert.deepEqual(m1.previews, []);
  assert.equal(state.toasts.at(-1).text, PREVIEW_NOTICES.removed);
  assert.equal(await features.removePreviews('#nowhere', m1), false);
  // The sidecar says no (someone else's message after all): a toast.
  m1.previews = normalizePreviews([raw()]);
  sc.previewAuthors.set('m1', 'bob');
  assert.equal(await features.removePreviews('#general', m1), false);
  assert.equal(state.toasts.at(-1).text, PREVIEW_NOTICES.notAuthor);
  sc.on('DELETE', '/v1/messages/([^/]+)/previews', () => ({ status: 404, body: { error: 'not found' } }));
  assert.equal(await features.removePreviews('#general', m1), false);
  assert.equal(state.toasts.at(-1).text, PREVIEW_NOTICES.removeFailed);

  // The setting: saved on the sidecar; a prefs hint reloads it.
  const rev = state.side.previewsRev;
  assert.equal(await features.setLinkPreviews(false), true);
  assert.equal(features.previewsShown(), false);
  assert.ok(state.side.previewsRev > rev);
  sc.previewPrefs.set('alice', true);
  await t.emit([{ topic: 'prefs' }]);
  assert.equal(features.previewPrefs.enabled, true, 'changed on another device');
  sc.on('PUT', '/v1/preferences/link-previews', () => ({ status: 500, body: { error: 'internal error' } }));
  assert.equal(await features.setLinkPreviews(false), false);
  assert.equal(state.toasts.at(-1).text, PREVIEW_NOTICES.saveFailed);
  assert.equal(features.previewPrefs.enabled, true);

  // Sign-out revokes preview images and forgets the setting.
  features.signOut?.();
  features.stop?.();
  await settle(t.clock, 100);
  assert.ok(t.blobs.revoked.includes(`blob:https://chat.test/${IMG}`));
});

test('features: a DM refetches its latest page; an older sidecar has no previews or setting', async () => {
  const t = await boot({
    setup(sc) {
      sc.on('GET', '/v1/preferences/link-previews', () => ({ status: 404, body: { error: 'not found' } }));
      sc.on('GET', '/v1/dms/([^/]+)/messages', (req) => ({
        peer: req.params[0],
        has_more: false,
        messages: [
          { msgid: 'd1', ts: '2026-12-29T10:00:00Z', command: 'PRIVMSG', prefix: 'bob!b@h', account: 'bob', target: 'alice', text: 'https://www.example.com/notes', tags: {}, reply_to: null, reply_count: 0, reactions: [], edited: false, deleted: false, pinned: false, file: null, broadcast: false, previews: [raw()] },
        ],
      }));
    },
  });
  assert.equal(t.features.previewPrefs.available, false);
  assert.equal(t.features.previewsShown(), false);
  t.client.openDm('bob');
  await settle(t.clock, 500);
  const before = t.sc.callsTo('GET', '/v1/dms/([^/]+)/messages').length;
  await t.emit([{ topic: 'previews', conv: '@bob' }]);
  assert.equal(t.sc.callsTo('GET', '/v1/dms/([^/]+)/messages').length, before + 1);
  const d1 = t.state.conversations.get('bob').log.byMsgid.get('d1');
  assert.equal(d1.previews[0].host, 'example.com');
});

// ---------------------------------------------------------------- rendering

test('cards render as text with stable test ids; hidden while previews are off', async () => {
  const { installMiniDom } = await import('./helpers/mini-dom.mjs');
  const { messageNode, previewCardsNode } = await import('../public/js/ui/messages-view.js');
  const uninstall = installMiniDom();
  try {
    assert.equal(previewCardsNode([], {}), null);
    const previews = normalizePreviews([
      raw({ title: '<b>not markup</b>' }),
      raw({ url: 'https://b.example/', title: '', description: 'Only text', site_name: '', image_id: null }),
    ]);
    const loaded = previewCardsNode(previews, { previewImageUrl: () => 'blob:x' });
    const cards = loaded.findAll((e) => e.dataset.testid === 'link-preview');
    assert.equal(cards.length, 2);
    assert.equal(cards[0].dataset.url, 'https://www.example.com/notes');
    const title = loaded.byTestid('link-preview-title')[0];
    assert.equal(title.textContent, '<b>not markup</b>');
    assert.equal(title.getAttribute('href'), 'https://www.example.com/notes');
    assert.equal(title.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(loaded.byTestid('link-preview-image')[0].children[0].src, 'blob:x');
    const sites = loaded.findAll((e) => e.dataset.testid === 'link-preview-site').map((e) => e.textContent);
    assert.deepEqual(sites, ['Example', 'b.example']);
    assert.equal(cards[1].findAll((e) => e.dataset.testid === 'link-preview-title').length, 0);
    assert.equal(cards[1].byTestid('link-preview-description')[0].textContent, 'Only text');
    // Loading and failed images.
    const loading = previewCardsNode(previews.slice(0, 1), { previewImageUrl: () => null });
    assert.ok(loading.byTestid('link-preview-image-loading')[0]);
    const failed = previewCardsNode(previews.slice(0, 1), { previewImageUrl: () => null, previewImageFailed: () => true });
    assert.equal(failed.findAll((e) => /link-preview-image/.test(e.dataset.testid || '')).length, 0);
    assert.ok(previewCardsNode(previews.slice(0, 1)).byTestid('link-preview-image-loading')[0]);

    const msg = makeMessage({ msgid: 'm1', author: 'bob', text: 'see https://www.example.com/notes', previews });
    const on = messageNode(msg, true, { selfNick: 'alice', actions: {} });
    assert.ok(on.byTestid('link-previews')[0]);
    const off = messageNode(msg, true, { selfNick: 'alice', actions: {}, previewsOn: false });
    assert.equal(off.byTestid('link-previews').length, 0);
  } finally {
    uninstall();
  }
});
