// Web Push for the signed-in account (sidecar /v1/push, docs/API.md).
//
// - Never prompts on its own. sync() subscribes only when notification
//   permission is already granted; sync({ prompt: true }) asks first and is
//   only for a user tap ("Enable notifications").
// - The browser subscription is made with the VAPID key the sidecar serves
//   and then registered with the sidecar. A subscription made for another
//   key is replaced.
// - disable() (sign-out) deletes it at the sidecar and in the browser, so a
//   shared device stops getting the account's notifications.
//
// Injected: api, serviceWorker (navigator.serviceWorker), Notification,
// hasPushManager, userAgent, setTimeout/clearTimeout. No DOM.

/** How long to wait for the service worker to become active. */
export const READY_TIMEOUT_MS = 10_000;

/**
 * Push states, as stored in state.side.push:
 * unsupported (no service worker or Push API), off (the sidecar has no
 * [push]), prompt (permission not asked yet), denied, on, full (the account
 * has too many subscriptions), error.
 */
export const PUSH_STATES = Object.freeze(['unsupported', 'off', 'prompt', 'denied', 'on', 'full', 'error']);

/** base64url (padding optional) to bytes. */
export function base64UrlToBytes(text) {
  const b64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Bytes (Uint8Array or ArrayBuffer) to unpadded base64url. */
export function bytesToBase64Url(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (const b of u8) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Whether two keys (Uint8Array or ArrayBuffer) hold the same bytes. */
export function sameKey(a, b) {
  if (!a || !b) return false;
  const x = a instanceof Uint8Array ? a : new Uint8Array(a);
  const y = b instanceof Uint8Array ? b : new Uint8Array(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** A short device label for the subscription list, e.g. "Firefox on Android". */
export function deviceLabel(userAgent = '') {
  const ua = String(userAgent);
  let browser = 'Browser';
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/Firefox\/|FxiOS\//.test(ua)) browser = 'Firefox';
  else if (/Chrome\/|CriOS\//.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua)) browser = 'Safari';
  let os = '';
  if (/Android/.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/.test(ua)) os = 'iOS';
  else if (/Macintosh|Mac OS X/.test(ua)) os = 'macOS';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/Linux|X11|CrOS/.test(ua)) os = 'Linux';
  return os ? `${browser} on ${os}` : browser;
}

export function createPush({
  api,
  serviceWorker = globalThis.navigator?.serviceWorker,
  Notification: Notif = globalThis.Notification,
  hasPushManager = typeof globalThis.PushManager !== 'undefined',
  userAgent = globalThis.navigator?.userAgent || '',
  setTimeout: setT = globalThis.setTimeout?.bind(globalThis),
  clearTimeout: clearT = globalThis.clearTimeout?.bind(globalThis),
} = {}) {
  let subscriptionId = null; // the sidecar id of this browser's subscription

  const supported = () => Boolean(api && serviceWorker && Notif && hasPushManager);

  /** The active service worker registration, or null if none comes up in time. */
  function registration() {
    return new Promise((resolve) => {
      const timer = setT(() => resolve(null), READY_TIMEOUT_MS);
      Promise.resolve(serviceWorker.ready).then(
        (reg) => {
          clearT(timer);
          resolve(reg || null);
        },
        () => {
          clearT(timer);
          resolve(null);
        },
      );
    });
  }

  /** The sidecar's VAPID public key, or null when push is not configured. */
  async function vapidKey() {
    try {
      const data = await api.pushVapidKey();
      return typeof data?.public_key === 'string' && data.public_key ? data.public_key : null;
    } catch (e) {
      if (e && e.status === 404) return null;
      throw e;
    }
  }

  /**
   * Subscribe this browser when allowed, and return the push state. With
   * `prompt`, ask for permission first (call only from a user gesture).
   */
  async function sync({ prompt = false } = {}) {
    if (!supported()) return 'unsupported';
    let perm = Notif.permission;
    if (perm === 'denied') return 'denied';
    if (perm !== 'granted') {
      if (!prompt) return 'prompt';
      try {
        perm = await Notif.requestPermission();
      } catch {
        return 'error';
      }
      if (perm !== 'granted') return perm === 'denied' ? 'denied' : 'prompt';
    }
    try {
      const key = await vapidKey();
      if (!key) return 'off';
      const reg = await registration();
      if (!reg || !reg.pushManager) return 'unsupported';
      const appKey = base64UrlToBytes(key);
      let sub = await reg.pushManager.getSubscription();
      if (sub && !sameKey(sub.options?.applicationServerKey, appKey)) {
        // Made for another server key (the sidecar's key was replaced).
        await sub.unsubscribe();
        sub = null;
      }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
      const json = typeof sub.toJSON === 'function' ? sub.toJSON() : sub;
      const saved = await api.pushSubscribe({
        endpoint: json.endpoint,
        p256dh: json.keys?.p256dh,
        auth: json.keys?.auth,
        label: deviceLabel(userAgent),
      });
      subscriptionId = saved?.id || null;
      return 'on';
    } catch (e) {
      return e && e.status === 409 ? 'full' : 'error';
    }
  }

  /**
   * Delete this browser's subscription at the sidecar and in the browser.
   * Best effort. `via` replaces the api for the sidecar calls (sign-out
   * passes calls bound to the token being revoked).
   */
  async function disable({ via = api } = {}) {
    if (!supported()) return;
    const reg = await registration();
    let sub = null;
    try {
      sub = reg?.pushManager ? await reg.pushManager.getSubscription() : null;
    } catch {
      sub = null;
    }
    let id = subscriptionId;
    subscriptionId = null;
    if (!id && sub) {
      try {
        const data = await via.pushSubscriptions();
        id = (data?.subscriptions || []).find((s) => s.endpoint === sub.endpoint)?.id || null;
      } catch {
        id = null; // push not configured, or the sidecar is down
      }
    }
    if (id) {
      try {
        await via.pushUnsubscribe(id);
      } catch {
        // already gone, or the sidecar is down: it drops dead endpoints itself
      }
    }
    if (sub) {
      try {
        await sub.unsubscribe();
      } catch {
        // the browser keeps it; the sidecar no longer sends to it
      }
    }
  }

  return {
    supported,
    sync,
    disable,
    get subscriptionId() {
      return subscriptionId;
    },
  };
}
