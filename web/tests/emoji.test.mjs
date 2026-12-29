// Emoji: built-in data, picker search and recently used, grid keys,
// `:shortcode:` autocomplete helpers, custom emoji over the sidecar API
// (CRUD, magic-byte reject), and the blob URL registry (revoked on sign-out).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import {
  activeShortcodeQuery,
  applyShortcode,
  CATEGORIES,
  createCustomEmoji,
  createRecents,
  customReactionName,
  emojiByChar,
  emojiByCode,
  insertAt,
  itemForValue,
  LIST_RETRY_MS,
  moveIndex,
  pickerItems,
  reactable,
  RECENT_KEY,
  searchEmoji,
  splitCustomEmoji,
  UNICODE_EMOJI,
} from '../public/js/core/emoji.js';
import { COMMON_REACTIONS } from '../public/js/core/meta.js';
import { createFakeClock } from './helpers/fakes.mjs';
import { createFakeSidecar, flush } from './helpers/fake-sidecar.mjs';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const GIF = new TextEncoder().encode('GIF89a tiny');

function fakeStorage(initial = {}) {
  const m = new Map(Object.entries(initial));
  return {
    map: m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

// ---------------------------------------------------------------- data

test('built-in emoji: unique characters and shortcodes, every category filled', () => {
  const chars = new Set();
  const codes = new Set();
  for (const e of UNICODE_EMOJI) {
    assert.ok(!chars.has(e.char), `duplicate ${e.char}`);
    chars.add(e.char);
    for (const c of e.codes) {
      assert.match(c, /^[a-z0-9_+-]+$/, c);
      assert.ok(!codes.has(c), `duplicate :${c}:`);
      codes.add(c);
    }
    assert.ok(CATEGORIES.some((c) => c.id === e.cat));
  }
  for (const c of CATEGORIES) assert.ok(UNICODE_EMOJI.some((e) => e.cat === c.id), c.id);
  assert.ok(UNICODE_EMOJI.length > 500);
  for (const r of COMMON_REACTIONS) assert.ok(emojiByChar(r), `${r} is in the picker`);
  assert.equal(emojiByCode('thumbsup').char, '👍');
  assert.equal(emojiByCode('+1').char, '👍');
  assert.equal(emojiByCode('TADA').char, '🎉');
  assert.equal(emojiByCode('nope_not_here'), null);
});

// ---------------------------------------------------------------- search

test('search: by shortcode, alias, word, and keyword; best matches first', () => {
  assert.equal(searchEmoji('thumbsup')[0].char, '👍');
  assert.equal(searchEmoji('+1')[0].char, '👍');
  assert.equal(searchEmoji(':tada:')[0].char, '🎉', 'colons are ignored');
  assert.equal(searchEmoji('TADA')[0].char, '🎉', 'case-insensitive');
  // Exact beats prefix beats word prefix beats keyword.
  const smile = searchEmoji('smile').map((e) => e.char);
  assert.equal(smile[0], '😄');
  assert.ok(smile.includes('🙂'), 'word prefix: slightly_smiling_face');
  assert.ok(smile.includes('😀'), 'keyword: grinning');
  assert.ok(smile.indexOf('😄') < smile.indexOf('😀'));
  // Keywords: "celebrate" finds the party emoji.
  assert.ok(searchEmoji('celebrate').some((e) => e.char === '🎉'));
  assert.deepEqual(searchEmoji(''), []);
  assert.deepEqual(searchEmoji('   ::  '), []);
  assert.deepEqual(searchEmoji('zzzzqqq'), []);
  assert.equal(searchEmoji('a', { limit: 5 }).length, 5);
});

test('search includes custom emoji by name', () => {
  const custom = ['party_parrot', 'shipit'];
  const r = searchEmoji('party', { custom });
  assert.deepEqual(r[0], { type: 'custom', name: 'party_parrot', code: 'party_parrot', value: ':party_parrot:' });
  assert.ok(r.some((e) => e.char === '🥳'));
  assert.equal(searchEmoji('ship', { custom })[0].char, '🚢', 'an exact built-in match wins');
  assert.equal(searchEmoji('ship', { custom })[1].name, 'shipit');
  assert.equal(searchEmoji('parrot', { custom })[0].name, 'party_parrot', 'word prefix');
});

test('picker items: query wins over the tab; recent, custom, and category tabs', () => {
  const recent = ['🎉', ':shipit:', ':gone:', '👍'];
  const custom = ['shipit'];
  assert.deepEqual(
    pickerItems({ tab: 'recent', recent, custom }).map((i) => i.char || i.value),
    ['🎉', ':shipit:', '👍'],
    'deleted custom emoji drop out of recents',
  );
  assert.deepEqual(pickerItems({ tab: 'custom', recent, custom }).map((i) => i.value), [':shipit:']);
  const food = pickerItems({ tab: 'food' });
  assert.ok(food.length > 20 && food.every((e) => e.cat === 'food'));
  assert.equal(pickerItems({ query: 'pizza', tab: 'smileys' })[0].char, '🍕');
  assert.equal(itemForValue('👍').code, '+1');
  assert.equal(itemForValue(':x1:', ['x1']).type, 'custom');
  assert.equal(itemForValue('<b>'), null);
});

test('grid keys move by one, by a row, and to the ends', () => {
  // 20 cells, 8 wide.
  assert.equal(moveIndex(0, 'ArrowRight', 20, 8), 1);
  assert.equal(moveIndex(19, 'ArrowRight', 20, 8), 19);
  assert.equal(moveIndex(0, 'ArrowLeft', 20, 8), 0);
  assert.equal(moveIndex(3, 'ArrowDown', 20, 8), 11);
  assert.equal(moveIndex(13, 'ArrowDown', 20, 8), 13, 'no cell below');
  assert.equal(moveIndex(11, 'ArrowUp', 20, 8), 3);
  assert.equal(moveIndex(3, 'ArrowUp', 20, 8), 3);
  assert.equal(moveIndex(9, 'Home', 20, 8), 0);
  assert.equal(moveIndex(0, 'End', 20, 8), 19);
  assert.equal(moveIndex(0, 'PageDown', 20, 8), 19);
  assert.equal(moveIndex(5, 'x', 20, 8), 5);
  assert.equal(moveIndex(50, 'ArrowLeft', 20, 8), 18, 'clamped first');
  assert.equal(moveIndex(0, 'ArrowRight', 0, 8), -1);
});

// ---------------------------------------------------------------- recents

test('recents: most recent first, deduplicated, capped, emoji values only', () => {
  const storage = fakeStorage();
  const r = createRecents({ storage, max: 3 });
  assert.deepEqual(r.list(), []);
  assert.equal(r.add('👍'), true);
  r.add('🎉');
  r.add(':shipit:');
  r.add('👍');
  assert.deepEqual(r.list(), ['👍', ':shipit:', '🎉']);
  r.add('🔥');
  assert.deepEqual(r.list(), ['🔥', '👍', ':shipit:']);
  // Anything else is refused, so nothing but emoji ever reaches storage.
  for (const bad of ['hunter2', 'Bearer abc', ':Bad Name:', '', null, 42, '<img src=x>']) {
    assert.equal(r.add(bad), false, String(bad));
  }
  assert.deepEqual(JSON.parse(storage.map.get(RECENT_KEY)), ['🔥', '👍', ':shipit:']);
  assert.deepEqual([...storage.map.keys()], [RECENT_KEY], 'one key, nothing else');

  // Reloaded from storage; junk entries are dropped.
  storage.setItem(RECENT_KEY, JSON.stringify(['🎉', 'password', '🎉', ':ok_1:', { x: 1 }]));
  assert.deepEqual(createRecents({ storage }).list(), ['🎉', ':ok_1:']);
  storage.setItem(RECENT_KEY, '{not json');
  assert.deepEqual(createRecents({ storage }).list(), []);
  r.clear();
  assert.equal(storage.map.has(RECENT_KEY), false);
});

test('recents work without storage and when storage throws', () => {
  const none = createRecents({ storage: null });
  none.add('👍');
  assert.deepEqual(none.list(), ['👍']);
  const broken = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('quota');
    },
    removeItem() {},
  };
  const r = createRecents({ storage: broken });
  r.add('🎉');
  assert.deepEqual(r.list(), ['🎉']);
});

