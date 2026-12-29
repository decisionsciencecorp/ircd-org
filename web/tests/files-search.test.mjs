// File helpers (sizes, names, blob URL cache) and search helpers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBlobCache, fileMessageUrl, formatSize, isInlineImage, uploadName } from '../public/js/core/files.js';
import {
  convDisplay,
  HAS_VALUES,
  highlightSegments,
  highlightTerms,
  isSearchable,
  parseHas,
  SEARCH_HINTS,
  searchQueryError,
} from '../public/js/core/search.js';
import { flush } from './helpers/fake-sidecar.mjs';

test('image types and sizes', () => {
  assert.equal(isInlineImage({ mime: 'image/PNG' }), true);
  assert.equal(isInlineImage({ mime: 'image/webp' }), true);
  assert.equal(isInlineImage({ mime: 'image/svg+xml' }), false, 'never inline SVG');
  assert.equal(isInlineImage({ mime: 'application/pdf' }), false);
  assert.equal(isInlineImage(null), false);
  assert.equal(formatSize(0), '0 B');
  assert.equal(formatSize(1023), '1023 B');
  assert.equal(formatSize(1536), '1.5 KB');
  assert.equal(formatSize(48213), '47 KB');
  assert.equal(formatSize(20 * 1024 * 1024), '20 MB');
  assert.equal(formatSize(3 * 1024 ** 4), '3072 GB');
  assert.equal(formatSize(-1), '');
  assert.equal(formatSize('x'), '');
});

test('upload names and file message URLs', () => {
  const now = Date.parse('2026-12-28T15:04:09.870Z');
  assert.equal(uploadName({ name: ' plan.pdf ' }, now), 'plan.pdf');
  assert.equal(uploadName({ name: 'image.png', type: 'image/png' }, now), 'pasted-20261228T150409.png');
  assert.equal(uploadName({ name: '', type: 'image/jpeg' }, now), 'pasted-20261228T150409.jpg');
  assert.equal(uploadName({}, now), 'pasted-20261228T150409.png');
  assert.equal(uploadName({ name: 'x'.repeat(300) }, now).length, 200);
  const file = { url: '/v1/files/abc' };
  assert.equal(fileMessageUrl('/api/', file, { protocol: 'https:', host: 'chat.test' }), 'https://chat.test/api/v1/files/abc');
  assert.equal(fileMessageUrl(undefined, file, { protocol: 'https:', host: 'chat.test' }), 'https://chat.test/api/v1/files/abc');
  assert.equal(fileMessageUrl('https://api.example/x', file, { protocol: 'https:', host: 'chat.test' }), 'https://api.example/x/v1/files/abc');
});

test('blob cache: one fetch per id, failures remembered, revoke on sign-out', async () => {
  const fetched = [];
  const revoked = [];
  let changes = 0;
  let fail = false;
  let release = null;
  const cache = createBlobCache({
    fetchBlob: (id) => {
      fetched.push(id);
      if (id === 'slow') return new Promise((r) => (release = r));
      return fail ? Promise.reject(new Error('404')) : Promise.resolve({ id });
    },
    createObjectURL: (b) => `blob:${b.id}`,
    revokeObjectURL: (u) => revoked.push(u),
    onChange: () => changes++,
  });
  assert.equal(cache.get('a'), null);
  assert.equal(cache.get('a'), null, 'still loading: no second fetch');
  await flush();
  assert.deepEqual(fetched, ['a']);
  assert.equal(cache.get('a'), 'blob:a');
  assert.equal(await cache.ensure('a'), 'blob:a');
  assert.equal(changes, 1);
  assert.equal(cache.size, 1);

  fail = true;
  assert.equal(cache.get('b'), null);
  await flush();
  assert.equal(cache.failed('b'), true);
  assert.equal(cache.get('b'), null);
  await flush();
  assert.deepEqual(fetched, ['a', 'b'], 'a failure is not retried by get()');
  cache.retry('b');
  fail = false;
  assert.equal(await cache.ensure('b'), 'blob:b');
  assert.equal(cache.get('c', { load: false }), null);
  assert.equal(fetched.includes('c'), false);

  // A fetch still running at sign-out is dropped.
  const p = cache.ensure('slow');
  cache.revokeAll();
  assert.deepEqual(revoked.sort(), ['blob:a', 'blob:b']);
  assert.equal(cache.size, 0);
  release({ id: 'slow' });
  await assert.rejects(p, /signed out/);
  assert.equal(cache.get('slow', { load: false }), null);
  assert.equal(cache.failed('slow'), false);
});

