// PWA and static-shell checks: the manifest and icons, the service worker
// (run in a vm sandbox with fake caches, fetch, clients, and notifications):
// shell cache and Web Push handlers, and repo-wide guards (no innerHTML, no
// and the like).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { parsePermalink, permalinkHash } from '../public/js/core/permalink.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pub = join(root, 'public');
const read = (p) => readFileSync(join(pub, p), 'utf8');

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}
const urlPath = (abs) => `/${relative(pub, abs).split(sep).join('/')}`;

function pngSize(p) {
  const b = readFileSync(join(pub, p));
  assert.deepEqual([...b.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${p} is a PNG`);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

// ---------------------------------------------------------------- manifest

test('manifest: installable, standalone, icons present at their stated sizes', () => {
  const m = JSON.parse(read('manifest.webmanifest'));
  assert.equal(m.display, 'standalone');
  assert.equal(m.start_url, '/');
  assert.equal(m.scope, '/');
  assert.ok(m.name && m.short_name);
  assert.match(m.theme_color, /^#[0-9a-f]{6}$/i);
  assert.match(m.background_color, /^#[0-9a-f]{6}$/i);
  const pngs = m.icons.filter((i) => i.type === 'image/png');
  const sizes = pngs.map((i) => i.sizes);
  assert.ok(sizes.includes('192x192') && sizes.includes('512x512'), 'Chrome needs 192 and 512');
  assert.ok(m.icons.some((i) => i.purpose === 'maskable'));
  for (const icon of m.icons) {
    const file = icon.src.replace(/^\//, '');
    assert.ok(statSync(join(pub, file)).isFile(), icon.src);
    if (icon.type === 'image/png') {
      const [w, hgt] = pngSize(file);
      assert.equal(`${w}x${hgt}`, icon.sizes, icon.src);
    }
  }
  assert.deepEqual(pngSize('icons/apple-touch-icon.png'), [180, 180]);
});

test('index.html: manifest, theme, iOS icon, viewport for the keyboard and notch', () => {
  const html = read('index.html');
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/);
  assert.match(html, /<meta name="theme-color" content="#[0-9a-f]{6}">/i);
  assert.match(html, /<link rel="apple-touch-icon" href="\/icons\/apple-touch-icon\.png">/);
  const viewport = html.match(/<meta name="viewport" content="([^"]+)">/)[1];
  assert.match(viewport, /width=device-width/);
  assert.match(viewport, /viewport-fit=cover/);
  assert.match(viewport, /interactive-widget=resizes-content/);
  assert.doesNotMatch(viewport, /user-scalable=no|maximum-scale/, 'zoom stays available');
});

test('index.html: bottom nav, back buttons, action sheet, app-level connection banner', () => {
  const html = read('index.html');
  for (const id of ['bottom-nav', 'conv-back', 'thread-back', 'members-back', 'action-sheet', 'connection-status']) {
    assert.match(html, new RegExp(`data-testid="${id}"`), id);
  }
  // The banner sits at the top of the shell, not inside the conversation pane.
  const app = html.indexOf('data-testid="app-shell"');
  const banner = html.indexOf('data-testid="connection-status"');
  const conv = html.indexOf('id="conversation"');
  assert.ok(app < banner && banner < conv);
  // The drawer is gone.
  assert.doesNotMatch(html, /data-testid="(drawer-toggle|scrim|view-drawer-toggle)"/);
});

test('the page registers /sw.js', () => {
  const shell = read('js/ui/mobile-shell.js');
  assert.match(shell, /serviceWorker\.register\('\/sw\.js', \{ scope: '\/' \}\)/);
  assert.match(read('js/ui/app.js'), /registerServiceWorker\(\);/);
});

// ---------------------------------------------------------------- service worker

function loadWorker({ online = true, origin = 'https://chat.test', windows = [] } = {}) {
  const listeners = new Map();
  const stores = new Map(); // name -> Map(key -> response)
  const fetched = [];
  const net = { online, ok: true };
  const resp = (body, { ok = true, type = 'basic' } = {}) => ({ body, ok, type, clone: () => resp(body, { ok, type }) });
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const m = stores.get(name);
      return {
        async addAll(keys) {
          for (const k of keys) m.set(k, resp(`cached ${k}`));
        },
        async put(k, r) {
          m.set(k, r);
        },
        async match(k) {
          return m.get(k);
        },
      };
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name) {
      return stores.delete(name);
    },
  };
  let skipped = false;
  let claimed = false;
  const shown = [];
  const opened = [];
  const self = {
    location: new URL(`${origin}/sw.js`),
    addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) || []), fn]),
    skipWaiting: async () => {
      skipped = true;
    },
    registration: {
      showNotification: async (title, options) => {
        shown.push({ title, options });
      },
    },
    clients: {
      claim: async () => {
        claimed = true;
      },
      matchAll: async (opts) => {
        assert.deepEqual(JSON.parse(JSON.stringify(opts)), { type: 'window', includeUncontrolled: true });
        return windows;
      },
      openWindow: async (url) => {
        opened.push(url);
        return null;
      },
    },
  };
  const fetch = async (req) => {
    fetched.push(req.url);
    if (!net.online) throw new TypeError('Failed to fetch');
    if (!net.ok) return resp('server error', { ok: false });
    return resp(`fresh ${new URL(req.url).pathname}`);
  };
  const ctx = vm.createContext({ self, caches, fetch, URL, Promise, Set, console });
  // Results built inside the sandbox have its own Object prototype; compare as JSON.
  const plain = (v) => JSON.parse(JSON.stringify(v));
  vm.runInContext(read('sw.js'), ctx, { filename: 'sw.js' });
  const fire = async (type, extra = {}) => {
    let waited = null;
    let responded = null;
    const ev = { ...extra, waitUntil: (p) => (waited = p), respondWith: (p) => (responded = p) };
    for (const fn of listeners.get(type) || []) fn(ev);
    if (waited) await waited;
    return responded;
  };
  const request = (path, { method = 'GET', mode = 'cors', base = origin } = {}) => ({ url: new URL(path, base).href, method, mode });
  return {
    listeners,
    stores,
    fetched,
    net,
    fire,
    request,
    shell: vm.runInContext('SHELL', ctx),
    shown,
    opened,
    plain,
    get skipped() {
      return skipped;
    },
    get claimed() {
      return claimed;
    },
  };
}

test('service worker: the shell list covers every page asset and nothing else', () => {
  const w = loadWorker();
  const assets = walk(pub)
    .map(urlPath)
    .filter((p) => /^\/(js|css|icons)\//.test(p) || ['/index.html', '/favicon.svg', '/manifest.webmanifest'].includes(p));
  const listed = w.shell.filter((p) => p !== '/');
  assert.deepEqual([...listed].sort(), [...assets].sort());
  assert.ok(w.shell.includes('/'));
  for (const p of w.shell) assert.doesNotMatch(p, /^\/(api|irc)|config\.json|sw\.js/);
});

test('service worker: shell, push, and notification handlers only (no background sync)', () => {
  const w = loadWorker();
  assert.deepEqual([...w.listeners.keys()].sort(), ['activate', 'fetch', 'install', 'notificationclick', 'push', 'pushsubscriptionchange']);
  const code = read('sw.js')
    .split('\n')
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n');
  assert.doesNotMatch(code, /addEventListener\(\s*['"](sync|periodicsync|message)['"]/);
  assert.doesNotMatch(code, /['"`]\/api\b|authorization|bearer/i, 'the worker never calls the sidecar (no token here)');
});

