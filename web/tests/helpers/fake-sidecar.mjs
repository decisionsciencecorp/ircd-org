// An in-memory stand-in for the ircd-history API, served through a fake
// fetch(). Routes return {status, body} (or a bare body for 200). Tests add
// or override routes with on(method, pathRegexSource, fn).

export function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      if (body === undefined || typeof body === 'string') throw new SyntaxError('not json');
      return body;
    },
    async blob() {
      return body;
    },
  };
}

export function createFakeSidecar({ accounts = { alice: 'pw', bob: 'pw2', carol: 'pw3' }, base = '/api' } = {}) {
  const calls = [];
  const routes = [];
  const tokens = new Map(); // token -> account
  let tokenSeq = 0;

  const sc = {
    calls,
    tokens,
    down: false,
    channels: ['#general'],
    /** Web Push: set to a base64url key to turn push on (off, like a sidecar without [push]). */
    pushKey: null,
    /** Stored push subscriptions: {id, account, endpoint, p256dh, auth, label, created}. */
    pushSubs: [],
    /** Override or add a route. `pattern` is a regex source matched against the path. */
    on(method, pattern, fn) {
      routes.unshift({ method, re: new RegExp(`^${pattern}$`), fn });
      return sc;
    },
    /** Calls matching method and path regex source. */
    callsTo(method, pattern) {
      const re = new RegExp(`^${pattern}$`);
      return calls.filter((c) => c.method === method && re.test(c.path));
    },
    expireTokens() {
      tokens.clear();
    },
    async fetch(url, init = {}) {
      const u = new URL(url, 'https://chat.test');
      if (!u.pathname.startsWith(`${base}/`)) throw new Error(`unexpected url ${url}`);
      const path = u.pathname.slice(base.length);
      const headers = init.headers || {};
      let body = init.body;
      if (typeof body === 'string' && headers['content-type'] === 'application/json') body = JSON.parse(body);
      const req = { method: init.method || 'GET', path, query: u.searchParams, body, headers, init, url };
      calls.push(req);
      if (sc.down) throw new TypeError('Failed to fetch');
      const auth = headers.authorization || '';
      req.account = tokens.get(auth.replace(/^Bearer /, '')) || null;
      if (!(path === '/v1/session' && req.method === 'POST') && !req.account) {
        return response(401, { error: 'missing or invalid bearer token' });
      }
      for (const r of routes) {
        const m = r.method === req.method && r.re.exec(path);
        if (!m) continue;
        req.params = m.slice(1).map(decodeURIComponent);
        const out = await r.fn(req);
        if (out && typeof out === 'object' && 'status' in out && Object.keys(out).every((k) => k === 'status' || k === 'body')) {
          return response(out.status, out.body);
        }
        return response(200, out);
      }
      return response(404, { error: 'not found' });
    },
  };

  sc.on('POST', '/v1/session', (req) => {
    const b = req.body || {};
    if (!b.account || accounts[b.account.toLowerCase()] !== b.password) return { status: 401, body: { error: 'wrong name or password' } };
    tokenSeq += 1;
    const token = `t${tokenSeq}`.padEnd(64, '0');
    tokens.set(token, b.account.toLowerCase());
    return { status: 200, body: { token, account: b.account.toLowerCase(), expires_in: 3600 } };
  });
  sc.on('DELETE', '/v1/session', (req) => {
    tokens.delete(req.headers.authorization.replace(/^Bearer /, ''));
    return { status: 204 };
  });
  sc.on('GET', '/v1/people', () => ({ people: Object.keys(accounts) }));
  sc.on('GET', '/v1/dms', () => ({ conversations: [] }));
  sc.on('GET', '/v1/channels', () => ({ channels: [...sc.channels] }));
  sc.on('GET', '/v1/unread', () => ({ conversations: [] }));
  sc.on('GET', '/v1/activity', () => ({ items: [], unread: 0, has_more: false }));
  sc.on('POST', '/v1/activity/read', () => ({ status: 204 }));
  sc.on('POST', '/v1/read', (req) => ({ conv: req.body.conv, unread: 0, mentions: 0, last_read: null }));
  sc.on('GET', '/v1/channels/([^/]+)/tags', () => ({ channel: '#general', messages: [] }));
  sc.on('GET', '/v1/dms/([^/]+)/messages', (req) => ({ peer: req.params[0], messages: [], has_more: false }));
  sc.on('GET', '/v1/files', (req) => ({ conv: req.query.get('conv'), files: [], has_more: false }));

  // Web Push (sidecar docs/API.md): 404 for everything until pushKey is set.
  const pushOff = { status: 404, body: { error: 'push is not configured' } };
  let pushSeq = 0;
  const pushView = ({ id, endpoint, label, created }) => ({ id, endpoint, label, created });
  sc.on('GET', '/v1/push/vapid-public-key', () => (sc.pushKey ? { public_key: sc.pushKey } : pushOff));
  sc.on('POST', '/v1/push/subscribe', (req) => {
    if (!sc.pushKey) return pushOff;
    const b = req.body || {};
    if (typeof b.endpoint !== 'string' || !/^https:\/\//.test(b.endpoint)) return { status: 400, body: { error: 'bad push endpoint' } };
    if (typeof b.p256dh !== 'string' || !b.p256dh) return { status: 400, body: { error: 'bad p256dh key' } };
    if (typeof b.auth !== 'string' || !b.auth) return { status: 400, body: { error: 'bad auth secret' } };
    let sub = sc.pushSubs.find((x) => x.endpoint === b.endpoint);
    if (!sub) {
      if (sc.pushSubs.filter((x) => x.account === req.account).length >= 10) {
        return { status: 409, body: { error: 'too many push subscriptions' } };
      }
      pushSeq += 1;
      sub = { id: pushSeq.toString(16).padStart(32, '0'), endpoint: b.endpoint, created: '2026-12-28T12:00:00.000Z' };
      sc.pushSubs.push(sub);
    }
    Object.assign(sub, { account: req.account, p256dh: b.p256dh, auth: b.auth, label: String(b.label || '').trim() });
    return { status: 201, body: pushView(sub) };
  });
  sc.on('DELETE', '/v1/push/subscribe/([^/]+)', (req) => {
    if (!sc.pushKey) return pushOff;
    const at = sc.pushSubs.findIndex((x) => x.id === req.params[0] && x.account === req.account);
    if (at < 0) return { status: 404, body: { error: 'not found' } };
    sc.pushSubs.splice(at, 1);
    return { status: 204 };
  });
  sc.on('GET', '/v1/push/subscriptions', (req) =>
    sc.pushKey ? { subscriptions: sc.pushSubs.filter((x) => x.account === req.account).map(pushView) } : pushOff,
  );

  // Custom emoji (sidecar docs/API.md "Custom emoji"): multipart `name` +
  // `image`, names [a-z0-9_-]{2,32}, 256 KiB, magic bytes checked.
  /** Stored emoji: {name, mime, size, uploader, ts, bytes}. */
  sc.emoji = [];
  const EMOJI_NAME = /^[a-z0-9_-]{2,32}$/;
  let emojiSeq = 0;
  const emojiView = ({ bytes, ...e }) => ({ ...e, url: `/v1/emoji/${e.name}/image` });
  const startsWith = (b, sig) => sig.every((x, i) => b[i] === x);
  const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
  sc.detectImage = (b) => {
    if (startsWith(b, [0x89, ...ascii('PNG\r\n'), 0x1a, 0x0a])) return 'image/png';
    if (startsWith(b, [0xff, 0xd8, 0xff])) return 'image/jpeg';
    if (startsWith(b, ascii('GIF87a')) || startsWith(b, ascii('GIF89a'))) return 'image/gif';
    if (b.length >= 12 && startsWith(b, ascii('RIFF')) && startsWith(b.subarray(8), ascii('WEBP'))) return 'image/webp';
    return null;
  };
  /** Add an emoji directly. */
  sc.addEmoji = (name, uploader = 'alice', bytes = new Uint8Array([0x89, ...ascii('PNG\r\n'), 0x1a, 0x0a, 1])) => {
    const e = { name, mime: sc.detectImage(bytes) || 'image/png', size: bytes.length, uploader, ts: `2026-12-28T12:00:${String(emojiSeq++ % 60).padStart(2, '0')}.000Z`, bytes };
    sc.emoji.push(e);
    return e;
  };
  sc.on('GET', '/v1/emoji', () => ({ emoji: [...sc.emoji].sort((a, b) => (a.name < b.name ? -1 : 1)).map(emojiView) }));
  sc.on('POST', '/v1/emoji', async (req) => {
    // The browser sets multipart/form-data with its boundary; a client that
    // sets its own content-type breaks the upload.
    if (!(req.body instanceof FormData) || req.headers['content-type']) {
      return { status: 415, body: { error: 'expected multipart/form-data' } };
    }
    const name = req.body.get('name');
    const image = req.body.get('image');
    if (typeof name !== 'string' || !EMOJI_NAME.test(name)) return { status: 400, body: { error: 'name must match [a-z0-9_-]{2,32}' } };
    if (!image || typeof image.arrayBuffer !== 'function') return { status: 400, body: { error: 'missing image field' } };
    const bytes = new Uint8Array(await image.arrayBuffer());
    if (!bytes.length) return { status: 400, body: { error: 'empty image' } };
    if (bytes.length > 256 * 1024) return { status: 413, body: { error: 'emoji image too large' } };
    const mime = sc.detectImage(bytes);
    if (!mime) return { status: 415, body: { error: 'image must be PNG, JPEG, GIF, or WebP' } };
    if (sc.emoji.some((e) => e.name === name)) return { status: 409, body: { error: 'emoji name already taken' } };
    const e = sc.addEmoji(name, req.account, bytes);
    return { status: 201, body: emojiView(e) };
  });
  sc.on('GET', '/v1/emoji/([^/]+)/image', (req) => {
    const e = sc.emoji.find((x) => x.name === req.params[0]);
    return e ? { status: 200, body: new Blob([e.bytes], { type: e.mime }) } : { status: 404, body: { error: 'not found' } };
  });
  sc.on('DELETE', '/v1/emoji/([^/]+)', (req) => {
    const at = sc.emoji.findIndex((x) => x.name === req.params[0]);
    if (at < 0) return { status: 404, body: { error: 'not found' } };
    if (sc.emoji[at].uploader !== req.account) return { status: 403, body: { error: 'only the uploader can delete an emoji' } };
    sc.emoji.splice(at, 1);
    return { status: 204 };
  });

  // Group DMs (sidecar docs/API.md "Group DMs"). `joined` stands in for the
  // event-log membership table: visible to joined accounts, and to the
  // creator while nobody is joined.
  let gdmSeq = 0;
  const lc = (x) => String(x).toLowerCase();
  const gdmView = ({ joined, ...g }) => ({ ...g, members: [...g.members] });
  const gdmVisible = (g, acct) => g.joined.has(acct) || (lc(g.created_by) === acct && g.joined.size === 0);
  const findGdm = (conv, acct) => sc.groupDms.find((g) => g.conv === lc(conv) && gdmVisible(g, acct));
  const gdmMissing = { status: 404, body: { error: 'not found' } };
  const badName = (n) => n !== undefined && n !== null && (typeof n !== 'string' || n.trim().length > 80);
  /** Stored group DMs: {conv, display_name, members, created_by, created_at, last_ts, joined: Set}. */
  sc.groupDms = [];
  /** Add a group DM directly; `joined` defaults to all members. */
  sc.addGroupDm = ({ conv, members, display_name = null, created_by = members[0], joined = members, last_ts = null }) => {
    const g = { conv: lc(conv), display_name, members: [...members].sort(), created_by, created_at: '2026-12-28T12:00:00.000Z', last_ts, joined: new Set(joined.map(lc)) };
    sc.groupDms.push(g);
    return g;
  };
  sc.on('GET', '/v1/group-dms', (req) => ({ group_dms: sc.groupDms.filter((g) => gdmVisible(g, req.account)).map(gdmView) }));
  sc.on('GET', '/v1/group-dms/([^/]+)', (req) => {
    const g = findGdm(req.params[0], req.account);
    return g ? gdmView(g) : gdmMissing;
  });
  sc.on('POST', '/v1/group-dms', (req) => {
    const b = req.body || {};
    if (!Array.isArray(b.members)) return { status: 400, body: { error: 'members must be a list' } };
    const others = b.members.map(lc);
    if (others.length < 2 || others.length > 8) return { status: 400, body: { error: 'a group DM needs 2 to 8 other members' } };
    if (new Set(others).size !== others.length) return { status: 400, body: { error: 'duplicate member' } };
    if (others.includes(req.account)) return { status: 400, body: { error: 'do not list yourself' } };
    if (others.some((m) => !accounts[m])) return { status: 400, body: { error: 'unknown account' } };
    if (badName(b.display_name)) return { status: 400, body: { error: 'bad display_name' } };
    const name = typeof b.display_name === 'string' && b.display_name.trim() ? b.display_name.trim() : null;
    const members = [req.account, ...others].sort();
    if (!name) {
      const same = sc.groupDms.find((g) => !g.display_name && g.members.join() === members.join() && gdmVisible(g, req.account));
      if (same) return { status: 200, body: gdmView(same) };
    }
    gdmSeq += 1;
    const g = sc.addGroupDm({ conv: `#gdm-${gdmSeq.toString(16).padStart(12, '0')}`, members, display_name: name, created_by: req.account, joined: [] });
    return { status: 201, body: gdmView(g) };
  });
  sc.on('PATCH', '/v1/group-dms/([^/]+)', (req) => {
    const g = findGdm(req.params[0], req.account);
    if (!g) return gdmMissing;
    const b = req.body || {};
    if (!('display_name' in b) || badName(b.display_name)) return { status: 400, body: { error: 'bad display_name' } };
    g.display_name = typeof b.display_name === 'string' && b.display_name.trim() ? b.display_name.trim() : null;
    return gdmView(g);
  });
  return sc;
}

/** A sidecar message object. */
export function apiMsg(msgid, account, text, extra = {}) {
  return {
    msgid,
    ts: extra.ts || '2026-12-28T11:00:00.000Z',
    command: 'PRIVMSG',
    prefix: `${account}!${account}@dsc.local`,
    account,
    target: extra.target || '#general',
    target_account: null,
    text,
    tags: {},
    reply_to: null,
    reply_count: 0,
    reactions: [],
    edited: false,
    deleted: false,
    pinned: false,
    file: null,
    ...extra,
  };
}

/** Let promise chains (fake fetch, awaits) run to completion. */
export async function flush(rounds = 20) {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

/** Advance a fake clock in steps, flushing promises between them. */
export async function settle(clock, ms, step = 50) {
  await flush();
  for (let t = 0; t < ms; t += step) {
    clock.advance(Math.min(step, ms - t));
    await flush();
  }
}