// ---------------------------------------------------------------- shortcodes in the composer

test('shortcode query: after a colon at a word start, two characters or more', () => {
  assert.deepEqual(activeShortcodeQuery('hi :tad', 7), { start: 3, query: 'tad' });
  assert.deepEqual(activeShortcodeQuery(':+1', 3), { start: 0, query: '+1' });
  assert.deepEqual(activeShortcodeQuery('(:Party', 7), { start: 1, query: 'party' });
  assert.deepEqual(activeShortcodeQuery('hi :tad more', 7), { start: 3, query: 'tad' }, 'caret decides');
  assert.equal(activeShortcodeQuery('hi :t', 5), null, 'one character');
  assert.equal(activeShortcodeQuery('see http://example', 18), null, 'not in URLs');
  assert.equal(activeShortcodeQuery('at 10:30', 8), null, 'not in times');
  assert.equal(activeShortcodeQuery('hi :tada: ', 10), null, 'finished');
  assert.equal(activeShortcodeQuery('a:bc', 4), null);
});

test('applying a shortcode replaces the query and adds one space', () => {
  assert.deepEqual(applyShortcode('hi :tad', 7, 3, '🎉'), { text: 'hi 🎉 ', caret: 3 + '🎉'.length + 1 });
  assert.deepEqual(applyShortcode('hi :tad there', 7, 3, ':shipit:'), { text: 'hi :shipit: there', caret: 11 });
  assert.deepEqual(insertAt('ab', 1, 1, '👍'), { text: 'a👍b', caret: 1 + '👍'.length });
  assert.deepEqual(insertAt('abcd', 1, 3, 'X'), { text: 'aXd', caret: 2 }, 'replaces the selection');
  assert.deepEqual(insertAt('ab', undefined, undefined, '!'), { text: 'ab!', caret: 3 });
});