/** A push event whose data is `payload` (JSON), `raw` text, or nothing. */
function pushEvent(payload, { raw = null } = {}) {
  if (payload === undefined && raw === null) return { data: null };
  return {
    data: {
      json() {
        return JSON.parse(raw ?? JSON.stringify(payload));
      },
    },
  };
}

test('service worker: a push shows a notification without message text unless previews are on', async () => {
  const w = loadWorker();
  await w.fire('push', pushEvent({ v: 1, kind: 'dm', conv: '@bob', from: 'bob', msgid: 'dsc-1', ts: '2026-12-28T12:00:00.000Z' }));
  await w.fire('push', pushEvent({ v: 1, kind: 'mention', conv: '#lab', from: 'carol', msgid: 'dsc-2' }));
  await w.fire('push', pushEvent({ v: 1, kind: 'mention', conv: '#lab', from: 'carol', msgid: 'dsc-3', body: '@alice please review' }));
  const shown = w.plain(w.shown);
  assert.deepEqual(shown[0], {
    title: 'bob',
    options: {
      body: 'Sent you a message',
      tag: 'conv:@bob',
      renotify: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { conv: '@bob', msgid: 'dsc-1' },
    },
  });
  assert.equal(shown[1].title, 'carol in #lab');
  assert.equal(shown[1].options.body, 'Mentioned you');
  assert.equal(shown[1].options.tag, 'conv:#lab', 'one notification per conversation');
  assert.equal(shown[2].options.body, '@alice please review');

  // Empty, malformed, or odd payloads still show something (browsers require it).
  await w.fire('push', pushEvent(undefined));
  await w.fire('push', pushEvent(null, { raw: 'not json' }));
  await w.fire('push', pushEvent({ kind: 'mention', conv: 7, from: '', body: '' }));
  for (const n of w.plain(w.shown.slice(3))) {
    assert.equal(n.title, 'Someone');
    assert.equal(n.options.body, 'Mentioned you');
    assert.equal(n.options.tag, 'chat');
    assert.deepEqual(n.options.data, { conv: '', msgid: '' });
  }
});

