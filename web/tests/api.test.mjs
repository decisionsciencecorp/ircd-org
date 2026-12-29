// The sidecar HTTP client: token handling, 401 re-login, retries, routes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, chunks, createApi, errorText, INGEST_RETRY_MS, TAGS_CHUNK } from '../public/js/core/api.js';
import { createFakeClock } from './helpers/fakes.mjs';
import { createFakeSidecar, flush, response } from './helpers/fake-sidecar.mjs';

function setup(opts = {}) {
  const clock = createFakeClock();
  const sc = createFakeSidecar(opts);
  const api = createApi({ baseUrl: '/api/', fetch: sc.fetch, setTimeout: clock.setTimeout });
  return { clock, sc, api };
}

test('login keeps the token in memory and sends it as a bearer header', async () => {
  const { sc, api } = setup();
  assert.equal(api.hasToken(), false);
  await assert.rejects(api.login(), (e) => e instanceof ApiError && e.status === 401, 'no credentials yet');
  api.setCredentials('Alice', 'pw');
  const people = await api.people();
  assert.deepEqual(people.people, ['alice', 'bob', 'carol']);
  assert.equal(api.hasToken(), true);
  assert.equal(api.account, 'alice');
  const [login, get] = sc.calls;
  assert.equal(login.method, 'POST');
  assert.deepEqual(login.body, { account: 'Alice', password: 'pw' });
  assert.equal(login.headers.authorization, undefined);
  assert.match(get.headers.authorization, /^Bearer t1/);
  assert.equal(get.init.credentials, 'same-origin');
  // The token never appears in a URL.
  for (const c of sc.calls) assert.doesNotMatch(c.url, /t1000/);
});

test('wrong password and rate limits surface as ApiError', async () => {
  const { api, sc } = setup();
  api.setCredentials('alice', 'nope');
  await assert.rejects(api.people(), (e) => e.status === 401 && /wrong/.test(e.message));
  sc.on('POST', '/v1/session', () => ({ status: 429, body: { error: 'rate limited' } }));
  await assert.rejects(api.login(), (e) => e.status === 429);
  sc.on('POST', '/v1/session', () => ({ status: 200, body: { nope: true } }));
  await assert.rejects(api.login(), (e) => e.status === 200 && /sign-in failed/.test(e.message));
});

test('a 401 signs in again once and repeats the request', async () => {
  const { api, sc } = setup();
  api.setCredentials('alice', 'pw');
  await api.channels();
  sc.expireTokens();
  const data = await api.channels();
  assert.deepEqual(data.channels, ['#general']);
  assert.equal(sc.callsTo('POST', '/v1/session').length, 2);

  // Concurrent 401s share one login.
  sc.expireTokens();
  await Promise.all([api.channels(), api.unread(), api.people()]);
  assert.equal(sc.callsTo('POST', '/v1/session').length, 3);

  // Still 401 after signing in again: give up.
  sc.on('GET', '/v1/dms', () => ({ status: 401, body: { error: 'nope' } }));
  await assert.rejects(api.dms(), (e) => e.status === 401);
});

test('network failures, bad JSON, and 204s', async () => {
  const { api, sc } = setup();
  api.setCredentials('alice', 'pw');
  await api.login();
  sc.down = true;
  await assert.rejects(api.people(), (e) => e instanceof ApiError && e.status === 0);
  sc.down = false;
  sc.on('GET', '/v1/people', () => ({ status: 500, body: 'oops' }));
  await assert.rejects(api.people(), (e) => e.status === 500 && e.message === 'HTTP 500');
  assert.equal(await api.activityRead(), null);
});

test('retrying waits out ingest lag on 403/404 only', async () => {
  const { api, sc, clock } = setup();
  api.setCredentials('alice', 'pw');
  let n = 0;
  sc.on('GET', '/v1/threads/(.+)', () => (++n < 3 ? { status: 404, body: { error: 'not found' } } : { parent: { msgid: 'dsc1' }, replies: [] }));
  const p = api.retrying(() => api.thread('dsc1'));
  await flush();
  assert.equal(n, 1);
  clock.advance(INGEST_RETRY_MS[0]);
  await flush();
  assert.equal(n, 2);
  clock.advance(INGEST_RETRY_MS[1]);
  await flush();
  assert.equal((await p).parent.msgid, 'dsc1');

  // Other statuses fail at once; non-API errors too.
  sc.on('GET', '/v1/threads/(.+)', () => ({ status: 400, body: { error: 'bad msgid' } }));
  await assert.rejects(api.retrying(() => api.thread('x')), (e) => e.status === 400);
  await assert.rejects(api.retrying(() => Promise.reject(new Error('boom'))), /boom/);

  // Exhausting the delays rethrows the last error.
  sc.on('GET', '/v1/threads/(.+)', () => ({ status: 404, body: { error: 'gone' } }));
  const q = api.retrying(() => api.thread('y'), { delays: [10] });
  await flush();
  clock.advance(10);
  await assert.rejects(q, (e) => e.status === 404 && e.message === 'gone');
});