// ---------------------------------------------------------------- custom rendering helpers

test('custom shortcodes split out only for known names', () => {
  const has = (n) => n === 'shipit' || n === 'b2';
  assert.deepEqual(splitCustomEmoji('go :shipit: now :nope:', has), [
    { type: 'text', text: 'go ' },
    { type: 'emoji', name: 'shipit', text: ':shipit:' },
    { type: 'text', text: ' now :nope:' },
  ]);
  assert.deepEqual(splitCustomEmoji(':shipit::shipit:', has).map((p) => p.type), ['emoji', 'emoji']);
  assert.deepEqual(splitCustomEmoji(':a1:b2:', has), [
    { type: 'text', text: ':a1' },
    { type: 'emoji', name: 'b2', text: ':b2:' },
  ]);
  assert.deepEqual(splitCustomEmoji('10:30 and :Shipit:', has), [{ type: 'text', text: '10:30 and :Shipit:' }]);
  assert.deepEqual(splitCustomEmoji('', has), []);
  assert.equal(customReactionName(':shipit:'), 'shipit');
  assert.equal(customReactionName('🎉'), null);
  assert.equal(customReactionName(':shipit: '), null);
  // Reactions are capped at 32 bytes: `:` + 30 + `:` fits, 31 does not.
  assert.equal(reactable({ type: 'custom', name: 'a'.repeat(30) }), true);
  assert.equal(reactable({ type: 'custom', name: 'a'.repeat(31) }), false);
  assert.equal(reactable(emojiByChar('🏳️‍🌈')), true);
});

// ---------------------------------------------------------------- API and registry