function clientWindow(url, { focused = false } = {}) {
  const win = {
    url,
    focused,
    messages: [],
    focusCalls: 0,
    // A copy, as postMessage's structured clone would make (and out of the sandbox realm).
    postMessage: (m) => win.messages.push(JSON.parse(JSON.stringify(m))),
    focus: async () => {
      win.focusCalls += 1;
      return win;
    },
  };
  return win;
}

function clickEvent(data) {
  const n = { data, closed: false, close: () => (n.closed = true) };
  return { notification: n };
}

test('service worker: a click focuses a window and opens the conversation there', async () => {
  const other = clientWindow('https://elsewhere.example/');
  const back = clientWindow('https://chat.test/');
  const front = clientWindow('https://chat.test/', { focused: true });
  const w = loadWorker({ windows: [other, back, front] });
  const ev = clickEvent({ conv: '#lab', msgid: 'dsc-2' });
  await w.fire('notificationclick', ev);
  assert.equal(ev.notification.closed, true);
  assert.deepEqual(front.messages, [{ type: 'push-open', conv: '#lab', msgid: 'dsc-2' }]);
  assert.equal(front.focusCalls, 1);
  assert.deepEqual(back.messages, []);
  assert.deepEqual(other.messages, [], 'other origins are left alone');
  assert.deepEqual(w.opened, []);

  // No focused window: the first one of ours.
  const only = clientWindow('https://chat.test/?x=1');
  const w2 = loadWorker({ windows: [other, only] });
  await w2.fire('notificationclick', clickEvent({ conv: '@bob' }));
  assert.deepEqual(only.messages, [{ type: 'push-open', conv: '@bob' }]);
  // Without a conversation it only focuses.
  await w2.fire('notificationclick', clickEvent(null));
  assert.equal(only.focusCalls, 2);
  assert.equal(only.messages.length, 1);
});

test('service worker: a click with no window open opens the app at the conversation', async () => {
  const w = loadWorker({ windows: [clientWindow('https://elsewhere.example/')] });
  await w.fire('notificationclick', clickEvent({ conv: '#lab', msgid: 'dsc-2' }));
  await w.fire('notificationclick', clickEvent({ conv: '@bob' }));
  await w.fire('notificationclick', clickEvent({}));
  await w.fire('notificationclick', clickEvent({ conv: '#lab', msgid: 'no/such id' }));
  await w.fire('notificationclick', clickEvent({ conv: '@bob', msgid: 'a:b=1' }));
  assert.deepEqual(w.opened, [
    '/?conv=%23lab#/c/%23lab/m/dsc-2',
    '/?conv=%40bob',
    '/',
    '/?conv=%23lab',
    '/?conv=%40bob#/c/%40bob/m/a%3Ab%3D1',
  ]);
  // The worker builds the same route the page parses.
  const hash = new URL(w.opened[4], 'https://chat.test').hash;
  assert.equal(hash, permalinkHash({ conv: '@bob', msgid: 'a:b=1' }));
  assert.deepEqual(parsePermalink(hash), { conv: '@bob', msgid: 'a:b=1', root: null });
});

test('service worker: a replaced subscription asks open windows to register again', async () => {
  const a = clientWindow('https://chat.test/');
  const b = clientWindow('https://elsewhere.example/');
  const w = loadWorker({ windows: [a, b] });
  await w.fire('pushsubscriptionchange');
  assert.deepEqual(a.messages, [{ type: 'push-resubscribe' }]);
  assert.deepEqual(b.messages, []);
});

