// Service worker: caches the app shell (HTML, CSS, JS, icons) so the
// installed app opens offline and shows its reconnect banner, and shows Web
// Push notifications (kinds `dm`, `mention`, `reply`, `message`, `reminder`,
// `call`).
//
// - Network first: a deploy shows up on the next load; the cache is only the
//   offline fallback.
// - Only the paths in SHELL are handled. /api, /irc, /config.json, files,
//   and every other request go straight to the network, never to the cache.
// - push: the sidecar's payload (sidecar docs/API.md, "Web Push") becomes a
//   notification; a click focuses an open window and opens the message
//   there, or opens a new window at /?conv=<conversation> followed by the
//   message permalink (#/c/<conv>/m/<msgid>, core/permalink.js; with the
//   payload's `root`, a thread reply's #/c/<conv>/t/<root>/m/<msgid>, so
//   the thread opens). Permalinks live in the hash, so the cache needs
//   nothing for them.
// - Dead endpoints (404/410 from the push service) are dropped by the
//   sidecar. When the browser replaces a subscription, open windows are told
//   to register the new one (the bearer token lives only in the page).
// - `call`: "<from> is calling", tagged per call; a click opens the DM,
//   where the ringing banner shows while the call still rings.
// - `reminder`: titled "Reminder", tagged per reminder; a click opens its
//   message like the other kinds, or the Later view (/?view=later) for a
//   reminder that is not about a message.
//
// Classic script (not a module) so every browser that installs PWAs runs it.

const CACHE_PREFIX = 'toight-shell-';
const CACHE = `${CACHE_PREFIX}v1`;

// Keep in step with public/: tests/pwa.test.mjs fails when a shell file is missing.
const SHELL = [
  '/',
  '/index.html',
  '/css/app.css',
  '/favicon.svg',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/js/core/api.js',
  '/js/core/bookmarks.js',
  '/js/core/caps.js',
  '/js/core/calls.js',
  '/js/core/changes.js',
  '/js/core/client.js',
  '/js/core/config.js',
  '/js/core/drafts.js',
  '/js/core/emoji.js',
  '/js/core/features.js',
  '/js/core/files.js',
  '/js/core/format_text.js',
  '/js/core/format.js',
  '/js/core/forward.js',
  '/js/core/history.js',
  '/js/core/irc.js',
  '/js/core/messages.js',
  '/js/core/meta.js',
  '/js/core/mobile.js',
  '/js/core/moderation.js',
  '/js/core/multiline.js',
  '/js/core/notify-prefs.js',
  '/js/core/pacer.js',
  '/js/core/permalink.js',
  '/js/core/previews.js',
  '/js/core/profiles.js',
  '/js/core/push.js',
  '/js/core/reminders.js',
  '/js/core/rename.js',
  '/js/core/sasl.js',
  '/js/core/scheduled.js',
  '/js/core/search.js',
  '/js/core/sections.js',
  '/js/core/slash.js',
  '/js/core/state.js',
  '/js/core/storage.js',
  '/js/core/switcher.js',
  '/js/core/text.js',
  '/js/core/triage.js',
  '/js/core/typing.js',
  '/js/ui/app.js',
  '/js/ui/calls-ui.js',
  '/js/ui/composer.js',
  '/js/ui/dom.js',
  '/js/ui/emoji-picker.js',
  '/js/ui/icons.js',
  '/js/ui/messages-view.js',
  '/js/ui/mobile-shell.js',
  '/js/ui/notify-settings.js',
  '/js/ui/panels.js',
  '/js/ui/profile-ui.js',
  '/js/ui/remind-dialog.js',
  '/js/ui/schedule-dialog.js',
  '/js/ui/switcher.js',
];
const SHELL_SET = new Set(SHELL);

/** The cache key for a request this worker handles, or null to leave it alone. */
function shellKey(request) {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return null;
  if (url.search) return null;
  if (request.mode === 'navigate') return url.pathname === '/' || url.pathname === '/index.html' ? '/index.html' : null;
  return SHELL_SET.has(url.pathname) ? url.pathname : null;
}

async function networkFirst(request, key) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(request);
    if (res && res.ok && res.type === 'basic') await cache.put(key, res.clone());
    return res;
  } catch (err) {
    const hit = (await cache.match(key)) || (key === '/index.html' ? await cache.match('/') : undefined);
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const key = shellKey(event.request);
  if (!key) return;
  event.respondWith(networkFirst(event.request, key));
});

// ---------------------------------------------------------------- Web Push

/** Title and showNotification() options for a push payload (may be null). */
// Text when the payload has no preview, per push kind (sidecar docs/API.md).
const KIND_TEXT = {
  dm: 'Sent you a message',
  mention: 'Mentioned you',
  reply: 'Replied in a thread',
  message: 'New message',
  reminder: 'You asked to be reminded',
  call: 'Incoming call',
};

