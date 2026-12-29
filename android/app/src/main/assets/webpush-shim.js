// Web Push for the Android app's WebView.
//
// Android WebView has no Push API and no Notification API, so the web
// client's push.js would report "unsupported". This script, injected by the
// app at document start on the configured origin only, provides the standard
// pieces push.js uses and backs them with UnifiedPush in the app:
//
//   Notification.permission / Notification.requestPermission()
//   registration.pushManager.subscribe({applicationServerKey})
//   registration.pushManager.getSubscription()
//   subscription.toJSON() / subscription.unsubscribe()
//
// push.js then registers the endpoint with the sidecar itself
// (POST /v1/push/subscribe) with the page's own bearer token: the token
// never reaches the app. Notifications are shown by the app, not the
// service worker. Nothing here adds an API of its own: when the app learns
// a new endpoint it posts the service worker's "push-resubscribe" message.
//
// The app answers over window.chatNative (androidx.webkit
// addWebMessageListener, restricted to the configured origin).
//
// One app-only addition, for Notification settings > Notification delivery
// (web/public/js/core/features.js): window.chatAppPush
//
//   delivery()        -> Promise<{mode, standard, private, error}>
//   setDelivery(mode) -> the same, after switching ("standard" | "private")
//
// mode is the current choice; standard/private say whether each can work
// on this device; error is a short code ("no-distributor",
// "standard-unavailable", ...) or null. Anything else from the app is
// rejected.
(function () {
  'use strict';
  var bridge = window.chatNative;
  if (window.top !== window || !bridge || typeof bridge.postMessage !== 'function') return;
  if (window.__chatAppPush) return;
  window.__chatAppPush = true;

  var permission = 'default';
  var nextId = 1;
  var waiting = new Map();

  function call(op, args) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      waiting.set(id, { resolve: resolve, reject: reject });
      var msg = { id: id, op: op };
      if (args) for (var k in args) msg[k] = args[k];
      bridge.postMessage(JSON.stringify(msg));
    });
  }

  function swMessage(data) {
    var sw = navigator.serviceWorker;
    if (sw && typeof MessageEvent === 'function') sw.dispatchEvent(new MessageEvent('message', { data: data }));
  }

  bridge.addEventListener('message', function (e) {
    var msg;
    try {
      msg = JSON.parse(e.data);
    } catch (err) {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.event === 'state') {
      if (msg.permission === 'granted' || msg.permission === 'denied' || msg.permission === 'default') {
        permission = msg.permission;
      }
      return;
    }
    if (msg.event === 'resubscribe') {
      swMessage({ type: 'push-resubscribe' });
      return;
    }
    var w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    if (msg.ok) w.resolve(msg.result === undefined ? null : msg.result);
    else w.reject(new DOMException(String(msg.error || 'failed'), 'NotAllowedError'));
  });

  // ------------------------------------------------------------ base64url

  function bytesToB64Url(bytes) {
    var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var bin = '';
    for (var i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64UrlToBytes(text) {
    var b64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
    var bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function keyText(key) {
    if (typeof key === 'string') return key.replace(/=+$/, '');
    if (key instanceof ArrayBuffer || ArrayBuffer.isView(key)) {
      return bytesToB64Url(key instanceof ArrayBuffer ? key : new Uint8Array(key.buffer, key.byteOffset, key.byteLength));
    }
    throw new DOMException('applicationServerKey is required', 'InvalidAccessError');
  }

  // ------------------------------------------------------------ Notification

  function AppNotification() {
    throw new TypeError('Notifications are shown by the app');
  }
  Object.defineProperty(AppNotification, 'permission', {
    get: function () {
      return permission;
    },
  });
  AppNotification.requestPermission = function (callback) {
    return call('permission').then(function (p) {
      permission = p === 'granted' || p === 'denied' ? p : 'default';
      if (typeof callback === 'function') callback(permission);
      return permission;
    });
  };
  Object.defineProperty(window, 'Notification', { value: AppNotification, configurable: true, writable: true });

  // ------------------------------------------------------------ PushManager

  function AppSubscription(d) {
    this.endpoint = d.endpoint;
    this.expirationTime = null;
    this.options = { userVisibleOnly: true, applicationServerKey: b64UrlToBytes(d.vapid).buffer };
    this._keys = { p256dh: d.p256dh, auth: d.auth };
  }
  AppSubscription.prototype.getKey = function (name) {
    var k = this._keys[name];
    return k ? b64UrlToBytes(k).buffer : null;
  };
  AppSubscription.prototype.toJSON = function () {
    return { endpoint: this.endpoint, expirationTime: null, keys: { p256dh: this._keys.p256dh, auth: this._keys.auth } };
  };
  AppSubscription.prototype.unsubscribe = function () {
    return call('unsubscribe').then(function () {
      return true;
    });
  };

  function wrap(d) {
    return d && typeof d.endpoint === 'string' ? new AppSubscription(d) : null;
  }

  var pushManager = {
    subscribe: function (options) {
      var key;
      try {
        key = keyText(options && options.applicationServerKey);
      } catch (e) {
        return Promise.reject(e);
      }
      return call('subscribe', { vapid: key }).then(function (d) {
        var sub = wrap(d);
        if (!sub) throw new DOMException('no endpoint', 'AbortError');
        return sub;
      });
    },
    getSubscription: function () {
      return call('get').then(wrap);
    },
    permissionState: function () {
      return Promise.resolve(permission === 'default' ? 'prompt' : permission);
    },
  };

  function AppPushManager() {
    throw new TypeError('Illegal constructor');
  }
  AppPushManager.supportedContentEncodings = ['aes128gcm'];
  Object.defineProperty(window, 'PushManager', { value: AppPushManager, configurable: true, writable: true });
  if (typeof ServiceWorkerRegistration === 'function') {
    Object.defineProperty(ServiceWorkerRegistration.prototype, 'pushManager', {
      configurable: true,
      get: function () {
        return pushManager;
      },
    });
  }

  // ------------------------------------------------------------ delivery choice

  var MODES = ['standard', 'private'];
  var ERROR_RE = /^[a-z][a-z0-9_-]{0,39}$/i;

  function deliveryOf(d) {
    if (!d || typeof d !== 'object' || MODES.indexOf(d.mode) < 0) throw new DOMException('bad delivery state', 'AbortError');
    return Object.freeze({
      mode: d.mode,
      standard: d.standard === true,
      private: d.private === true,
      error: typeof d.error === 'string' && ERROR_RE.test(d.error) ? d.error : null,
    });
  }

  var appPush = Object.freeze({
    delivery: function () {
      return call('delivery').then(deliveryOf);
    },
    setDelivery: function (mode) {
      if (typeof mode !== 'string' || MODES.indexOf(mode) < 0) {
        return Promise.reject(new TypeError('mode must be "standard" or "private"'));
      }
      return call('set-delivery', { mode: mode }).then(deliveryOf);
    },
  });
  Object.defineProperty(window, 'chatAppPush', { value: appPush, configurable: false, writable: false });

  bridge.postMessage(JSON.stringify({ id: 0, op: 'hello' }));
})();