test('service worker: install caches the shell; activate drops old shell caches only', async () => {
  const w = loadWorker();
  await w.fire('install');
  assert.equal(w.skipped, true);
  const cache = w.stores.get('toight-shell-v1');
  assert.equal(cache.size, w.shell.length);
  w.stores.set('toight-shell-v0', new Map());
  w.stores.set('zz-other', new Map());
  await w.fire('activate');
  assert.equal(w.claimed, true);
  assert.deepEqual([...w.stores.keys()].sort(), ['toight-shell-v1', 'zz-other']);
});

test('service worker: handles shell GETs only; API, IRC, config, files go to the network untouched', async () => {
  const w = loadWorker();
  const skip = [
    w.request('/api/v1/messages'),
    w.request('/irc'),
    w.request('/config.json'),
    w.request('/api/v1/files/abc'),
    w.request('/sw.js'),
    w.request('/js/ui/app.js?v=2'),
    w.request('/css/app.css', { method: 'POST' }),
    w.request('/css/app.css', { base: 'https://cdn.example' }),
    w.request('/some/page', { mode: 'navigate' }),
  ];
  for (const req of skip) assert.equal(await w.fire('fetch', { request: req }), null, req.url);
  assert.deepEqual(w.fetched, []);
  assert.ok(await w.fire('fetch', { request: w.request('/js/core/mobile.js') }));
  assert.ok(await w.fire('fetch', { request: w.request('/', { mode: 'navigate' }) }));
  assert.ok(await w.fire('fetch', { request: w.request('/index.html', { mode: 'navigate' }) }));
});

test('service worker: network first, cache as the offline fallback', async () => {
  const w = loadWorker();
  await w.fire('install');
  // Online: fresh copy, and the cache is refreshed.
  const res = await w.fire('fetch', { request: w.request('/css/app.css') });
  assert.equal((await res).body, 'fresh /css/app.css');
  assert.equal(w.stores.get('toight-shell-v1').get('/css/app.css').body, 'fresh /css/app.css');
  // Offline: the cached copy; a navigation to / gets the cached index.html.
  w.net.online = false;
  assert.equal((await w.fire('fetch', { request: w.request('/css/app.css') })).body, 'fresh /css/app.css');
  assert.equal((await w.fire('fetch', { request: w.request('/', { mode: 'navigate' }) })).body, 'cached /index.html');
  // Offline with nothing cached: the network error comes through.
  w.stores.get('toight-shell-v1').delete('/index.html');
  w.stores.get('toight-shell-v1').delete('/');
  await assert.rejects(w.fire('fetch', { request: w.request('/', { mode: 'navigate' }) }), /Failed to fetch/);
});

test('service worker: an error response is passed through but not cached', async () => {
  const w = loadWorker();
  await w.fire('install');
  w.net.ok = false;
  const res = await w.fire('fetch', { request: w.request('/js/ui/app.js') });
  assert.equal((await res).ok, false);
  assert.equal(w.stores.get('toight-shell-v1').get('/js/ui/app.js').body, 'cached /js/ui/app.js');
});

// ---------------------------------------------------------------- repo-wide guards

const sources = walk(pub).filter((p) => /\.(js|html|mjs)$/.test(p));

test('no innerHTML (or other HTML-string sinks) anywhere in the client', () => {
  for (const file of sources) {
    const src = readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /\.(innerHTML|outerHTML)\b|insertAdjacentHTML|document\.write\(|createContextualFragment/, relative(root, file));
  }
});

test('Forward: the dialog and its test ids exist, wired through app.js', () => {
  const html = readFileSync(join(pub, 'index.html'), 'utf8');
  for (const id of ['forward-dialog', 'forward-filter', 'forward-targets', 'forward-note', 'forward-send', 'forward-cancel', 'forward-error']) {
    assert.match(html, new RegExp(`data-testid="${id}"`), id);
  }
  const app = readFileSync(join(pub, 'js', 'ui', 'app.js'), 'utf8');
  assert.match(app, /testid: 'forward-target'/);
  assert.match(app, /forward: features\.canForward\(msg\)/, 'offered only while the sidecar is up');
  assert.match(app, /`msg-menu-\$\{it\.id\}`/, 'msg-menu-forward comes from the shared action list');
  const view = readFileSync(join(pub, 'js', 'ui', 'messages-view.js'), 'utf8');
  for (const id of ['quote-card', 'quote-unavailable', 'quote-loading']) assert.match(view, new RegExp(`testid: '${id}'`), id);
  // The quoted text is never put on the wire: the only tag is the msgid.
  const client = readFileSync(join(pub, 'js', 'core', 'client.js'), 'utf8');
  assert.match(client, /\{ \[QUOTE_TAG\]: quoteId \}/);
});