/** A `reminder` push: "Reminder", the note or message (with previews on). */
function reminderNotificationFor(d) {
  const conv = typeof d.conv === 'string' ? d.conv : '';
  const msgid = typeof d.msgid === 'string' && MSGID_RE.test(d.msgid) ? d.msgid : '';
  const id = Number.isSafeInteger(d.reminder) && d.reminder > 0 ? d.reminder : null;
  const where = /^#gdm-/i.test(conv) ? 'a group message' : conv;
  let body = typeof d.body === 'string' && d.body ? d.body : '';
  if (!body) body = conv && msgid ? `About a message in ${where}` : KIND_TEXT.reminder;
  const root = typeof d.root === 'string' && MSGID_RE.test(d.root) ? d.root : '';
  const data = conv && msgid ? { conv, msgid, kind: 'reminder' } : { conv: '', msgid: '', kind: 'reminder', view: 'later' };
  if (root && data.conv) data.root = root;
  return {
    title: 'Reminder',
    options: {
      body,
      tag: id ? `reminder:${id}` : 'reminder',
      renotify: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data,
    },
  };
}

// Call ids: 32 lowercase hex characters.
const CALL_ID_RE = /^[0-9a-f]{32}$/;

/** A `call` push: "<from> is calling"; a click opens the DM (`conv` is `@caller`). */
function callNotificationFor(d) {
  const conv = typeof d.conv === 'string' && d.conv.startsWith('@') ? d.conv : '';
  const from = typeof d.from === 'string' && d.from ? d.from : conv ? conv.slice(1) : 'Someone';
  const id = typeof d.call === 'string' && CALL_ID_RE.test(d.call) ? d.call : '';
  return {
    title: `${from} is calling`,
    options: {
      body: 'Open Toight to answer',
      tag: id ? `call:${id}` : 'call',
      renotify: true,
      requireInteraction: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { conv, msgid: '', kind: 'call' },
    },
  };
}

function notificationFor(payload) {
  const d = payload && typeof payload === 'object' ? payload : {};
  if (d.kind === 'reminder') return reminderNotificationFor(d);
  if (d.kind === 'call') return callNotificationFor(d);
  const conv = typeof d.conv === 'string' ? d.conv : '';
  const from = typeof d.from === 'string' && d.from ? d.from : 'Someone';
  const dm = d.kind === 'dm';
  // Group DMs (`#gdm-…`) are named by the app; the raw channel name never shows.
  const where = /^#gdm-/i.test(conv) ? 'a group message' : conv;
  // A 1:1 DM (`@peer`) is titled by the sender alone, whatever the kind.
  const title = dm || !conv || conv.startsWith('@') ? from : `${from} in ${where}`;
  // Message text is only there when the operator turned previews on.
  const fallback = KIND_TEXT[d.kind] || KIND_TEXT.mention;
  const body = typeof d.body === 'string' && d.body ? d.body : fallback;
  const root = typeof d.root === 'string' && MSGID_RE.test(d.root) ? d.root : '';
  return {
    title,
    options: {
      body,
      tag: conv ? `conv:${conv}` : 'chat',
      renotify: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: root ? { conv, msgid: typeof d.msgid === 'string' ? d.msgid : '', root } : { conv, msgid: typeof d.msgid === 'string' ? d.msgid : '' },
    },
  };
}

// The msgid shape core/permalink.js accepts.
const MSGID_RE = /^[A-Za-z0-9._~:+=@-]{1,128}$/;

/**
 * Where a click lands when no window is open: the message's permalink, with
 * ?conv= naming the conversation to fall back to; else the app.
 */
function openUrl(conv, msgid, root, view = '') {
  if (!conv) return view === 'later' ? '/?view=later' : '/';
  const c = encodeURIComponent(conv);
  if (root && msgid && root !== msgid) return `/?conv=${c}#/c/${c}/t/${encodeURIComponent(root)}/m/${encodeURIComponent(msgid)}`;
  if (root) return `/?conv=${c}#/c/${c}/t/${encodeURIComponent(root)}`;
  return msgid ? `/?conv=${c}#/c/${c}/m/${encodeURIComponent(msgid)}` : `/?conv=${c}`;
}

function readPayload(event) {
  if (!event.data) return null;
  try {
    return event.data.json();
  } catch {
    return null;
  }
}

async function windows() {
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return all.filter((c) => new URL(c.url).origin === self.location.origin);
}

async function focusOrOpen(conv, msgid, root, view = '') {
  const wins = await windows();
  const win = wins.find((c) => c.focused) || wins[0];
  if (!win) return self.clients.openWindow(openUrl(conv, msgid, root, view));
  if (conv) {
    const msg = { type: 'push-open', conv };
    if (msgid) msg.msgid = msgid;
    if (root) msg.root = root;
    win.postMessage(msg);
  } else if (view === 'later') {
    win.postMessage({ type: 'push-open', view: 'later' });
  }
  return win.focus();
}

self.addEventListener('push', (event) => {
  const n = notificationFor(readPayload(event));
  event.waitUntil(self.registration.showNotification(n.title, n.options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const msgid = typeof data.msgid === 'string' && MSGID_RE.test(data.msgid) ? data.msgid : '';
  const root = typeof data.root === 'string' && MSGID_RE.test(data.root) ? data.root : '';
  const view = data.view === 'later' ? 'later' : '';
  event.waitUntil(focusOrOpen(data.conv || '', msgid, root, view));
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    windows().then((wins) => {
      for (const w of wins) w.postMessage({ type: 'push-resubscribe' });
    }),
  );
});