test('routes, encoding, and bodies', async () => {
  const { api, sc } = setup();
  api.setCredentials('alice', 'pw');
  for (const m of ['GET', 'POST', 'PUT', 'DELETE']) sc.on(m, '/v1/(?!session).*', () => ({ ok: true }));
  await api.dmMessages('bob', { before: 'dse-1', limit: 50 });
  await api.thread('dsc4', { limit: 200 });
  await api.messages('#lab', { before: 'dsc9', limit: 20, topLevel: true });
  await api.messages('@bob');
  await api.context('dsc4', { limit: 10 });
  await api.read('#lab');
  await api.read('@bob', 'dse-2');
  await api.markUnread('#lab', 'dsc4');
  await api.activity({ before: 42, limit: 30 });
  await api.search('in:#lab "big plan"', { limit: 20, offset: 40 });
  await api.upload('#lab', 'my plan.png', new Uint8Array([1, 2, 3]));
  await api.files('#lab', { limit: 100 });
  await api.pin('dsc4');
  await api.unpin('dsc4');
  await api.pins('#lab');
  await api.save('dsc4');
  await api.save('dsc4', true);
  await api.unsave('dsc4');
  await api.saves({ before: 7, limit: 30 });
  const seen = sc.calls.slice(1).map((c) => `${c.method} ${c.path}?${c.query.toString()}`);
  assert.deepEqual(seen, [
    'GET /v1/dms/bob/messages?before=dse-1&limit=50',
    'GET /v1/threads/dsc4?limit=200',
    'GET /v1/messages?conv=%23lab&before=dsc9&limit=20&top_level=1',
    'GET /v1/messages?conv=%40bob',
    'GET /v1/messages/dsc4/context?limit=10',
    'POST /v1/read?',
    'POST /v1/read?',
    'POST /v1/unread?',
    'GET /v1/activity?before=42&limit=30',
    'GET /v1/search?q=in%3A%23lab+%22big+plan%22&limit=20&offset=40',
    'POST /v1/files?conv=%23lab&name=my+plan.png',
    'GET /v1/files?conv=%23lab&limit=100',
    'PUT /v1/pins/dsc4?',
    'DELETE /v1/pins/dsc4?',
    'GET /v1/pins?conv=%23lab',
    'PUT /v1/saves/dsc4?',
    'PUT /v1/saves/dsc4?',
    'DELETE /v1/saves/dsc4?',
    'GET /v1/saves?before=7&limit=30',
  ]);
  const byPath = (method, path) => sc.calls.filter((c) => c.method === method && c.path === path);
  assert.deepEqual(byPath('POST', '/v1/read').map((c) => c.body), [{ conv: '#lab' }, { conv: '@bob', msgid: 'dse-2' }]);
  assert.deepEqual(byPath('POST', '/v1/unread')[0].body, { conv: '#lab', msgid: 'dsc4' });
  const upload = byPath('POST', '/v1/files')[0];
  assert.equal(upload.headers['content-type'], 'application/octet-stream');
  assert.deepEqual([...upload.body], [1, 2, 3]);
  const saves = byPath('PUT', '/v1/saves/dsc4');
  assert.equal(saves[0].body, undefined);
  assert.deepEqual(saves[1].body, { done: true });
});

test('channel tags go out in chunks of 100 distinct msgids', async () => {
  const { api, sc } = setup();
  api.setCredentials('alice', 'pw');
  sc.on('GET', '/v1/channels/([^/]+)/tags', (req) => ({
    channel: req.params[0],
    messages: req.query.get('msgids').split(',').map((msgid) => ({ msgid })),
  }));
  const ids = Array.from({ length: 250 }, (_, i) => `dsc${i}`);
  const out = await api.channelTags('#Lab', [...ids, 'dsc0', null, '']);
  assert.equal(out.length, 250);
  const calls = sc.callsTo('GET', '/v1/channels/.*/tags');
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.path === '/v1/channels/%23Lab/tags'));
  assert.deepEqual(calls.map((c) => c.query.get('msgids').split(',').length), [TAGS_CHUNK, TAGS_CHUNK, 50]);
  assert.deepEqual(await api.channelTags('#lab', []), []);
  assert.deepEqual(chunks([1, 2, 3], 2), [[1, 2], [3]]);
});

