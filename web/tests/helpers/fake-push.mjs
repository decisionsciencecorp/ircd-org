// A browser's Push API in miniature: Notification permission, a service
// worker registration whose pushManager hands out subscriptions, and a
// record of what was asked of it.

import { bytesToBase64Url } from '../../public/js/core/push.js';

/** A valid-looking VAPID public key (65 bytes, uncompressed point prefix). */
export const VAPID_KEY = bytesToBase64Url(Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : i)));
export const OTHER_KEY = bytesToBase64Url(Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : 200 - i)));

export const FIREFOX_ANDROID = 'Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0';

/**
 * permission: the current Notification.permission; answer: what
 * requestPermission() resolves to (or an Error to throw).
 */
export function fakePushBrowser({ permission = 'default', answer = 'granted' } = {}) {
  const calls = { requestPermission: 0, subscribe: [], unsubscribed: [] };
  let seq = 0;
  let current = null;

  function makeSub(key, n = ++seq) {
    const sub = {
      endpoint: `https://push.example.com/sub/${n}`,
      options: { applicationServerKey: key ? new Uint8Array(key).buffer : null },
      toJSON: () => ({ endpoint: sub.endpoint, expirationTime: null, keys: { p256dh: `p256dh-${n}`, auth: `auth-${n}` } }),
      async unsubscribe() {
        calls.unsubscribed.push(sub.endpoint);
        if (current === sub) current = null;
        return true;
      },
    };
    return sub;
  }

  const pushManager = {
    async getSubscription() {
      return current;
    },
    async subscribe(opts) {
      calls.subscribe.push(opts);
      current = makeSub(opts.applicationServerKey);
      return current;
    },
  };
  const reg = { pushManager };

  const env = {
    calls,
    reg,
    makeSub,
    ready: Promise.resolve(reg),
    get current() {
      return current;
    },
    set current(v) {
      current = v;
    },
    Notification: {
      permission,
      async requestPermission() {
        calls.requestPermission += 1;
        if (answer instanceof Error) throw answer;
        env.Notification.permission = answer;
        return answer;
      },
    },
  };
  env.serviceWorker = {
    get ready() {
      return env.ready;
    },
  };
  return env;
}
