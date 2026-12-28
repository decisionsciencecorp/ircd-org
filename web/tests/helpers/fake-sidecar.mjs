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
