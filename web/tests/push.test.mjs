// Web Push client: permission handling (never a prompt unless asked), the
// browser subscription, registration with the sidecar, and sign-out cleanup.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  createPush,
  deviceLabel,
  PUSH_STATES,
  READY_TIMEOUT_MS,
  sameKey,
} from '../public/js/core/push.js';
import { createFakeClock } from './helpers/fakes.mjs';
import { FIREFOX_ANDROID, fakePushBrowser, OTHER_KEY, VAPID_KEY } from './helpers/fake-push.mjs';
import { createFakeSidecar, flush } from './helpers/fake-sidecar.mjs';

function setup({ permission = 'granted', answer = 'granted', pushKey = VAPID_KEY, env: envOpts = {} } = {}) {
  const clock = createFakeClock();
  const sc = createFakeSidecar();
  sc.pushKey = pushKey;
  const api = createApi({ baseUrl: '/api', fetch: sc.fetch, setTimeout: clock.setTimeout });
  api.setCredentials('alice', 'pw');
  const env = fakePushBrowser({ permission, answer, ...envOpts });
  const push = createPush({
    api,
    serviceWorker: env.serviceWorker,
    Notification: env.Notification,
    hasPushManager: true,
    userAgent: FIREFOX_ANDROID,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  return { clock, sc, api, env, push };
}

test('base64url helpers, key comparison, and device labels', () => {
  const bytes = Uint8Array.from([0xfb, 0xff, 0x00, 0x10]);
  assert.equal(bytesToBase64Url(bytes), '-_8AEA');
  assert.equal(bytesToBase64Url(bytes.buffer), '-_8AEA');
  assert.deepEqual([...base64UrlToBytes('-_8AEA')], [...bytes]);
  assert.deepEqual([...base64UrlToBytes('-_8AEA==')], [...bytes]);
  assert.equal(base64UrlToBytes(VAPID_KEY).length, 65);
  for (let n = 0; n < 40; n++) {
    const b = Uint8Array.from({ length: n }, (_, i) => (i * 37) % 256);
    assert.deepEqual([...base64UrlToBytes(bytesToBase64Url(b))], [...b]);
  }

  assert.equal(sameKey(base64UrlToBytes(VAPID_KEY), base64UrlToBytes(VAPID_KEY).buffer), true);
  assert.equal(sameKey(base64UrlToBytes(VAPID_KEY), base64UrlToBytes(OTHER_KEY)), false);
  assert.equal(sameKey(new Uint8Array(2), new Uint8Array(3)), false);
  assert.equal(sameKey(null, new Uint8Array(1)), false);

  assert.equal(deviceLabel(FIREFOX_ANDROID), 'Firefox on Android');
  assert.equal(
    deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'),
    'Safari on iOS',
  );
  assert.equal(
    deviceLabel('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'),
    'Chrome on macOS',
  );
  assert.equal(
    deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0'),
    'Edge on Windows',
  );
  assert.equal(deviceLabel('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'), 'Firefox on Linux');
  assert.equal(deviceLabel(''), 'Browser');
  assert.equal(deviceLabel(), 'Browser');
  assert.ok(PUSH_STATES.includes('on') && PUSH_STATES.includes('prompt'));
});

test('without the Push API or the sidecar, push is unsupported', async () => {
  const env = fakePushBrowser();
  const api = createApi({ fetch: async () => assert.fail('no network') });
  const base = { api, serviceWorker: env.serviceWorker, Notification: env.Notification, hasPushManager: true };
  for (const opts of [
    { ...base, hasPushManager: false },
    { ...base, serviceWorker: undefined },
    { ...base, Notification: undefined },
    { ...base, api: null },
  ]) {
    const push = createPush(opts);
    assert.equal(push.supported(), false);
    assert.equal(await push.sync({ prompt: true }), 'unsupported');
    await push.disable();
  }
  assert.equal(env.calls.requestPermission, 0);
  // The defaults read the browser globals (none in Node).
  assert.equal(createPush({ api }).supported(), false);
});

test('after sign-in: never prompts; subscribes only when permission is already granted', async () => {
  const t = setup({ permission: 'default' });
  assert.equal(await t.push.sync(), 'prompt');
  assert.equal(t.env.calls.requestPermission, 0, 'no prompt on its own');
  assert.equal(t.sc.calls.length, 0, 'nothing asked of the sidecar either');

  const denied = setup({ permission: 'denied' });
  assert.equal(await denied.push.sync({ prompt: true }), 'denied');
  assert.equal(denied.env.calls.requestPermission, 0, 'a denied permission is never asked again');

  const g = setup({ permission: 'granted' });
  assert.equal(await g.push.sync(), 'on');
  assert.equal(g.env.calls.requestPermission, 0);
  const [opts] = g.env.calls.subscribe;
  assert.equal(opts.userVisibleOnly, true);
  assert.deepEqual([...opts.applicationServerKey], [...base64UrlToBytes(VAPID_KEY)]);
  const posts = g.sc.callsTo('POST', '/v1/push/subscribe');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, {
    endpoint: 'https://push.example.com/sub/1',
    p256dh: 'p256dh-1',
    auth: 'auth-1',
    label: 'Firefox on Android',
  });
  assert.match(posts[0].headers.authorization, /^Bearer /);
  assert.equal(g.push.subscriptionId, g.sc.pushSubs[0].id);
});

test('Enable: asks for permission, then subscribes; a refusal or dismissal is reported', async () => {
  const t = setup({ permission: 'default', answer: 'granted' });
  assert.equal(await t.push.sync({ prompt: true }), 'on');
  assert.equal(t.env.calls.requestPermission, 1);
  assert.equal(t.sc.pushSubs.length, 1);

  const no = setup({ permission: 'default', answer: 'denied' });
  assert.equal(await no.push.sync({ prompt: true }), 'denied');
  assert.equal(no.sc.calls.length, 0);

  const later = setup({ permission: 'default', answer: 'default' });
  assert.equal(await later.push.sync({ prompt: true }), 'prompt');

  const broken = setup({ permission: 'default', answer: new Error('not allowed') });
  assert.equal(await broken.push.sync({ prompt: true }), 'error');
});

test('a sidecar without [push] means off; sidecar errors and a full account are reported', async () => {
  const off = setup({ pushKey: null });
  assert.equal(await off.push.sync(), 'off');
  assert.equal(off.env.calls.subscribe.length, 0, 'no browser subscription without a server key');

  const down = setup();
  down.sc.on('GET', '/v1/push/vapid-public-key', () => ({ status: 503, body: { error: 'busy' } }));
  assert.equal(await down.push.sync(), 'error');

  const empty = setup();
  empty.sc.on('GET', '/v1/push/vapid-public-key', () => ({ public_key: '' }));
  assert.equal(await empty.push.sync(), 'off');

  const full = setup();
  full.sc.on('POST', '/v1/push/subscribe', () => ({ status: 409, body: { error: 'too many push subscriptions' } }));
  assert.equal(await full.push.sync(), 'full');

  const failing = setup();
  failing.env.reg.pushManager.subscribe = async () => {
    throw new Error('AbortError');
  };
  assert.equal(await failing.push.sync(), 'error');
});

test('an existing subscription is reused for the same key and replaced for another', async () => {
  const t = setup();
  t.env.current = t.env.makeSub(base64UrlToBytes(VAPID_KEY), 'kept');
  assert.equal(await t.push.sync(), 'on');
  assert.equal(t.env.calls.subscribe.length, 0);
  assert.equal(t.sc.pushSubs[0].endpoint, 'https://push.example.com/sub/kept');
  // Signing in again re-registers the same browser: still one subscription.
  assert.equal(await t.push.sync(), 'on');
  assert.equal(t.sc.pushSubs.length, 1);

  const r = setup();
  r.env.current = r.env.makeSub(base64UrlToBytes(OTHER_KEY), 'stale');
  assert.equal(await r.push.sync(), 'on');
  assert.deepEqual(r.env.calls.unsubscribed, ['https://push.example.com/sub/stale']);
  assert.equal(r.env.calls.subscribe.length, 1);
  assert.notEqual(r.sc.pushSubs[0].endpoint, 'https://push.example.com/sub/stale');

  // A subscription the browser stored without its key is replaced too.
  const k = setup();
  k.env.current = k.env.makeSub(null, 'keyless');
  assert.equal(await k.push.sync(), 'on');
  assert.deepEqual(k.env.calls.unsubscribed, ['https://push.example.com/sub/keyless']);
});

test('no active service worker: gives up after READY_TIMEOUT_MS', async () => {
  const t = setup();
  t.env.ready = new Promise(() => {});
  const p = t.push.sync();
  await flush();
  t.clock.advance(READY_TIMEOUT_MS);
  assert.equal(await p, 'unsupported');

  const rejected = setup();
  rejected.env.ready = Promise.reject(new Error('no worker'));
  rejected.env.ready.catch(() => {});
  assert.equal(await rejected.push.sync(), 'unsupported');

  const bare = setup();
  bare.env.ready = Promise.resolve({});
  assert.equal(await bare.push.sync(), 'unsupported');
  assert.equal(bare.clock.pending(), 0, 'the timeout is cleared');
});

test('disable deletes the subscription at the sidecar and in the browser', async () => {
  const t = setup();
  await t.push.sync();
  const id = t.push.subscriptionId;
  await t.push.disable();
  assert.equal(t.sc.callsTo('DELETE', `/v1/push/subscribe/${id}`).length, 1);
  assert.equal(t.sc.pushSubs.length, 0);
  assert.deepEqual(t.env.calls.unsubscribed, ['https://push.example.com/sub/1']);
  assert.equal(t.push.subscriptionId, null);

  // A fresh page does not know the id: it is looked up by endpoint.
  const u = setup();
  await u.push.sync();
  const page2 = createPush({
    api: u.api,
    serviceWorker: u.env.serviceWorker,
    Notification: u.env.Notification,
    hasPushManager: true,
    setTimeout: u.clock.setTimeout,
    clearTimeout: u.clock.clearTimeout,
  });
  await page2.disable();
  assert.equal(u.sc.pushSubs.length, 0);
  assert.equal(u.sc.callsTo('GET', '/v1/push/subscriptions').length, 1);

  // Calls can go through another client (sign-out binds them to the old token).
  const v = setup();
  await v.push.sync();
  const via = { pushSubscriptions: async () => assert.fail('id is known'), calls: [], pushUnsubscribe: async (x) => via.calls.push(x) };
  await v.push.disable({ via });
  assert.deepEqual(via.calls, [v.sc.pushSubs[0].id]);

  // Best effort: sidecar and browser failures are swallowed.
  const w = setup();
  await w.push.sync();
  w.sc.down = true;
  w.env.current.unsubscribe = async () => {
    throw new Error('nope');
  };
  await w.push.disable();
  const x = setup();
  x.env.current = x.env.makeSub(base64UrlToBytes(VAPID_KEY), 'unknown');
  x.sc.pushKey = null;
  await x.push.disable();
  assert.deepEqual(x.env.calls.unsubscribed, ['https://push.example.com/sub/unknown'], 'browser side still dropped');
  const y = setup();
  y.env.reg.pushManager.getSubscription = async () => {
    throw new Error('InvalidStateError');
  };
  await y.push.disable();
  const z = setup();
  z.env.ready = Promise.resolve(null);
  await z.push.disable();
});