test('file bytes come back as a blob; ids are checked', async () => {
  const { api, sc } = setup();
  api.setCredentials('alice', 'pw');
  const id = 'a'.repeat(32);
  const blob = { size: 3, type: 'image/png' };
  sc.on('GET', `/v1/files/${id}`, () => ({ status: 200, body: blob }));
  sc.on('DELETE', `/v1/files/${id}`, () => ({ status: 204 }));
  assert.equal(await api.fileBlob(id), blob);
  assert.equal(await api.deleteFile(id), null);
  await assert.rejects(api.fileBlob('../x'), (e) => e.status === 400);
  await assert.rejects(api.deleteFile('nope'), (e) => e.status === 400);
  sc.on('GET', `/v1/files/${'b'.repeat(32)}`, () => ({ status: 404, body: { error: 'not found' } }));
  await assert.rejects(api.fileBlob('b'.repeat(32)), (e) => e.status === 404);
});

test('logout revokes the token; clear() drops a login still in flight', async () => {
  const { api, sc } = setup();
  await api.logout(); // nothing to revoke
  assert.equal(sc.calls.length, 0);
  api.setCredentials('alice', 'pw');
  await api.login();
  const token = [...sc.tokens.keys()][0];
  await api.logout({ keepalive: true });
  const del = sc.callsTo('DELETE', '/v1/session')[0];
  assert.equal(del.headers.authorization, `Bearer ${token}`);
  assert.equal(del.init.keepalive, true);
  assert.equal(sc.tokens.size, 0);
  assert.equal(api.hasToken(), false);
  await assert.rejects(api.people(), (e) => e.status === 401, 'credentials are gone too');

  // A revoke that fails is ignored.
  api.setCredentials('alice', 'pw');
  await api.login();
  sc.down = true;
  await api.logout();
  sc.down = false;

  api.setCredentials('alice', 'pw');
  const p = api.login();
  api.clear();
  await assert.rejects(p, (e) => e.status === 401);
  assert.equal(api.hasToken(), false);
});

test('Web Push routes: VAPID key, subscribe, list, unsubscribe', async () => {
  const { api, sc } = setup();
  api.setCredentials('alice', 'pw');
  // A sidecar without [push] answers 404.
  await assert.rejects(api.pushVapidKey(), (e) => e.status === 404 && /not configured/.test(e.message));
  sc.pushKey = 'BKey';
  assert.deepEqual(await api.pushVapidKey(), { public_key: 'BKey' });
  const sub = await api.pushSubscribe({ endpoint: 'https://push.example.com/1', p256dh: 'p', auth: 'a', label: 'phone' });
  assert.equal(sub.label, 'phone');
  assert.match(sub.id, /^[0-9a-f]{32}$/);
  const [post] = sc.callsTo('POST', '/v1/push/subscribe');
  assert.deepEqual(post.body, { endpoint: 'https://push.example.com/1', p256dh: 'p', auth: 'a', label: 'phone' });
  assert.equal(post.headers['content-type'], 'application/json');
  await assert.rejects(api.pushSubscribe(), (e) => e.status === 400);
  assert.deepEqual((await api.pushSubscriptions()).subscriptions.map((x) => x.id), [sub.id]);
  assert.equal(await api.pushUnsubscribe(sub.id), null);
  assert.equal(sc.callsTo('DELETE', `/v1/push/subscribe/${sub.id}`).length, 1);
  await assert.rejects(api.pushUnsubscribe(sub.id), (e) => e.status === 404);
  // Ids are checked before anything is sent.
  const before = sc.calls.length;
  for (const bad of ['', 'x', '../session', 'A'.repeat(32), undefined]) {
    await assert.rejects(api.pushUnsubscribe(bad), (e) => e.status === 400);
  }
  assert.equal(sc.calls.length, before);
});

