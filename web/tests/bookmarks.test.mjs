// Conversation bookmarks: URL rules, the add form, and the store driving the
// real API client against the fake sidecar.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, createApi } from '../public/js/core/api.js';
import {
  addErrorText,
  BOOKMARK_ERRORS,
  bookmarkHost,
  createBookmarks,
  MAX_BOOKMARK_TITLE,
  MAX_BOOKMARK_URL,
  MAX_BOOKMARKS,
  normalizeBookmark,
  safeBookmarkUrl,
  validateBookmark,
} from '../public/js/core/bookmarks.js';
import { createFakeClock } from './helpers/fakes.mjs';
import { createFakeSidecar, flush } from './helpers/fake-sidecar.mjs';

const ch = (n) => String.fromCharCode(n);
const LAB = { key: '#general', label: '#general', name: '#general', channel: true };

test('safe URLs: http and https with a host only', () => {
  for (const ok of [
    'https://example.com',
    'http://example.com/',
    'HTTPS://Example.COM/a/b?c=d#e',
    'https://example.com:8443/path',
    'http://localhost:8080',
    'https://[::1]:443/',
    'https://bücher.example/',
  ]) {
    assert.equal(safeBookmarkUrl(ok), ok, ok);
  }
  assert.equal(safeBookmarkUrl('  https://example.com/x  '), 'https://example.com/x', 'trimmed');
  for (const bad of [
    'javascript:alert(1)',
    'JavaScript://example.com/%0aalert(1)',
    ' javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'ftp://example.com/',
    'mailto:a@example.com',
    'blob:https://example.com/x',
    '//example.com/no-scheme',
    'example.com',
    'http:example.com',
    'https:/example.com',
    'https://',
    'https://user:pw@example.com/',
    'https://example.com@evil.test/',
    'https://exa mple.com/',
    `https://example.com/${ch(9)}x`,
    `https://example.com/${ch(10)}x`,
    `https://example.com/${ch(0)}`,
    `https://example.com/${ch(0x7f)}`,
    `https://example.com/${ch(0x202e)}gpj.exe`,
    `https://exa${ch(0x200b)}mple.com/`,
    'https:\\\\example.com',
    `https://example.com/${'a'.repeat(MAX_BOOKMARK_URL)}`,
    '',
    '   ',
    null,
    undefined,
    42,
  ]) {
    assert.equal(safeBookmarkUrl(bad), null, String(bad));
  }
  assert.equal(bookmarkHost('https://Docs.Example.com:8443/x'), 'docs.example.com');
  assert.equal(bookmarkHost('javascript:alert(1)'), '');
});

test('the add form: scheme added, empty title from the host, limits', () => {
  assert.deepEqual(validateBookmark({ title: ' Runbook ', url: ' https://wiki.example/run ' }), {
    ok: true,
    title: 'Runbook',
    url: 'https://wiki.example/run',
  });
  assert.deepEqual(validateBookmark({ url: 'wiki.example/run' }), { ok: true, title: 'wiki.example', url: 'https://wiki.example/run' });
  assert.deepEqual(validateBookmark({ title: '', url: 'http://ci.example:8080' }), { ok: true, title: 'ci.example', url: 'http://ci.example:8080' });
  const badUrl = { ok: false, field: 'url', error: BOOKMARK_ERRORS.url };
  assert.deepEqual(validateBookmark({ title: 'x', url: 'javascript:alert(1)' }), badUrl);
  assert.deepEqual(validateBookmark({ title: 'x', url: 'data:text/html,hi' }), badUrl);
  assert.deepEqual(validateBookmark({ title: 'x', url: '' }), badUrl);
  assert.deepEqual(validateBookmark(), badUrl);
  assert.deepEqual(validateBookmark({ title: 'x', url: null }), badUrl);
  const badTitle = { ok: false, field: 'title', error: BOOKMARK_ERRORS.title };
  assert.deepEqual(validateBookmark({ title: 'x'.repeat(MAX_BOOKMARK_TITLE + 1), url: 'https://e.com' }), badTitle);
  assert.equal(validateBookmark({ title: 'é'.repeat(MAX_BOOKMARK_TITLE), url: 'https://e.com' }).ok, true, 'characters, not bytes');
  assert.deepEqual(validateBookmark({ title: `a${ch(7)}b`, url: 'https://e.com' }), badTitle);
  assert.deepEqual(validateBookmark({ title: `a${ch(0x202e)}b`, url: 'https://e.com' }), badTitle);
  assert.deepEqual(validateBookmark({ title: null, url: 'https://e.com' }), { ok: true, title: 'e.com', url: 'https://e.com' });
});