test('service worker: a group DM push never shows the raw #gdm- name', async () => {
  const w = loadWorker();
  await w.fire('push', pushEvent({ v: 1, kind: 'mention', conv: '#gdm-0000000000aa', from: 'bob', msgid: 'dsc-4' }));
  const [n] = w.plain(w.shown);
  assert.equal(n.title, 'bob in a group message');
  assert.equal(n.options.data.conv, '#gdm-0000000000aa', 'a click still opens it');
});

test('service worker: reply and message pushes have their own wording; a reply click opens its thread', async () => {
  const w = loadWorker();
  await w.fire('push', pushEvent({ v: 1, kind: 'reply', conv: '#lab', from: 'bob', msgid: 'dsc-9', root: 'dsc-1' }));
  await w.fire('push', pushEvent({ v: 1, kind: 'message', conv: '#gdm-0a1b2c3d4e5f', from: 'carol', msgid: 'dsc-10' }));
  await w.fire('push', pushEvent({ v: 1, kind: 'reply', conv: '@bob', from: 'bob', msgid: 'dsc-11', root: 'dsc-3' }));
  await w.fire('push', pushEvent({ v: 1, kind: 'reply', conv: '#lab', from: 'bob', msgid: 'dsc-12', root: 'bad root!' }));
  const shown = w.plain(w.shown);
  assert.deepEqual(shown.map((n) => [n.title, n.options.body]), [
    ['bob in #lab', 'Replied in a thread'],
    ['carol in a group message', 'New message'],
    ['bob', 'Replied in a thread'],
    ['bob in #lab', 'Replied in a thread'],
  ]);
  assert.deepEqual(shown[0].options.data, { conv: '#lab', msgid: 'dsc-9', root: 'dsc-1' });
  assert.deepEqual(shown[3].options.data, { conv: '#lab', msgid: 'dsc-12' }, 'a bad root is dropped');

  // A click with a window open passes the root; with none, the thread permalink opens.
  const front = clientWindow('https://chat.test/', { focused: true });
  const w2 = loadWorker({ windows: [front] });
  await w2.fire('notificationclick', clickEvent({ conv: '#lab', msgid: 'dsc-9', root: 'dsc-1' }));
  assert.deepEqual(front.messages, [{ type: 'push-open', conv: '#lab', msgid: 'dsc-9', root: 'dsc-1' }]);
  const w3 = loadWorker({ windows: [] });
  await w3.fire('notificationclick', clickEvent({ conv: '#lab', msgid: 'dsc-9', root: 'dsc-1' }));
  await w3.fire('notificationclick', clickEvent({ conv: '#lab', root: 'dsc-1' }));
  assert.deepEqual(w3.opened, ['/?conv=%23lab#/c/%23lab/t/dsc-1/m/dsc-9', '/?conv=%23lab#/c/%23lab/t/dsc-1']);
  const hash = new URL(w3.opened[0], 'https://chat.test').hash;
  assert.deepEqual(parsePermalink(hash), { conv: '#lab', msgid: 'dsc-9', root: 'dsc-1' });
});

test('Notification settings (#slice19): the dialog, header menu, and follow button exist with their test ids', () => {
  const html = read('index.html');
  for (const id of [
    'notify-settings-dialog', 'notify-default-mentions', 'notify-default-all', 'notify-threads', 'keyword-input', 'keyword-add',
    'keyword-list', 'quiet-enabled', 'quiet-start', 'quiet-end', 'notify-exceptions', 'push-delivery', 'push-delivery-standard',
    'push-delivery-private', 'notify-settings-save', 'user-menu-notifications', 'notify-button', 'thread-follow', 'paused-note',
  ]) assert.match(html, new RegExp(`data-testid="${id}"`), id);
  assert.match(read('sw.js'), /'\/js\/ui\/notify-settings\.js'/);
});