test('search hints and terms to highlight', () => {
  assert.deepEqual(SEARCH_HINTS.map((x) => x.token.split(':')[0]), ['in', 'in', 'from', 'on', 'before', 'after', 'has', 'has', 'has', 'has']);
  assert.deepEqual(
    SEARCH_HINTS.filter((x) => x.token.startsWith('has:')).map((x) => x.token),
    HAS_VALUES.map((v) => `has:${v}`),
  );
  for (const hint of SEARCH_HINTS) {
    assert.ok(hint.insert && hint.token.startsWith(hint.insert.trim().replace(/[#@]$/, '')), hint.token);
    assert.ok(Object.isFrozen(hint));
  }
  assert.equal(SEARCH_HINTS.find((x) => x.token === 'has:link').insert, 'has:link ');
  assert.deepEqual(highlightTerms('deploy in:#lab from:@bob on:2026-12-28 Deploy'), ['deploy']);
  assert.deepEqual(highlightTerms('deploy has:link HAS:pin has:file'), ['deploy'], 'has: is a modifier, not a word');
  assert.deepEqual(highlightTerms('"has:link"'), ['has:link'], 'quoted, it is a phrase');
  assert.deepEqual(highlightTerms('"big   plan" plan-b !!!'), ['big plan', 'plan', 'b']);
  assert.deepEqual(highlightTerms('"unterminated phrase'), ['unterminated phrase']);
  assert.deepEqual(highlightTerms('"" "!!"'), []);
  assert.deepEqual(highlightTerms(null), []);
  assert.deepEqual(highlightTerms('Café naïve'), ['naïve', 'café']);
});

test('highlight segments match whole words only', () => {
  const segs = highlightSegments('Plan the big  plan, not planning. PLAN!', ['big plan', 'plan']);
  assert.deepEqual(
    segs.filter((s) => s.match).map((s) => s.text),
    ['Plan', 'big  plan', 'PLAN'],
  );
  assert.equal(segs.map((s) => s.text).join(''), 'Plan the big  plan, not planning. PLAN!');
  assert.deepEqual(highlightSegments('a.b*c', ['b*c']), [{ text: 'a.', match: false }, { text: 'b*c', match: true }]);
  assert.deepEqual(highlightSegments('text', []), [{ text: 'text', match: false }]);
  assert.deepEqual(highlightSegments('', ['x']), []);
  assert.deepEqual(highlightSegments(null, null), []);
});

test('searchable queries and labels', () => {
  assert.equal(isSearchable('  '), false);
  assert.equal(isSearchable('in:#lab'), true);
  assert.equal(isSearchable('é'.repeat(600)), false, 'over 1024 bytes');
  assert.equal(isSearchable(null), false);
  assert.equal(convDisplay('@bob'), 'bob');
  assert.equal(convDisplay('#lab'), '#lab');
  assert.equal(convDisplay(undefined), '');
});

test('has: filters: parsed, deduplicated, unknown values named', () => {
  assert.deepEqual(parseHas('deploy has:link HAS:Pin has:link in:#lab'), { has: ['link', 'pin'], unknown: [] });
  assert.deepEqual(parseHas('has:file has:reaction'), { has: ['file', 'reaction'], unknown: [] });
  assert.deepEqual(parseHas('"has:image" plain'), { has: [], unknown: [] }, 'quoted text is not a modifier');
  assert.deepEqual(parseHas('has:image has:links has:image has:'), { has: [], unknown: ['image', 'links', ''] });
  assert.deepEqual(parseHas(null), { has: [], unknown: [] });
  assert.equal(searchQueryError('has:pin has:reaction from:@bob'), null);
  assert.equal(searchQueryError('x'), null);
  assert.equal(searchQueryError('has:image'), 'has:image is not a search filter. Use has:file, has:link, has:pin, has:reaction.');
  assert.match(searchQueryError('x has:'), /^An empty has: is not a search filter/);
  // A query of only has: modifiers is worth sending.
  assert.equal(isSearchable('has:link'), true);
});