test('sidecar rows are normalized; unsafe URLs get no href', () => {
  const row = { id: 3, conv: '#lab', title: 'Run', url: 'https://e.com', added_by: 'bob', created_at: '2026-12-28T12:00:00.000Z', can_delete: true };
  assert.deepEqual(normalizeBookmark(row), {
    id: 3,
    title: 'Run',
    url: 'https://e.com',
    href: 'https://e.com',
    addedBy: 'bob',
    createdAt: '2026-12-28T12:00:00.000Z',
    canDelete: true,
  });
  const evil = normalizeBookmark({ ...row, url: 'javascript:alert(1)', can_delete: 'yes', added_by: 5, created_at: null });
  assert.equal(evil.href, null);
  assert.equal(evil.canDelete, false);
  assert.equal(evil.addedBy, '');
  assert.equal(evil.createdAt, '');
  for (const bad of [null, 'x', {}, { ...row, id: '3' }, { ...row, id: 1.5 }, { ...row, title: 1 }, { ...row, url: null }]) {
    assert.equal(normalizeBookmark(bad), null);
  }
});

test('add errors read as text', () => {
  assert.deepEqual(addErrorText(new ApiError(409, 'too many')), { field: null, error: BOOKMARK_ERRORS.full });
  assert.deepEqual(addErrorText(new ApiError(400, 'title must be 1-120 characters')), { field: 'title', error: BOOKMARK_ERRORS.title });
  assert.deepEqual(addErrorText(new ApiError(400, 'url must be an http or https link')), { field: 'url', error: BOOKMARK_ERRORS.url });
  assert.deepEqual(addErrorText(new ApiError(400, '')), { field: 'url', error: BOOKMARK_ERRORS.url });
  assert.deepEqual(addErrorText(new ApiError(404, 'not found')), { field: null, error: BOOKMARK_ERRORS.unavailable });
  assert.equal(addErrorText(new ApiError(500, 'x')).field, null);
  assert.match(addErrorText(new ApiError(500, 'x')).error, /history service had a problem/);
  assert.match(addErrorText(null).error, /went wrong/);
});

function setup({ account = 'alice', isOk = () => true, ready, api: useApi = true } = {}) {
  const clock = createFakeClock();
  const sc = createFakeSidecar();
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch, setTimeout: clock.setTimeout });
  api.setCredentials(account, { alice: 'pw', bob: 'pw2', carol: 'pw3' }[account]);
  const changes = { n: 0 };
  const errors = [];
  const store = createBookmarks({
    api: useApi ? api : null,
    isOk,
    ready,
    onChange: () => {
      changes.n += 1;
    },
    onError: (e) => errors.push(e),
  });
  return { sc, api, store, changes, errors };
}

const seedRow = (sc, fields) => {
  const id = sc.bookmarks.length + 1000;
  sc.bookmarks.push({ id, key: '#general', title: `t${id}`, url: 'https://e.com', added_by: 'bob', created_at: '2026-12-28T12:00:00.000Z', ...fields });
  return id;
};

