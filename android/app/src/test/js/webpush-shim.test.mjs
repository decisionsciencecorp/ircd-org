// The WebView push shim (app/src/main/assets/webpush-shim.js) driving the
// real web client push.js, with a fake app bridge. No Android needed:
//
//   node --test android/app/src/test/js/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { createPush } from '../../../../../web/public/js/core/push.js';

const SHIM = readFileSync(fileURLToPath(new URL('../../main/assets/webpush-shim.js', import.meta.url)), 'utf8');
const VAPID = `B${'A'.repeat(86)}`;
const ENDPOINT = { endpoint: 'https://push.example.net/up/abc', p256dh: 'BPk', auth: 'au', vapid: VAPID };

/** A window with a fake app bridge; `app` answers like PushBridge.kt. */
function setup({ permission = 'default', grant = 'granted', distributor = true, delivery = null } = {}) {
  const sent = [];
  const listeners = [];
  let stored = null;
  let state = permission;
  const reply = (obj) => setImmediate(() => listeners.forEach((l) => l({ data: JSON.stringify(obj) })));
  const chatNative = {
    postMessage(text) {
      const m = JSON.parse(text);
      sent.push(m);
      if (m.op === 'hello') reply({ event: 'state', permission: state });
      else if (m.op === 'permission') {
        if (state === 'default') state = grant;
        reply({ id: m.id, ok: true, result: state });
      } else if (m.op === 'get') reply({ id: m.id, ok: true, result: stored });
      else if (m.op === 'subscribe') {
        if (state !== 'granted') reply({ id: m.id, ok: false, error: 'denied' });
        else if (!distributor) reply({ id: m.id, ok: false, error: 'no-distributor' });
        else {
          stored = { ...ENDPOINT, vapid: m.vapid };
          reply({ id: m.id, ok: true, result: stored });
        }
      } else if (m.op === 'unsubscribe') {
        stored = null;
        reply({ id: m.id, ok: true, result: true });
      } else if (m.op === 'delivery' && delivery) {
        reply({ id: m.id, ok: true, result: delivery.answer ? delivery.answer() : delivery.state });
      } else if (m.op === 'set-delivery' && delivery) {
        // PushBridge.setDelivery: the old registration goes with the switch.
        if (delivery.state.mode !== m.mode) stored = null;
        delivery.state = { ...delivery.state, mode: m.mode, error: null };
        reply({ id: m.id, ok: true, result: delivery.state });
      }
    },
    addEventListener(type, fn) {
      if (type === 'message') listeners.push(fn);
    },
  };
  class ServiceWorkerRegistration {}
  const reg = new ServiceWorkerRegistration();
  const serviceWorker = new EventTarget();
  serviceWorker.ready = Promise.resolve(reg);
  const win = {
    chatNative,
    ServiceWorkerRegistration,
    navigator: { serviceWorker },
    MessageEvent,
    DOMException,
    JSON,
    Map,
    Promise,
    Uint8Array,
    ArrayBuffer,
    TypeError,
    Object,
    String,
    btoa,
    atob,
  };
  win.window = win;
  win.top = win;
  vm.createContext(win);
  vm.runInContext(SHIM, win);
  const event = (obj) => reply(obj);
  return { win, reg, serviceWorker, sent, event, getStored: () => stored };
}

function fakeApi() {
  const calls = [];
  return {
    calls,
    async pushVapidKey() {
      return { public_key: VAPID };
    },
    async pushSubscribe(body) {
      calls.push(['subscribe', body]);
      return { id: 'f'.repeat(32) };
    },
    async pushSubscriptions() {
      return { subscriptions: [{ id: 'f'.repeat(32), endpoint: ENDPOINT.endpoint }] };
    },
    async pushUnsubscribe(id) {
      calls.push(['unsubscribe', id]);
    },
  };
}

const tick = () => new Promise((r) => setImmediate(r));

function pushFor(env, api) {
  return createPush({
    api,
    serviceWorker: env.serviceWorker,
    Notification: env.win.Notification,
    hasPushManager: typeof env.win.PushManager !== 'undefined',
    userAgent: 'Mozilla/5.0 (Linux; Android 15; wv) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36',
    setTimeout,
    clearTimeout,
  });
}

test('the shim installs the standard pieces only', async () => {
  const env = setup();
  assert.equal(typeof env.win.Notification, 'function');
  assert.equal(typeof env.win.PushManager, 'function');
  assert.equal(typeof env.reg.pushManager.subscribe, 'function');
  assert.equal(env.win.Notification.permission, 'default');
  await tick();
  await tick();
  assert.deepEqual(env.sent[0], { id: 0, op: 'hello' });
});

test('state from the app sets Notification.permission', async () => {
  const env = setup({ permission: 'granted' });
  await tick();
  await tick();
  assert.equal(env.win.Notification.permission, 'granted');
});

test('push.js stays quiet until the user asks, then subscribes through the app', async () => {
  const env = setup();
  await tick();
  await tick();
  const api = fakeApi();
  const push = pushFor(env, api);
  assert.equal(await push.sync(), 'prompt');
  assert.equal(api.calls.length, 0);

  assert.equal(await push.sync({ prompt: true }), 'on');
  assert.equal(api.calls.length, 1);
  const [, body] = api.calls[0];
  assert.deepEqual(body, { endpoint: ENDPOINT.endpoint, p256dh: 'BPk', auth: 'au', label: 'Chrome on Android' });
  assert.equal(env.sent.find((m) => m.op === 'subscribe').vapid, VAPID);

  // A second sync reuses the stored endpoint (same key): no new subscribe to the app.
  assert.equal(await push.sync(), 'on');
  assert.equal(env.sent.filter((m) => m.op === 'subscribe').length, 1);
  assert.equal(api.calls.length, 2);
});