function setup() {
  const clock = createFakeClock();
  const sc = createFakeSidecar();
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch, setTimeout: clock.setTimeout });
  api.setCredentials('alice', 'pw');
  const urls = { made: [], revoked: [] };
  let n = 0;
  const changes = { count: 0 };
  const reg = createCustomEmoji({
    api,
    createObjectURL: (blob) => {
      const u = `blob:emoji-${++n}`;
      urls.made.push({ u, blob });
      return u;
    },
    revokeObjectURL: (u) => urls.revoked.push(u),
    onChange: () => {
      changes.count += 1;
    },
    now: clock.now,
  });
  return { clock, sc, api, reg, urls, changes };
}

test('api: emoji CRUD over multipart, bearer image fetch, name checks', async () => {
  const { sc, api } = setup();
  const created = await api.uploadEmoji('shipit', new Blob([PNG], { type: 'image/png' }));
  assert.equal(created.name, 'shipit');
  assert.equal(created.url, '/v1/emoji/shipit/image');
  const [post] = sc.callsTo('POST', '/v1/emoji');
  assert.ok(post.body instanceof FormData, 'multipart body');
  assert.equal(post.headers['content-type'], undefined, 'fetch sets the boundary');
  assert.match(post.headers.authorization, /^Bearer /);
  assert.equal(post.body.get('name'), 'shipit');

  assert.deepEqual((await api.emojiList()).emoji.map((e) => e.name), ['shipit']);
  const blob = await api.emojiImage('shipit');
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), PNG);
  const [img] = sc.callsTo('GET', '/v1/emoji/shipit/image');
  assert.match(img.headers.authorization, /^Bearer /, 'images need the bearer token');
  for (const c of sc.calls) assert.doesNotMatch(c.url, /t1000/, 'token never in a URL');

  // Magic bytes decide: SVG and HTML with an image type are refused.
  const svg = new Blob(['<svg onload="alert(1)"/>'], { type: 'image/png' });
  await assert.rejects(api.uploadEmoji('svg', svg), (e) => e.status === 415);
  await assert.rejects(api.uploadEmoji('html', new Blob(['<!doctype html>'], { type: 'image/gif' })), (e) => e.status === 415);
  await assert.rejects(api.uploadEmoji('shipit', new Blob([GIF])), (e) => e.status === 409);
  await assert.rejects(api.uploadEmoji('big', new Blob([PNG, new Uint8Array(256 * 1024)])), (e) => e.status === 413);
  // Bad names never reach the network (no path tricks).
  const before = sc.calls.length;
  for (const bad of ['Ship It', 'x', '../x', 'a'.repeat(33), ':x:']) {
    await assert.rejects(api.uploadEmoji(bad, new Blob([PNG])), (e) => e.status === 400, bad);
    await assert.rejects(api.emojiImage(bad), (e) => e.status === 400, bad);
    await assert.rejects(api.deleteEmoji(bad), (e) => e.status === 400, bad);
  }
  assert.equal(sc.calls.length, before);

  // Delete: uploader only.
  const bob = createApi({ baseUrl: '/api', fetch: sc.fetch });
  bob.setCredentials('bob', 'pw2');
  await assert.rejects(bob.deleteEmoji('shipit'), (e) => e.status === 403);
  await api.deleteEmoji('shipit');
  await assert.rejects(api.emojiImage('shipit'), (e) => e.status === 404);
  await assert.rejects(api.deleteEmoji('shipit'), (e) => e.status === 404);
  assert.deepEqual((await api.emojiList()).emoji, []);
});