test('API requests: list, add, delete; bad ids never leave the client', async () => {
  const { api, sc } = setup();
  await api.bookmarks('#lab').catch(() => {});
  await api.addBookmark({ conv: '@bob', title: 'T', url: 'https://e.com' });
  await api.addBookmark().catch(() => {});
  await api.deleteBookmark(1);
  const seen = sc.calls.slice(1).map((c) => `${c.method} ${c.path}?${c.query.toString()}`);
  assert.deepEqual(seen, ['GET /v1/bookmarks?conv=%23lab', 'POST /v1/bookmarks?', 'POST /v1/bookmarks?', 'DELETE /v1/bookmarks/1?']);
  assert.deepEqual(sc.calls[2].body, { conv: '@bob', title: 'T', url: 'https://e.com' });
  assert.deepEqual(sc.calls[3].body, { title: '', url: '' });
  for (const bad of [0, -1, 1.5, '1', '../x', null, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(api.deleteBookmark(bad), (e) => e instanceof ApiError && e.status === 400, String(bad));
  }
  assert.equal(sc.calls.length, 5, 'nothing sent for bad ids');
});

test('store: load on open, add, remove own, operator, and others refused', async () => {
  const { sc, store, changes, errors } = setup();
  const bobs = seedRow(sc, { title: 'Board', url: 'https://board.example/' });
  seedRow(sc, { title: 'Evil', url: 'javascript:alert(1)' });
  assert.equal(store.key, null);
  assert.equal(store.status, null);
  assert.deepEqual(store.items, []);
  assert.equal(store.view('#general'), null);

  const loading = store.open(LAB);
  assert.equal(store.status, 'loading');
  assert.equal(store.view('#general'), null, 'hidden until loaded');
  assert.equal(await loading, true);
  assert.equal(store.key, '#general');
  assert.equal(store.status, 'ok');
  const v = store.view('#general');
  assert.deepEqual(v.items.map((b) => [b.title, b.href, b.canDelete]), [
    ['Board', 'https://board.example/', false],
    ['Evil', null, false],
  ]);
  assert.equal(v.full, false);
  assert.equal(store.view('#other'), null, 'another conversation');
  assert.ok(changes.n >= 2);

  // Add: validated first; nothing sent for a bad URL.
  const before = sc.calls.length;
  assert.deepEqual(await store.add('x', 'javascript:alert(1)'), { ok: false, field: 'url', error: BOOKMARK_ERRORS.url });
  assert.equal(sc.calls.length, before);
  const added = await store.add('', 'docs.example/start');
  assert.equal(added.ok, true);
  assert.equal(added.bookmark.title, 'docs.example');
  assert.equal(added.bookmark.url, 'https://docs.example/start');
  assert.equal(added.bookmark.canDelete, true);
  assert.deepEqual(store.items.map((b) => b.title), ['Board', 'Evil', 'docs.example']);

  // Remove: someone else's is refused (403), own works.
  assert.deepEqual(await store.remove(bobs), { ok: false, error: BOOKMARK_ERRORS.forbidden });
  assert.equal(store.items.length, 3);
  assert.deepEqual(await store.remove(added.bookmark.id), { ok: true });
  assert.deepEqual(store.items.map((b) => b.title), ['Board', 'Evil']);
  // Already gone (removed elsewhere): fine, and dropped locally.
  sc.bookmarkOps.add('#general alice');
  await store.refresh();
  assert.ok(store.items.every((b) => b.canDelete), 'an operator may remove any');
  sc.bookmarks = sc.bookmarks.filter((b) => b.id !== bobs);
  assert.deepEqual(await store.remove(bobs), { ok: true });
  assert.deepEqual(store.items.map((b) => b.title), ['Evil']);
  assert.deepEqual(errors, []);

  // Same target again: a quiet refresh that keeps the list showing.
  const p = store.open({ ...LAB });
  assert.equal(store.status, 'ok');
  await p;
  assert.deepEqual(store.items.map((b) => b.title), ['Evil']);

  // A DM.
  assert.equal(await store.open({ key: 'bob', label: '@bob', name: 'bob', channel: false }), true);
  assert.equal(store.key, 'bob');
  assert.deepEqual(store.view('bob').items, []);
  assert.equal((await store.add('Spec', 'https://spec.example')).ok, true);
  assert.equal(sc.bookmarks.at(-1).key, 'd:alice,bob');

  store.open(null);
  assert.equal(store.key, null);
  store.open(null);
  assert.deepEqual(await store.remove(1), { ok: false, error: BOOKMARK_ERRORS.unavailable });
});

test('store: full conversations, server refusals, and failures', async () => {
  const { sc, store, errors } = setup();
  for (let i = 0; i < MAX_BOOKMARKS - 1; i++) seedRow(sc);
  await store.open(LAB);
  assert.equal(store.view('#general').full, false);
  assert.equal((await store.add('last', 'https://e.com')).ok, true);
  assert.equal(store.view('#general').full, true);
  assert.deepEqual(await store.add('more', 'https://e.com'), { ok: false, field: null, error: BOOKMARK_ERRORS.full });
  // The sidecar's own cap (another member filled it meanwhile).
  sc.bookmarks.pop();
  await store.refresh();
  seedRow(sc);
  const full = await store.add('more', 'https://e.com');
  assert.deepEqual(full, { ok: false, field: null, error: BOOKMARK_ERRORS.full });
  // The sidecar is stricter than the client about titles.
  sc.on('POST', '/v1/bookmarks', () => ({ status: 400, body: { error: 'title must be 1-120 characters' } }));
  sc.bookmarks.pop();
  await store.refresh();
  assert.deepEqual(await store.add('t', 'https://e.com'), { ok: false, field: 'title', error: BOOKMARK_ERRORS.title });
  assert.deepEqual(errors, [], '4xx are per-request');
  // A 500 or a network failure: reported, and the list is kept.
  sc.on('POST', '/v1/bookmarks', () => ({ status: 500, body: { error: 'internal error' } }));
  const r = await store.add('t', 'https://e.com');
  assert.equal(r.ok, false);
  assert.match(r.error, /history service had a problem/);
  sc.on('DELETE', '/v1/bookmarks/([^/]+)', () => ({ status: 500, body: { error: 'internal error' } }));
  const d = await store.remove(1000);
  assert.equal(d.ok, false);
  assert.match(d.error, /history service had a problem/);
  sc.on('DELETE', '/v1/bookmarks/([^/]+)', () => ({ status: 400, body: { error: 'weird' } }));
  assert.deepEqual(await store.remove(1000), { ok: false, error: 'weird' });
  assert.deepEqual(errors.map((e) => e.status), [500, 500]);
  sc.down = true;
  assert.equal(await store.refresh(), false);
  assert.equal(store.status, 'ok', 'a failed refresh keeps what is shown');
  assert.equal(errors.at(-1).status, 0);
  assert.equal((await store.add('t', 'https://e.com')).ok, false);
  assert.equal(errors.at(-1).status, 0);
});

test('store: hidden for an older sidecar, a conversation it will not show, or not ready', async () => {
  const { sc, store, errors } = setup();
  await store.open({ key: '#secret', label: '#secret', name: '#secret', channel: true });
  assert.equal(store.status, 'hidden', 'not a member: 404');
  assert.equal(store.view('#secret'), null);
  assert.deepEqual(await store.add('t', 'https://e.com'), { ok: false, field: null, error: BOOKMARK_ERRORS.unavailable });

  // Membership arrives later: the reconcile refresh shows the bar.
  sc.channels.push('#secret');
  assert.equal(await store.refresh(), true);
  assert.equal(store.status, 'ok');
  sc.channels.pop();
  seedRow(sc, { key: '#secret' });
  await store.refresh();
  assert.equal(store.status, 'hidden');
  assert.deepEqual(store.items, [], 'left the channel: list dropped');
  await store.refresh();
  assert.equal(store.status, 'hidden');

  // An older sidecar without the route.
  sc.on('GET', '/v1/bookmarks', () => ({ status: 404, body: { error: 'not found' } }));
  await store.open(LAB);
  assert.equal(store.status, 'hidden');
  assert.equal(store.view('#general'), null);
  sc.on('GET', '/v1/bookmarks', () => ({ status: 403, body: { error: 'forbidden' } }));
  await store.refresh();
  assert.equal(store.status, 'hidden');
  // A network failure on the first load leaves it hidden too, and is reported.
  sc.down = true;
  await store.open({ key: 'bob', label: '@bob', name: 'bob', channel: false });
  assert.equal(store.status, 'loading');
  assert.equal(store.view('bob'), null);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].status, 0);

  // Not ready (the sidecar has not seen the join).
  const r = setup({ ready: async () => false });
  assert.equal(await r.store.open(LAB), false);
  assert.equal(r.store.status, 'hidden');
  assert.equal(r.sc.callsTo('GET', '/v1/bookmarks').length, 0);
  // A failing readiness check is an error like any other.
  const f = setup({ ready: async () => { throw new ApiError(0, 'down'); } });
  await f.store.open(LAB);
  assert.equal(f.store.status, 'loading');
  assert.equal(f.errors[0].status, 0);
});