test('logout: `before` cleanup runs with the old token, which is already forgotten', async () => {
  const { api, sc } = setup();
  sc.pushKey = 'BKey';
  api.setCredentials('alice', 'pw');
  const sub = await api.pushSubscribe({ endpoint: 'https://push.example.com/1', p256dh: 'p', auth: 'a' });
  const token = [...sc.tokens.keys()][0];
  let sawToken = null;
  const done = api.logout({
    async before(via) {
      sawToken = api.hasToken();
      const list = await via.pushSubscriptions();
      assert.equal(list.subscriptions.length, 1);
      await via.pushUnsubscribe(sub.id);
      await assert.rejects(via.pushUnsubscribe('nope'), (e) => e.status === 400);
      await assert.rejects(via.pushUnsubscribe(sub.id), (e) => e.status === 404);
    },
  });
  assert.equal(api.hasToken(), false, 'forgotten at once, before any cleanup');
  await done;
  assert.equal(sawToken, false);
  assert.equal(sc.pushSubs.length, 0);
  // Cleanup used the old token (no re-login), then the token was revoked.
  assert.equal(sc.callsTo('POST', '/v1/session').length, 1);
  const order = sc.calls.slice(-4).map((c) => `${c.method} ${c.path}`);
  assert.deepEqual(order, [
    'GET /v1/push/subscriptions',
    `DELETE /v1/push/subscribe/${sub.id}`,
    `DELETE /v1/push/subscribe/${sub.id}`,
    'DELETE /v1/session',
  ]);
  for (const c of sc.calls.slice(-4)) assert.equal(c.headers.authorization, `Bearer ${token}`);
  assert.equal(sc.tokens.size, 0);

  // A failing cleanup still revokes the token.
  api.setCredentials('alice', 'pw');
  await api.login();
  await api.logout({
    before: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(sc.tokens.size, 0);
  // Nothing to revoke: cleanup does not run.
  let ran = false;
  await api.logout({ before: async () => (ran = true) });
  assert.equal(ran, false);
});

test('errorText gives readable messages', () => {
  assert.match(errorText(null), /went wrong/);
  assert.match(errorText(new ApiError(0, 'x')), /could not be reached/);
  assert.match(errorText(new ApiError(413, 'x')), /too large/);
  assert.match(errorText(new ApiError(429, 'x')), /Too many/);
  assert.match(errorText(new ApiError(502, 'x')), /had a problem/);
  assert.equal(errorText(new ApiError(400, 'bad date')), 'bad date');
  assert.equal(errorText({ status: 418 }), 'Request failed (418).');
  assert.equal(response(204).ok, true);
});

test('createApi has working defaults', () => {
  const api = createApi();
  assert.equal(typeof api.login, 'function');
  assert.equal(api.hasToken(), false);
});

test('group DMs: create, reuse, list, get, and rename', async () => {
  const { api, sc } = setup();
  api.setCredentials('alice', 'pw');

  // The caller is never listed; a blank name is not sent.
  const g = await api.createGroupDm(['bob', 'carol'], '  ');
  assert.match(g.conv, /^#gdm-[0-9a-f]{12}$/);
  assert.deepEqual(g.members, ['alice', 'bob', 'carol']);
  assert.equal(g.display_name, null);
  const [post] = sc.callsTo('POST', '/v1/group-dms');
  assert.deepEqual(post.body, { members: ['bob', 'carol'] });
  assert.equal(post.headers['content-type'], 'application/json');

  // The same unnamed member set comes back (200), not a new one.
  const again = await api.createGroupDm(['carol', 'bob']);
  assert.equal(again.conv, g.conv);
  const named = await api.createGroupDm(['bob', 'carol'], ' Launch crew ');
  assert.notEqual(named.conv, g.conv);
  assert.equal(named.display_name, 'Launch crew');
  assert.deepEqual(sc.callsTo('POST', '/v1/group-dms')[2].body, { members: ['bob', 'carol'], display_name: 'Launch crew' });

  const list = await api.groupDms();
  assert.deepEqual(list.group_dms.map((x) => x.conv).sort(), [g.conv, named.conv].sort());

  // The channel name goes in the path URL-encoded.
  const one = await api.groupDm(g.conv);
  assert.equal(one.conv, g.conv);
  const get = sc.callsTo('GET', '/v1/group-dms/.+').at(-1);
  assert.ok(get.url.includes(`/v1/group-dms/%23gdm-`), get.url);

  const renamed = await api.renameGroupDm(g.conv, ' Ops ');
  assert.equal(renamed.display_name, 'Ops');
  const patch = sc.callsTo('PATCH', '/v1/group-dms/.+').at(-1);
  assert.deepEqual(patch.body, { display_name: 'Ops' });
  assert.ok(patch.url.includes('%23gdm-'));
  assert.equal((await api.renameGroupDm(g.conv, '')).display_name, null);
  assert.equal((await api.renameGroupDm(g.conv, null)).display_name, null);
  assert.deepEqual(sc.callsTo('PATCH', '/v1/group-dms/.+').at(-1).body, { display_name: null });
});

test('group DMs: bad members, strangers, and non-members are errors', async () => {
  const { api, sc } = setup();
  api.setCredentials('alice', 'pw');
  await assert.rejects(api.createGroupDm(['bob']), (e) => e instanceof ApiError && e.status === 400);
  await assert.rejects(api.createGroupDm(['alice', 'bob']), (e) => e.status === 400);
  await assert.rejects(api.createGroupDm(['bob', 'zed']), (e) => e.status === 400);
  await assert.rejects(api.createGroupDm(), (e) => e.status === 400);
  sc.addGroupDm({ conv: '#gdm-00000000beef', members: ['bob', 'carol'] });
  await assert.rejects(api.groupDm('#gdm-00000000beef'), (e) => e.status === 404, 'not a member');
  await assert.rejects(api.renameGroupDm('#gdm-00000000beef', 'x'), (e) => e.status === 404);
  assert.deepEqual((await api.groupDms()).group_dms, []);
  // GET /v1/channels keeps its string-list shape and never lists group DMs.
  assert.deepEqual(await api.channels(), { channels: ['#general'] });
});