test('registry: list, blob URLs on demand, upload and delete refresh', async () => {
  const { sc, reg, urls, changes } = setup();
  sc.addEmoji('shipit', 'alice', PNG);
  sc.addEmoji('wave', 'bob', GIF);
  assert.equal(reg.loaded, false);
  assert.equal(reg.has('shipit'), false);
  reg.ensureLoaded();
  reg.ensureLoaded(); // one request
  await flush();
  assert.equal(sc.callsTo('GET', '/v1/emoji').length, 1);
  assert.equal(reg.loaded, true);
  assert.deepEqual(reg.names(), ['shipit', 'wave']);
  assert.equal(reg.entry('wave').uploader, 'bob');
  assert.ok(changes.count > 0);

  // url() starts a bearer fetch and returns the blob URL once it lands.
  assert.equal(reg.url('shipit'), null);
  await flush();
  assert.equal(reg.url('shipit'), 'blob:emoji-1');
  assert.equal(sc.callsTo('GET', '/v1/emoji/shipit/image').length, 1);
  assert.equal(reg.url('shipit'), 'blob:emoji-1', 'cached');
  assert.equal(reg.url('nope'), null, 'unknown names never fetch');
  assert.equal(sc.callsTo('GET', '/v1/emoji/nope/image').length, 0);

  await reg.upload('party', new Blob([GIF]));
  assert.deepEqual(reg.names(), ['party', 'shipit', 'wave']);
  await reg.remove('party');
  assert.deepEqual(reg.names(), ['shipit', 'wave']);
  await assert.rejects(reg.remove('wave'), (e) => e.status === 403);
  await assert.rejects(reg.upload('bad', new Blob(['GIF00 nope'])), (e) => e.status === 415);
  assert.deepEqual(urls.revoked, []);
});

test('registry: a failed image renders as text; a failed list is retried later', async () => {
  const { sc, reg, clock } = setup();
  sc.addEmoji('shipit');
  sc.on('GET', '/v1/emoji/shipit/image', () => ({ status: 500, body: { error: 'x' } }));
  reg.ensureLoaded();
  await flush();
  reg.url('shipit');
  await flush();
  assert.equal(reg.failed('shipit'), true);
  assert.equal(reg.url('shipit'), null);

  const s2 = setup();
  s2.sc.on('GET', '/v1/emoji', () => ({ status: 500, body: { error: 'down' } }));
  s2.reg.ensureLoaded();
  await flush();
  assert.equal(s2.reg.loaded, false);
  s2.reg.ensureLoaded();
  await flush();
  assert.equal(s2.sc.callsTo('GET', '/v1/emoji').length, 1, 'no hammering');
  s2.clock.advance(LIST_RETRY_MS);
  s2.sc.on('GET', '/v1/emoji', () => ({ emoji: [] }));
  s2.reg.ensureLoaded();
  await flush();
  assert.equal(s2.reg.loaded, true);
  assert.ok(clock);
});

test('registry: reset on sign-out revokes every blob URL and drops late loads', async () => {
  const { sc, reg, urls } = setup();
  sc.addEmoji('shipit');
  sc.addEmoji('wave');
  reg.ensureLoaded();
  await flush();
  reg.url('shipit');
  reg.url('wave');
  await flush();
  assert.equal(reg.size, 2);
  reg.reset();
  assert.deepEqual(urls.revoked.sort(), ['blob:emoji-1', 'blob:emoji-2']);
  assert.equal(reg.size, 0);
  assert.equal(reg.loaded, false);
  assert.equal(reg.has('shipit'), false);
  assert.equal(reg.url('shipit'), null);

  // A list or image fetch in flight at sign-out is dropped when it lands.
  reg.ensureLoaded();
  await flush();
  reg.url('shipit');
  reg.reset();
  await flush();
  assert.equal(reg.size, 0);
  assert.equal(urls.made.length, 2, 'no URL made after sign-out');
  reg.refresh().catch(() => {});
  reg.reset();
  await flush();
  assert.equal(reg.loaded, false, 'late list ignored');
});

test('registry: re-upload under the same name fetches the new image', async () => {
  const { sc, reg } = setup();
  sc.addEmoji('shipit', 'alice', PNG);
  reg.ensureLoaded();
  await flush();
  reg.url('shipit');
  await flush();
  const first = reg.url('shipit');
  await reg.remove('shipit');
  await reg.upload('shipit', new Blob([GIF]));
  reg.url('shipit');
  await flush();
  assert.notEqual(reg.url('shipit'), first);
  assert.equal(sc.callsTo('GET', '/v1/emoji/shipit/image').length, 2);
});