test('service worker: reminder pushes say "Reminder"; a click opens the message or the Later view', async () => {
  const w = loadWorker();
  await w.fire('push', pushEvent({ v: 1, kind: 'reminder', reminder: 7, conv: '#lab', from: '', msgid: 'dsc-9', root: 'dsc-1', ts: '2026-12-29T15:00:00Z' }));
  await w.fire('push', pushEvent({ v: 1, kind: 'reminder', reminder: 8, conv: '', from: '', msgid: '', body: 'Call Bob' }));
  await w.fire('push', pushEvent({ v: 1, kind: 'reminder', reminder: 9, conv: '', from: '', msgid: '' }));
  await w.fire('push', pushEvent({ v: 1, kind: 'reminder', reminder: 'x', conv: '#gdm-0a1b2c3d4e5f', msgid: 'dsc-3', root: 'bad root!' }));
  const shown = w.plain(w.shown);
  assert.deepEqual(shown[0], {
    title: 'Reminder',
    options: {
      body: 'About a message in #lab',
      tag: 'reminder:7',
      renotify: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { conv: '#lab', msgid: 'dsc-9', kind: 'reminder', root: 'dsc-1' },
    },
  });
  assert.deepEqual([shown[1].options.body, shown[1].options.tag], ['Call Bob', 'reminder:8']);
  assert.deepEqual(shown[1].options.data, { conv: '', msgid: '', kind: 'reminder', view: 'later' });
  assert.equal(shown[2].options.body, 'You asked to be reminded');
  assert.deepEqual([shown[3].options.body, shown[3].options.tag], ['About a message in a group message', 'reminder']);
  assert.deepEqual(shown[3].options.data, { conv: '#gdm-0a1b2c3d4e5f', msgid: 'dsc-3', kind: 'reminder' });

  // A window open: it is told to open Later; none open: /?view=later.
  const front = clientWindow('https://chat.test/', { focused: true });
  const w2 = loadWorker({ windows: [front] });
  await w2.fire('notificationclick', clickEvent(shown[1].options.data));
  await w2.fire('notificationclick', clickEvent(shown[0].options.data));
  assert.deepEqual(front.messages, [
    { type: 'push-open', view: 'later' },
    { type: 'push-open', conv: '#lab', msgid: 'dsc-9', root: 'dsc-1' },
  ]);
  const w3 = loadWorker({ windows: [] });
  await w3.fire('notificationclick', clickEvent(shown[1].options.data));
  assert.deepEqual(w3.opened, ['/?view=later']);
});

test('Reminders and "also send" (#slice21): markup, test ids, and shell files', () => {
  const html = read('index.html');
  for (const id of [
    'remind-dialog', 'remind-title', 'remind-about', 'remind-text', 'remind-presets', 'remind-when', 'remind-error', 'remind-submit',
    'later-badge', 'reminder-notices', 'thread-broadcast-row', 'thread-broadcast', 'thread-broadcast-label',
  ]) assert.match(html, new RegExp(`data-testid="${id}"`), id);
  const sw = read('sw.js');
  assert.match(sw, /'\/js\/core\/reminders\.js'/);
  assert.match(sw, /'\/js\/ui\/remind-dialog\.js'/);
});

test('service worker: call pushes say "<from> is calling", tagged per call; a click opens the DM', async () => {
  const w = loadWorker();
  const id = 'c'.repeat(32);
  await w.fire('push', pushEvent({ v: 1, kind: 'call', conv: '@alice', from: 'alice', call: id, ts: '2026-12-30T12:00:00Z' }));
  await w.fire('push', pushEvent({ v: 1, kind: 'call', conv: '#lab', from: '', call: 'bad' }));
  const shown = w.plain(w.shown);
  assert.deepEqual(shown[0], {
    title: 'alice is calling',
    options: {
      body: 'Open Toight to answer',
      tag: `call:${id}`,
      renotify: true,
      requireInteraction: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { conv: '@alice', msgid: '', kind: 'call' },
    },
  });
  assert.equal(shown[1].title, 'Someone is calling', 'only a DM can ring');
  assert.equal(shown[1].options.tag, 'call');
  assert.equal(shown[1].options.data.conv, '');
  const w3 = loadWorker({ windows: [] });
  await w3.fire('notificationclick', clickEvent(shown[0].options.data));
  assert.deepEqual(w3.opened, ['/?conv=%40alice']);
});

test('Calls: markup, test ids, and shell files', () => {
  const html = read('index.html');
  for (const id of ['call-area', 'call-audio', 'call-button']) assert.match(html, new RegExp(`id="${id}"`));
  const app = read('js/ui/app.js');
  assert.match(app, /createCalls\(/);
  assert.match(app, /calls\.onHint\(\)/);
  assert.match(app, /callLine: callLineFor/);
  const sw = read('sw.js');
  assert.match(sw, /'\/js\/core\/calls\.js'/);
  assert.match(sw, /'\/js\/ui\/calls-ui\.js'/);
});