test('store: off, sidecar down, stale answers, and reset', async () => {
  // No API (sidecar off): nothing loads, nothing shows.
  const off = setup({ api: false });
  assert.equal(await off.store.open(LAB), false);
  assert.equal(off.store.view('#general'), null);
  assert.deepEqual(await off.store.add('t', 'https://e.com'), { ok: false, field: null, error: BOOKMARK_ERRORS.unavailable });
  assert.deepEqual(await off.store.remove(1), { ok: false, error: BOOKMARK_ERRORS.unavailable });

  // Sidecar down: hidden, and changes are refused.
  let up = true;
  const t = setup({ isOk: () => up });
  await t.store.open(LAB);
  assert.ok(t.store.view('#general'));
  up = false;
  assert.equal(t.store.view('#general'), null);
  assert.equal(await t.store.refresh(), false);
  assert.deepEqual(await t.store.add('t', 'https://e.com'), { ok: false, field: null, error: BOOKMARK_ERRORS.unavailable });
  up = true;

  // Switching conversations drops the older answer.
  seedRow(t.sc, { title: 'general one' });
  const a = t.store.open(LAB);
  const b = t.store.open({ key: 'bob', label: '@bob', name: 'bob', channel: false });
  assert.equal(await a, false);
  assert.equal(await b, true);
  assert.equal(t.store.key, 'bob');
  assert.deepEqual(t.store.items, []);

  // A local change while a list loads: that list is stale and dropped.
  await t.store.open(LAB);
  const refresh = t.store.refresh();
  const added = t.store.add('new', 'https://new.example');
  assert.equal(await refresh, false);
  assert.equal((await added).ok, true);
  assert.deepEqual(t.store.items.map((x) => x.title), ['general one', 'new']);

  // An add that answers after a switch does not land in the new conversation.
  const late = t.store.add('late', 'https://late.example');
  t.store.open({ key: 'bob', label: '@bob', name: 'bob', channel: false });
  assert.equal((await late).ok, true);
  await flush();
  assert.deepEqual(t.store.items, []);
  // Same for a remove.
  await t.store.open(LAB);
  const id = t.store.items.find((x) => x.canDelete).id;
  const gone = t.store.remove(id);
  t.store.open({ key: 'bob', label: '@bob', name: 'bob', channel: false });
  assert.deepEqual(await gone, { ok: true });
  await flush();

  // An add answer the client cannot read still counts as done.
  await t.store.open(LAB);
  t.sc.on('POST', '/v1/bookmarks', () => ({ status: 201, body: { nope: true } }));
  const odd = await t.store.add('x', 'https://e.com');
  assert.deepEqual(odd, { ok: true, bookmark: null });

  t.store.reset();
  assert.equal(t.store.key, null);
  assert.equal(t.store.view('#general'), null);
  t.store.reset();
  assert.equal(await t.store.refresh(), false);
});

test('store: a renamed channel keeps its list and drops answers for the old name', async () => {
  const asked = [];
  let release = null;
  const list = { bookmarks: [{ id: 1, title: 'Doc', url: 'https://example.com/' }] };
  const api = {
    bookmarks: (conv) => {
      asked.push(conv);
      return release ? new Promise((res) => (release = () => res({ bookmarks: [] }))) : Promise.resolve(list);
    },
  };
  const store = createBookmarks({ api });
  assert.equal(store.rename('#general', '#lab', '#Lab'), false, 'nothing followed');
  await store.open(LAB);
  assert.equal(store.rename('#other', '#lab', '#Lab'), false);
  release = true;
  const stale = store.refresh();
  await new Promise((res) => setImmediate(res));
  assert.equal(store.rename('#general', '#lab', '#Lab'), true);
  release();
  release = null;
  assert.equal(await stale, false);
  assert.equal(store.key, '#lab');
  assert.equal(store.view('#lab').items.length, 1);
  await store.open({ key: '#lab', label: '#lab', name: '#Lab', channel: true });
  assert.equal(asked.at(-1), '#lab');
  assert.equal(store.items.length, 1);
});