test('denied permission and a missing distributor', async () => {
  const denied = setup({ grant: 'denied' });
  await tick();
  await tick();
  assert.equal(await pushFor(denied, fakeApi()).sync({ prompt: true }), 'denied');

  const none = setup({ permission: 'granted', distributor: false });
  await tick();
  await tick();
  const api = fakeApi();
  assert.equal(await pushFor(none, api).sync(), 'error');
  assert.equal(api.calls.length, 0);
});

test('sign-out deletes the sidecar subscription and unregisters in the app', async () => {
  const env = setup({ permission: 'granted' });
  await tick();
  await tick();
  const api = fakeApi();
  const push = pushFor(env, api);
  assert.equal(await push.sync(), 'on');
  await push.disable();
  assert.deepEqual(api.calls.at(-1), ['unsubscribe', 'f'.repeat(32)]);
  assert.ok(env.sent.some((m) => m.op === 'unsubscribe'));
  assert.equal(env.getStored(), null);
});

test('a new endpoint from the app becomes the service worker push-resubscribe message', async () => {
  const env = setup();
  const got = [];
  env.serviceWorker.addEventListener('message', (e) => got.push(e.data));
  env.event({ event: 'resubscribe' });
  await tick();
  assert.equal(JSON.stringify(got), JSON.stringify([{ type: 'push-resubscribe' }]));
});

test('the shim does nothing in frames or without the bridge', () => {
  const ctx = { navigator: {}, JSON, Object };
  ctx.window = ctx;
  ctx.top = {};
  vm.createContext(ctx);
  vm.runInContext(SHIM, ctx);
  assert.equal(ctx.Notification, undefined);

  const bare = { navigator: {}, JSON, Object };
  bare.window = bare;
  bare.top = bare;
  vm.createContext(bare);
  vm.runInContext(SHIM, bare);
  assert.equal(bare.PushManager, undefined);
});

// ------------------------------------------------------------ delivery choice

test('chatAppPush reports the delivery choice', async () => {
  const delivery = { state: { mode: 'standard', standard: true, private: false, error: null } };
  const env = setup({ permission: 'granted', delivery });
  const appPush = env.win.chatAppPush;
  assert.equal(typeof appPush.delivery, 'function');
  assert.ok(Object.isFrozen(appPush));
  const d = await appPush.delivery();
  assert.equal(JSON.stringify(d), JSON.stringify({ mode: 'standard', standard: true, private: false, error: null }));
  assert.deepEqual(env.sent.at(-1), { id: env.sent.at(-1).id, op: 'delivery' });

  // The page cannot replace it.
  assert.throws(() => {
    env.win.chatAppPush = { delivery: () => 'x' };
  }, TypeError);
  assert.equal(env.win.chatAppPush, appPush);
});

test('chatAppPush validates what the app sends', async () => {
  let answer = { mode: 'private', standard: 'yes', private: 1, error: 'no-distributor' };
  const env = setup({ delivery: { state: null, answer: () => answer } });
  const d = await env.win.chatAppPush.delivery();
  assert.equal(d.mode, 'private');
  assert.equal(d.standard, false);
  assert.equal(d.private, false);
  assert.equal(d.error, 'no-distributor');

  answer = { mode: 'private', standard: true, private: true, error: '<img src=x>' };
  assert.equal((await env.win.chatAppPush.delivery()).error, null);

  for (const bad of [null, 'standard', { mode: 'google' }, { standard: true }]) {
    answer = bad;
    await assert.rejects(env.win.chatAppPush.delivery());
  }
});

test('chatAppPush rejects unknown modes before asking the app', async () => {
  const env = setup({ delivery: { state: { mode: 'standard', standard: true, private: true, error: null } } });
  await tick();
  const before = env.sent.length;
  for (const bad of ['google', 'Private', '', null, 1, { mode: 'private' }]) {
    await assert.rejects(env.win.chatAppPush.setDelivery(bad), TypeError);
  }
  assert.equal(env.sent.length, before);
});

test('switching delivery: old endpoint off at the sidecar, new one registered', async () => {
  const delivery = { state: { mode: 'standard', standard: true, private: true, error: null } };
  const env = setup({ permission: 'granted', delivery });
  await tick();
  await tick();
  const api = fakeApi();
  const push = pushFor(env, api);
  assert.equal(await push.sync(), 'on');

  // What features.setPushDelivery does: disable, switch in the app, sync again.
  await push.disable();
  assert.deepEqual(api.calls.at(-1), ['unsubscribe', 'f'.repeat(32)]);
  const d = await env.win.chatAppPush.setDelivery('private');
  assert.equal(d.mode, 'private');
  assert.deepEqual(env.sent.find((m) => m.op === 'set-delivery'), { id: env.sent.find((m) => m.op === 'set-delivery').id, op: 'set-delivery', mode: 'private' });
  assert.equal(await push.sync({ prompt: true }), 'on');
  assert.equal(env.sent.filter((m) => m.op === 'subscribe').length, 2);
  assert.equal((await env.win.chatAppPush.delivery()).mode, 'private');
});

test('a failed Private switch surfaces the error, with no fallback', async () => {
  const delivery = { state: { mode: 'standard', standard: true, private: false, error: null } };
  const env = setup({ permission: 'granted', delivery, distributor: false });
  await tick();
  await tick();
  const d = await env.win.chatAppPush.setDelivery('private');
  assert.equal(d.mode, 'private');
  const api = fakeApi();
  assert.equal(await pushFor(env, api).sync({ prompt: true }), 'error');
  assert.equal(api.calls.length, 0);
  // Still Private: nothing moved the user back to Google.
  assert.ok(!env.sent.some((m) => m.op === 'set-delivery' && m.mode === 'standard'));
});
