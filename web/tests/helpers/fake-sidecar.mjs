// An in-memory stand-in for the toight-sidecar API, served through a fake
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
    /** IRC session tickets: true acts like a sidecar with `session_secret_file`. */
    tickets: false,
    /** Tickets minted so far, in order. */
    minted: [],
    /** Web Push: set to a base64url key to turn push on (off, like a sidecar without [push]). */
    pushKey: null,
    /** Stored push subscriptions: {id, account, endpoint, p256dh, auth, label, created}. */
    pushSubs: [],
    /**
     * Forward quotes for GET /v1/quotes: forwarding msgid -> `quoted` (an
     * object, null, or (account) => quoted for a per-caller answer). Ids not
     * in the map are omitted, like messages not ingested yet.
     */
    quotes: new Map(),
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
    const account = b.account.toLowerCase();
    tokens.set(token, account);
    const body = { token, account, expires_in: b.remember ? 2592000 : 3600 };
    if (sc.tickets) {
      body.irc_ticket = mintTicket(account);
      body.irc_ticket_expires_in = 300;
    }
    return { status: 200, body };
  });
  // Fake tickets: the shape of dsc-t1 with a counter instead of an HMAC.
  function mintTicket(account) {
    const t = `dsc-t1.${account}.1800000000.${String(sc.minted.length + 1).padStart(64, '0')}`;
    sc.minted.push(t);
    return t;
  }
  sc.on('POST', '/v1/session/irc-ticket', (req) => {
    if (!sc.tickets) return { status: 404, body: { error: 'session tickets are not configured' } };
    return { ticket: mintTicket(req.account), account: req.account, expires_in: 300 };
  });
  sc.on('DELETE', '/v1/session', (req) => {
    tokens.delete(req.headers.authorization.replace(/^Bearer /, ''));
    return { status: 204 };
  });
  sc.on('GET', '/v1/dms', () => ({ conversations: [] }));
  sc.on('GET', '/v1/channels', () => ({ channels: [...sc.channels] }));
  sc.on('GET', '/v1/unread', () => ({ conversations: [] }));
  sc.on('GET', '/v1/activity', () => ({ items: [], unread: 0, has_more: false }));
  sc.on('POST', '/v1/activity/read', () => ({ status: 204 }));
  sc.on('POST', '/v1/read', (req) => {
    // Reading a conversation drops it from the Unreads feed.
    sc.feed = sc.feed.filter((e) => e.conv !== String(req.body.conv).toLowerCase());
    return { conv: req.body.conv, unread: 0, mentions: 0, last_read: null };
  });

  // Home triage (sidecar docs/API.md "GET /v1/unreads/feed", "Threads
  // index"). `triageOff` acts like a sidecar older than these routes (404).
  sc.triageOff = false;
  /** Feed entries: {conv, unread, mentions, last_read, muted, mute_mentions, messages: [...]}. */
  sc.feed = [];
  /** Followed threads, newest latest reply first, in the GET /v1/threads item shape. */
  sc.threadList = [];
  const triageOff = { status: 404, body: { error: 'not found' } };
  sc.on('GET', '/v1/unreads/feed', (req) => {
    if (sc.triageOff) return triageOff;
    const raw = req.query.get('limit_per_conv');
    if (raw !== null && !/^\d+$/.test(raw)) return { status: 400, body: { error: 'limit_per_conv must be an integer' } };
    const limit = Math.min(200, Math.max(1, Number(raw || 50)));
    const withMuted = ['1', 'true', 'yes'].includes(req.query.get('include_muted') || '');
    const muted = (conv) => sc.mutes.some((m) => m.account === req.account && m.conv === conv);
    const conversations = sc.feed
      .filter((e) => withMuted || !(e.muted || muted(e.conv)))
      .map((e) => ({
        conv: e.conv,
        unread: e.unread,
        mentions: e.mentions || 0,
        last_read: e.last_read || null,
        muted: Boolean(e.muted || muted(e.conv)),
        mute_mentions: Boolean(e.mute_mentions),
        messages: e.messages.slice(-limit),
        has_more: e.messages.length > limit,
      }));
    return {
      conversations,
      unread: conversations.reduce((n, e) => n + e.unread, 0),
      mentions: conversations.reduce((n, e) => n + e.mentions, 0),
    };
  });
  sc.on('POST', '/v1/read/all', () => {
    if (sc.triageOff) return triageOff;
    const conversations = sc.feed.length;
    let threads = 0;
    for (const t of sc.threadList) {
      if (t.unread_count) threads += 1;
      t.unread_count = 0;
    }
    sc.feed = [];
    return { conversations, threads };
  });
  sc.on('GET', '/v1/threads', (req) => {
    if (sc.triageOff) return triageOff;
    const limit = Math.min(100, Math.max(1, Number(req.query.get('limit') || 20)));
    const before = req.query.get('before');
    let start = 0;
    if (before) {
      const at = sc.threadList.findIndex((t) => t.root.msgid === before);
      if (at < 0) return { status: 404, body: { error: 'not found' } };
      start = at + 1;
    }
    const page = sc.threadList.slice(start, start + limit);
    return { threads: page.map((t) => JSON.parse(JSON.stringify(t))), has_more: start + limit < sc.threadList.length };
  });
  sc.on('POST', '/v1/threads/([^/]+)/read', (req) => {
    if (sc.triageOff) return triageOff;
    const t = sc.threadList.find((x) => x.root.msgid === req.params[0]);
    if (!t) return { status: 404, body: { error: 'not found' } };
    t.unread_count = 0;
    return JSON.parse(JSON.stringify(t));
  });
  sc.on('GET', '/v1/channels/([^/]+)/tags', () => ({ channel: '#general', messages: [] }));
  sc.on('GET', '/v1/quotes', (req) => ({
    messages: (req.query.get('msgids') || '')
      .split(',')
      .filter((id) => id && sc.quotes.has(id))
      .map((id) => {
        const q = sc.quotes.get(id);
        return { msgid: id, quoted: typeof q === 'function' ? q(req.account) : q };
      }),
  }));
  sc.on('GET', '/v1/dms/([^/]+)/messages', (req) => ({ peer: req.params[0], messages: [], has_more: false }));
  sc.on('GET', '/v1/files', (req) => ({ conv: req.query.get('conv'), files: [], has_more: false }));

  // Drafts and sent (sidecar docs/API.md "Drafts and sent"). Keyed by the
  // bearer's account: nobody ever reads or writes another account's rows.
  /** Stored drafts: {account, conv, reply_to, text, updated_at}. */
  sc.drafts = [];
  /** Sent rows: {id, account, conv, message}; GET /v1/sent filters by the caller. */
  sc.sent = [];
  let draftClock = 0;
  const draftConv = (c) => typeof c === 'string' && /^[#@][^\s,]+$/.test(c) && c.length >= 2;
  const draftView = ({ account, ...d }) => ({ ...d });
  const findDraft = (account, conv, replyTo) =>
    sc.drafts.findIndex((d) => d.account === account && d.conv === lc(conv) && (d.reply_to || null) === (replyTo || null));
  sc.on('GET', '/v1/drafts', (req) => ({
    drafts: sc.drafts
      .filter((d) => d.account === req.account)
      .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
      .map(draftView),
  }));
  sc.on('PUT', '/v1/drafts', (req) => {
    const b = req.body || {};
    if (!draftConv(b.conv)) return { status: 400, body: { error: 'bad conv (use #channel or @peer)' } };
    if (typeof b.text !== 'string') return { status: 400, body: { error: 'bad JSON body' } };
    if (new TextEncoder().encode(b.text).length > 16 * 1024) return { status: 413, body: { error: 'draft too long' } };
    const at = findDraft(req.account, b.conv, b.reply_to);
    if (!b.text.trim()) {
      if (at >= 0) sc.drafts.splice(at, 1);
      return { status: 204 };
    }
    draftClock += 1;
    const updated_at = `2026-12-28T12:00:${String(draftClock % 60).padStart(2, '0')}.${String(draftClock).padStart(3, '0')}Z`;
    const d = { account: req.account, conv: lc(b.conv), reply_to: b.reply_to || null, text: b.text, updated_at };
    if (at >= 0) sc.drafts[at] = d;
    else sc.drafts.push(d);
    return draftView(d);
  });
  sc.on('DELETE', '/v1/drafts', (req) => {
    const conv = req.query.get('conv');
    if (!draftConv(conv)) return { status: 400, body: { error: 'bad conv (use #channel or @peer)' } };
    const at = findDraft(req.account, conv, req.query.get('reply_to'));
    if (at >= 0) sc.drafts.splice(at, 1);
    return { status: 204 };
  });
  sc.on('GET', '/v1/sent', (req) => {
    const before = Number(req.query.get('before') || Infinity);
    const limit = Number(req.query.get('limit') || 50);
    const mine = sc.sent.filter((r) => r.account === req.account && r.id < before).sort((a, b) => b.id - a.id);
    return { sent: mine.slice(0, limit).map(({ account, ...r }) => ({ ...r })), has_more: mine.length > limit };
  });

  // Scheduled send (sidecar docs/API.md "Scheduled send"). Off (404) until
  // scheduledOn is set, like a sidecar without irc_upstream. Rows are keyed
  // by the bearer's account: another account gets 404, as for a missing id.
  /** Turn scheduled send on (a sidecar with irc_upstream). */
  sc.scheduledOn = false;
  /** Stored rows: {id, account, conv, reply_to, text, send_at, status, error, created_at, updated_at, sent_at, sending}. */
  sc.scheduled = [];
  /** The fake sidecar's clock (ms); tests may point it at a fake clock. */
  sc.now = () => Date.parse('2026-12-28T12:00:00.000Z');
  let schedSeq = 0;
  const schedOff = { status: 404, body: { error: 'scheduled send is not configured' } };
  const schedMissing = { status: 404, body: { error: 'unknown scheduled message' } };
  const schedView = ({ account, ...r }) => ({ ...r });
  const iso = (ms) => new Date(ms).toISOString();
  const futureTime = (v) => {
    const t = Date.parse(v);
    if (typeof v !== 'string' || !Number.isFinite(t)) return { error: { status: 400, body: { error: 'send_at must be an RFC 3339 time such as 2026-12-29T15:00:00Z' } } };
    if (t <= sc.now()) return { error: { status: 400, body: { error: 'send_at must be in the future' } } };
    return { t };
  };
  const pendingOf = (account) => sc.scheduled.filter((r) => r.account === account && r.status === 'pending').length;
  const ownRow = (req) => sc.scheduled.find((r) => String(r.id) === req.params[0] && r.account === req.account) || null;
  sc.on('GET', '/v1/scheduled', (req) => {
    if (!sc.scheduledOn) return schedOff;
    const status = req.query.get('status');
    const rows = sc.scheduled
      .filter((r) => r.account === req.account && (!status || r.status === status))
      .sort((a, b) => {
        const pa = a.status === 'pending' ? 0 : 1;
        const pb = b.status === 'pending' ? 0 : 1;
        if (pa !== pb) return pa - pb;
        return pa === 0 ? Date.parse(a.send_at) - Date.parse(b.send_at) : (a.updated_at < b.updated_at ? 1 : -1);
      });
    return { scheduled: rows.map(schedView), max_pending: 50 };
  });
  sc.on('POST', '/v1/scheduled', (req) => {
    if (!sc.scheduledOn) return schedOff;
    const b = req.body || {};
    if (!draftConv(b.conv)) return { status: 400, body: { error: 'bad conv (use #channel or @peer)' } };
    const when = futureTime(b.send_at);
    if (when.error) return when.error;
    if (typeof b.text !== 'string' || !b.text.trim()) return { status: 400, body: { error: 'text is empty' } };
    if (b.conv.startsWith('#') && !sc.channels.includes(lc(b.conv))) return { status: 404, body: { error: 'unknown or invisible conversation' } };
    if (pendingOf(req.account) >= 50) return { status: 409, body: { error: 'too many scheduled messages (at most 50 pending)' } };
    schedSeq += 1;
    const now = iso(sc.now());
    const row = {
      id: schedSeq,
      account: req.account,
      conv: lc(b.conv),
      reply_to: b.reply_to || null,
      broadcast: Boolean(b.reply_to && b.broadcast),
      text: b.text,
      send_at: iso(when.t),
      status: 'pending',
      error: null,
      created_at: now,
      updated_at: now,
      sent_at: null,
      sending: false,
    };
    sc.scheduled.push(row);
    return { status: 201, body: schedView(row) };
  });
  sc.on('PATCH', '/v1/scheduled/([^/]+)', (req) => {
    if (!sc.scheduledOn) return schedOff;
    const row = ownRow(req);
    if (!row) return schedMissing;
    const b = req.body || {};
    if (Object.keys(b).some((k) => !['text', 'send_at', 'send_now'].includes(k))) return { status: 400, body: { error: 'bad JSON body' } };
    if (row.sending) return { status: 409, body: { error: 'this message is being sent right now' } };
    if (row.status !== 'pending' && row.status !== 'failed') return { status: 409, body: { error: 'only pending or failed messages can be changed' } };
    let sendAt = Date.parse(row.send_at);
    if (b.send_now) sendAt = sc.now();
    else if (b.send_at !== undefined) {
      const when = futureTime(b.send_at);
      if (when.error) return when.error;
      sendAt = when.t;
    } else if (row.status === 'failed') {
      return { status: 400, body: { error: 'pick a new send_at (or send_now) to retry a failed message' } };
    }
    if (b.text !== undefined && (typeof b.text !== 'string' || !b.text.trim())) return { status: 400, body: { error: 'text is empty' } };
    if (b.text !== undefined) row.text = b.text;
    row.send_at = iso(sendAt);
    row.status = 'pending';
    row.error = null;
    row.updated_at = iso(sc.now());
    return schedView(row);
  });
  sc.on('DELETE', '/v1/scheduled/([^/]+)', (req) => {
    if (!sc.scheduledOn) return schedOff;
    const row = ownRow(req);
    if (!row) return schedMissing;
    if (row.sending) return { status: 409, body: { error: 'this message is being sent right now' } };
    if (row.status === 'pending') {
      row.status = 'canceled';
      row.updated_at = iso(sc.now());
      return schedView(row);
    }
    sc.scheduled.splice(sc.scheduled.indexOf(row), 1);
    return { status: 204 };
  });
  /** Play the delivery worker: due pending rows become sent (or failed with `error`). */
  sc.deliverScheduled = ({ error = null } = {}) => {
    for (const r of sc.scheduled) {
      if (r.status !== 'pending' || Date.parse(r.send_at) > sc.now()) continue;
      r.status = error ? 'failed' : 'sent';
      r.error = error;
      r.updated_at = iso(sc.now());
      if (!error) r.sent_at = r.updated_at;
    }
  };

  // Reminders (sidecar docs/API.md "Reminders"). On by default; turn
  // remindersOn off to act like an older sidecar (404). Keyed by account.
  sc.remindersOn = true;
  /** Stored: {id, account, text, due_at, state, msgid, conv, message, message_gone, held, fired_at, completed_at, created_at, updated_at}. */
  sc.reminders = [];
  /** Messages a reminder may link: msgid -> {conv, from, text, ts, reply_to}. Others are 404. */
  sc.reminderMessages = new Map();
  let remSeq = 0;
  const remOff = { status: 404, body: { error: 'not found' } };
  const remMissing = { status: 404, body: { error: 'unknown reminder' } };
  const remView = ({ account, ...r }) => ({ ...r });
  const remOwn = (req) => sc.reminders.find((r) => String(r.id) === req.params[0] && r.account === req.account) || null;
  const remDue = (v) => {
    const t = Date.parse(v);
    if (typeof v !== 'string' || !Number.isFinite(t)) return { error: { status: 400, body: { error: 'due_at must be an RFC 3339 time such as 2026-12-29T15:00:00Z' } } };
    if (t <= sc.now()) return { error: { status: 400, body: { error: 'due_at must be in the future' } } };
    return { t };
  };
  const remOrder = { due: 0, pending: 1, done: 2 };
  sc.on('GET', '/v1/reminders', (req) => {
    if (!sc.remindersOn) return remOff;
    const mine = sc.reminders
      .filter((r) => r.account === req.account)
      .sort((a, b) => remOrder[a.state] - remOrder[b.state] || (a.state === 'pending' ? Date.parse(a.due_at) - Date.parse(b.due_at) : b.id - a.id));
    return { reminders: mine.map(remView), due_count: mine.filter((r) => r.state === 'due').length, max_open: 200 };
  });
  sc.on('POST', '/v1/reminders', (req) => {
    if (!sc.remindersOn) return remOff;
    const b = req.body || {};
    const when = remDue(b.due_at);
    if (when.error) return when.error;
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (!text && !b.msgid) return { status: 400, body: { error: 'a reminder needs text or a msgid' } };
    const msg = b.msgid ? sc.reminderMessages.get(b.msgid) : null;
    if (b.msgid && !msg) return { status: 404, body: { error: 'unknown message' } };
    if (sc.reminders.filter((r) => r.account === req.account && r.state !== 'done').length >= 200) {
      return { status: 409, body: { error: 'too many open reminders (at most 200)' } };
    }
    remSeq += 1;
    const now = iso(sc.now());
    const row = {
      id: remSeq,
      account: req.account,
      text,
      due_at: iso(when.t),
      state: 'pending',
      msgid: b.msgid || null,
      conv: msg ? msg.conv : null,
      message: msg ? { msgid: b.msgid, reply_to: null, ...msg } : null,
      message_gone: false,
      held: false,
      fired_at: null,
      completed_at: null,
      created_at: now,
      updated_at: now,
    };
    sc.reminders.push(row);
    return { status: 201, body: remView(row) };
  });
  sc.on('PATCH', '/v1/reminders/([^/]+)', (req) => {
    if (!sc.remindersOn) return remOff;
    const row = remOwn(req);
    if (!row) return remMissing;
    const b = req.body || {};
    if (Object.keys(b).some((k) => !['text', 'due_at', 'state'].includes(k))) return { status: 400, body: { error: 'bad JSON body' } };
    const now = iso(sc.now());
    if (b.text !== undefined) row.text = String(b.text).trim();
    if (b.state === 'done') {
      row.state = 'done';
      row.completed_at = now;
    } else if (b.due_at !== undefined) {
      const when = remDue(b.due_at);
      if (when.error) return when.error;
      Object.assign(row, { due_at: iso(when.t), state: 'pending', fired_at: null, completed_at: null });
    }
    row.updated_at = now;
    return remView(row);
  });
  sc.on('DELETE', '/v1/reminders/([^/]+)', (req) => {
    if (!sc.remindersOn) return remOff;
    const row = remOwn(req);
    if (!row) return remMissing;
    sc.reminders.splice(sc.reminders.indexOf(row), 1);
    return { status: 204 };
  });
  /** Play the reminder worker: due pending reminders fire. */
  sc.fireReminders = () => {
    for (const r of sc.reminders) {
      if (r.state !== 'pending' || Date.parse(r.due_at) > sc.now()) continue;
      r.state = 'due';
      r.fired_at = iso(sc.now());
    }
  };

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

  // Profiles (sidecar docs/API.md "Profiles"). `sc.profileNow()` is the
  // clock expired statuses are judged by.
  sc.profiles = new Map(); // lowercased account -> stored profile
  sc.profileNow = () => Date.now();
  let avatarSeq = 0;
  const emptyProfile = (account) => ({
    account,
    display_name: '',
    title: '',
    bio: '',
    timezone: '',
    avatar_id: null,
    status_emoji: '',
    status_text: '',
    status_expires_at: null,
  });
  const profileOf = (account) => {
    const key = String(account).toLowerCase();
    if (!sc.profiles.has(key)) sc.profiles.set(key, { ...emptyProfile(key), bytes: null });
    return sc.profiles.get(key);
  };
  const profileView = (account) => {
    const p = sc.profiles.get(String(account).toLowerCase());
    if (!p) return emptyProfile(account);
    if (p.status_expires_at && Date.parse(p.status_expires_at) <= sc.profileNow()) {
      p.status_emoji = '';
      p.status_text = '';
      p.status_expires_at = null;
    }
    const { bytes, ...rest } = p;
    return { ...rest, account };
  };
  sc.newAvatarId = () => (avatarSeq++).toString(16).padStart(32, 'a');
  /** Set fields of a profile directly. */
  sc.setProfile = (account, fields) => Object.assign(profileOf(account), fields);
  sc.on('GET', '/v1/profiles', () => ({ profiles: Object.keys(accounts).map(profileView) }));
  const onlyFields = (body, allowed) => body && typeof body === 'object' && Object.keys(body).every((k) => allowed.includes(k));
  sc.on('PUT', '/v1/profile', (req) => {
    if (!onlyFields(req.body, ['display_name', 'title', 'bio', 'timezone'])) return { status: 400, body: { error: 'unknown field' } };
    const p = profileOf(req.account);
    for (const [k, v] of Object.entries(req.body)) if (v !== null && v !== undefined) p[k] = String(v).trim();
    return profileView(req.account);
  });
  sc.on('PUT', '/v1/profile/status', (req) => {
    if (!onlyFields(req.body, ['emoji', 'text', 'expires_at'])) return { status: 400, body: { error: 'unknown field' } };
    const { emoji = '', text = '', expires_at: exp = null } = req.body;
    if (!emoji && !text) return { status: 400, body: { error: 'status needs an emoji or text' } };
    if (exp && !(Date.parse(exp) > sc.profileNow())) return { status: 400, body: { error: 'expires_at must be in the future' } };
    Object.assign(profileOf(req.account), { status_emoji: emoji || '', status_text: text || '', status_expires_at: exp ? new Date(Date.parse(exp)).toISOString() : null });
    return profileView(req.account);
  });
  sc.on('DELETE', '/v1/profile/status', (req) => {
    Object.assign(profileOf(req.account), { status_emoji: '', status_text: '', status_expires_at: null });
    return profileView(req.account);
  });
  sc.on('PUT', '/v1/profile/avatar', async (req) => {
    if (!(req.body instanceof FormData) || req.headers['content-type']) return { status: 415, body: { error: 'expected multipart/form-data' } };
    const file = req.body.get('avatar');
    if (!file || typeof file.arrayBuffer !== 'function') return { status: 400, body: { error: 'missing avatar field' } };
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!bytes.length) return { status: 400, body: { error: 'empty image' } };
    if (bytes.length > 2 * 1024 * 1024) return { status: 413, body: { error: 'avatar too large' } };
    const mime = sc.detectImage(bytes);
    if (!mime || mime === 'image/gif') return { status: 415, body: { error: 'avatar must be PNG, JPEG, or WebP' } };
    Object.assign(profileOf(req.account), { avatar_id: sc.newAvatarId(), bytes, mime });
    return profileView(req.account);
  });
  sc.on('DELETE', '/v1/profile/avatar', (req) => {
    Object.assign(profileOf(req.account), { avatar_id: null, bytes: null });
    return profileView(req.account);
  });
  sc.on('GET', '/v1/profiles/([^/]+)/avatar', (req) => {
    const p = sc.profiles.get(req.params[0].toLowerCase());
    return p && p.bytes ? { status: 200, body: new Blob([p.bytes], { type: p.mime }) } : { status: 404, body: { error: 'not found' } };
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

  // User groups (sidecar docs/API.md "User groups"). `groupAdmins` may PUT/DELETE.
  /** Stored groups: {handle, description, members, source}. */
  sc.groups = [];
  sc.groupAdmins = [];
  sc.broadcastConfirmThreshold = 20;
  const reserved = ['channel', 'everyone', 'here'];
  sc.on('GET', '/v1/groups', (req) => ({
    groups: [...sc.groups].sort((a, b) => a.handle.localeCompare(b.handle)),
    can_manage: sc.groupAdmins.includes(req.account),
    broadcast_words: reserved,
    broadcast_confirm_threshold: sc.broadcastConfirmThreshold,
  }));
  sc.on('PUT', '/v1/groups/([^/]+)', (req) => {
    if (!sc.groupAdmins.includes(req.account)) return { status: 403, body: { error: 'only group admins can change groups' } };
    const handle = lc(req.params[0]);
    if (!/^[a-z0-9_-]{1,32}$/.test(handle) || reserved.includes(handle)) return { status: 400, body: { error: 'bad group handle' } };
    const b = req.body || {};
    if (!Array.isArray(b.members)) return { status: 400, body: { error: 'bad JSON body' } };
    const g = { handle, description: b.description || '', members: [...new Set(b.members.map(lc))].sort(), source: 'api' };
    const at = sc.groups.findIndex((x) => x.handle === handle);
    if (at >= 0) sc.groups[at] = g;
    else sc.groups.push(g);
    return { status: at >= 0 ? 200 : 201, body: g };
  });
  sc.on('DELETE', '/v1/groups/([^/]+)', (req) => {
    if (!sc.groupAdmins.includes(req.account)) return { status: 403, body: { error: 'only group admins can change groups' } };
    const at = sc.groups.findIndex((x) => x.handle === lc(req.params[0]));
    if (at < 0) return { status: 404, body: { error: 'not found' } };
    sc.groups.splice(at, 1);
    return { status: 204 };
  });

  // Mutes and do-not-disturb (sidecar docs/API.md "Mutes and do-not-disturb").
  // Keyed by the bearer's account: nobody reads or changes another's rows.
  /** Stored mutes: {account, conv, mute_mentions, created}. */
  sc.mutes = [];
  /** Notification preferences by account. */
  sc.prefs = new Map();
  /** "Now" for dnd_active (tests pin it); defaults to the real clock. */
  sc.now = () => Date.now();
  const prefsOf = (account) => ({
    dnd_until: null,
    quiet_start: null,
    quiet_end: null,
    quiet_tz: null,
    desktop_mode: 'all',
    notify_level: 'mentions',
    notify_threads: true,
    keywords: [],
    ...(sc.prefs.get(account) || {}),
  });
  const dndOf = (p) => Boolean(p.dnd_until && Date.parse(p.dnd_until) > sc.now());
  const prefsView = (account) => {
    const p = prefsOf(account);
    return { ...p, dnd_active: dndOf(p), quiet_active: false };
  };
  const muteConv = (c) => typeof c === 'string' && /^[#@][^\s,]+$/.test(c) && c.length >= 2;
  sc.on('GET', '/v1/people', (req) => ({
    people: Object.keys(accounts),
    dnd_active: dndOf(prefsOf(req.account)),
    paused: Object.keys(accounts).filter((a) => dndOf(prefsOf(a))),
  }));
  // Notify levels (sidecar docs/API.md "Notify levels"). `levelsOff` acts
  // like an older sidecar (404).
  sc.levelsOff = false;
  /** Stored levels: {account, conv, level}. */
  sc.levels = [];
  const levelsOff = { status: 404, body: { error: 'not found' } };
  sc.on('GET', '/v1/notify-levels', (req) => {
    if (sc.levelsOff) return levelsOff;
    return { levels: sc.levels.filter((l) => l.account === req.account).map(({ conv, level }) => ({ conv, level })) };
  });
  sc.on('PUT', '/v1/notify-levels/([^/]+)', (req) => {
    if (sc.levelsOff) return levelsOff;
    const conv = lc(req.params[0]);
    if (!conv.startsWith('#') || !muteConv(conv)) return { status: 400, body: { error: 'levels are for channels and group DMs' } };
    const level = req.body?.level;
    if (level !== 'all' && level !== 'mentions') return { status: 400, body: { error: 'level must be "all" or "mentions"' } };
    let l = sc.levels.find((x) => x.account === req.account && x.conv === conv);
    if (!l) {
      l = { account: req.account, conv, level };
      sc.levels.push(l);
    }
    l.level = level;
    return { conv, level };
  });
  sc.on('DELETE', '/v1/notify-levels/([^/]+)', (req) => {
    if (sc.levelsOff) return levelsOff;
    const conv = lc(req.params[0]);
    sc.levels = sc.levels.filter((x) => !(x.account === req.account && x.conv === conv));
    return { status: 204 };
  });
  // Following threads (sidecar docs/API.md "Following threads").
  /** Explicit follow choices: {account, root, following}. `followOff`: an older sidecar. */
  sc.follows = [];
  sc.followOff = false;
  /** Roots followed by default per account, for GET /v1/threads/following. */
  sc.defaultFollows = new Map();
  const followView = (account, root) => {
    const t = sc.threadList.find((x) => x.root.msgid === root);
    const f = sc.follows.find((x) => x.account === account && x.root === root);
    const base = t ? JSON.parse(JSON.stringify(t)) : { conv: '#general', root: { msgid: root }, reply_count: 0, latest_replies: [], participants: [], unread_count: 0, last_read: null };
    return { ...base, following: f ? f.following : true };
  };
  const setFollow = (req, following) => {
    if (sc.followOff) return { status: 404, body: { error: 'not found' } };
    const root = req.params[0];
    let f = sc.follows.find((x) => x.account === req.account && x.root === root);
    if (!f) {
      f = { account: req.account, root, following };
      sc.follows.push(f);
    }
    f.following = following;
    const t = sc.threadList.find((x) => x.root.msgid === root);
    if (t && following) t.unread_count = 0;
    return followView(req.account, root);
  };
  sc.on('PUT', '/v1/threads/([^/]+)/follow', (req) => setFollow(req, true));
  sc.on('DELETE', '/v1/threads/([^/]+)/follow', (req) => setFollow(req, false));
  sc.on('GET', '/v1/threads/following', (req) => {
    if (sc.followOff) return { status: 404, body: { error: 'not found' } };
    const mine = sc.follows.filter((x) => x.account === req.account);
    const roots = new Set(sc.defaultFollows.get(req.account) || []);
    for (const f of mine) {
      if (f.following) roots.add(f.root);
      else roots.delete(f.root);
    }
    return { roots: [...roots], unfollowed: mine.filter((f) => !f.following).map((f) => f.root), has_more: false };
  });
  sc.on('GET', '/v1/mutes', (req) => ({
    mutes: sc.mutes.filter((m) => m.account === req.account).map(({ account, ...m }) => ({ ...m })),
  }));
  sc.on('PUT', '/v1/mutes/([^/]+)', (req) => {
    const conv = lc(req.params[0]);
    if (!muteConv(conv)) return { status: 400, body: { error: 'bad conv (use #channel or @peer)' } };
    const b = req.body || {};
    if ('mute_mentions' in b && typeof b.mute_mentions !== 'boolean') return { status: 400, body: { error: 'bad JSON body' } };
    let m = sc.mutes.find((x) => x.account === req.account && x.conv === conv);
    if (!m) {
      m = { account: req.account, conv, mute_mentions: false, created: '2026-12-29T10:00:00.000Z' };
      sc.mutes.push(m);
    }
    m.mute_mentions = Boolean(b.mute_mentions);
    const { account, ...view } = m;
    return view;
  });
  sc.on('DELETE', '/v1/mutes/([^/]+)', (req) => {
    const conv = lc(req.params[0]);
    sc.mutes = sc.mutes.filter((x) => !(x.account === req.account && x.conv === conv));
    return { status: 204 };
  });
  // Link previews (sidecar docs/API.md "Link previews"): the per-account
  // setting, author-only removal, and bearer-only preview images.
  /** "Show link previews" by account (default on); `previewsAvailable` is the server switch. */
  sc.previewPrefs = new Map();
  sc.previewsAvailable = true;
  /** Message authors for DELETE /v1/messages/{msgid}/previews (msgid -> account). */
  sc.previewAuthors = new Map();
  sc.on('GET', '/v1/preferences/link-previews', (req) => ({
    enabled: sc.previewPrefs.get(req.account) ?? true,
    available: sc.previewsAvailable,
  }));
  sc.on('PUT', '/v1/preferences/link-previews', (req) => {
    const b = req.body || {};
    if (typeof b.enabled !== 'boolean' || Object.keys(b).length !== 1) return { status: 400, body: { error: 'bad JSON body' } };
    sc.previewPrefs.set(req.account, b.enabled);
    return { enabled: b.enabled, available: sc.previewsAvailable };
  });
  sc.on('DELETE', '/v1/messages/([^/]+)/previews', (req) => {
    const author = sc.previewAuthors.get(req.params[0]);
    if (!author) return { status: 404, body: { error: 'not found' } };
    if (author !== req.account) return { status: 403, body: { error: 'only the author can remove link previews' } };
    return { status: 204 };
  });
  sc.on('GET', '/v1/previews/images/([0-9a-f]{32})', (req) => ({ id: req.params[0], type: 'image/png' }));
  // Custom sidebar sections (sidecar docs/API.md "Sidebar sections"): the
  // caller's whole ordered list, replaced by each PUT.
  /** Stored sections by account: [{id, name, collapsed, convs}]. */
  sc.sections = new Map();
  const sectionsOf = (account) => ({ sections: structuredClone(sc.sections.get(account) || []) });
  sc.on('GET', '/v1/sidebar/sections', (req) => sectionsOf(req.account));
  sc.on('PUT', '/v1/sidebar/sections', (req) => {
    const list = req.body?.sections;
    const bad = (error) => ({ status: 400, body: { error } });
    if (!Array.isArray(list)) return bad('body must be {"sections": [...]}');
    if (list.length > 30) return bad('too many sections (at most 30)');
    const ids = new Set();
    const names = new Set();
    const convs = new Set();
    const out = [];
    for (const x of list) {
      if (!x || typeof x !== 'object' || !/^[A-Za-z0-9_-]{1,64}$/.test(String(x.id))) return bad('section id must be 1-64 of A-Z, a-z, 0-9, _ and -');
      if (ids.has(x.id)) return bad('section ids must be unique');
      const name = typeof x.name === 'string' ? x.name.trim() : '';
      if (!name || [...name].length > 60) return bad('section name must be 1-60 characters');
      if (names.has(name.toLowerCase())) return bad('section names must be unique');
      if (x.collapsed != null && typeof x.collapsed !== 'boolean') return bad('collapsed must be true or false');
      const cs = x.convs ?? [];
      if (!Array.isArray(cs)) return bad('convs must be an array');
      if (cs.length > 200) return bad('too many conversations in a section (at most 200)');
      for (const c of cs) {
        if (!muteConv(c)) return bad('bad conv (use #channel or @peer)');
        if (convs.has(lc(c))) return bad('a conversation can be in only one section');
        convs.add(lc(c));
      }
      ids.add(x.id);
      names.add(name.toLowerCase());
      out.push({ id: x.id, name, collapsed: Boolean(x.collapsed), convs: cs.map(lc) });
    }
    sc.sections.set(req.account, out);
    return sectionsOf(req.account);
  });
  sc.on('GET', '/v1/preferences/notifications', (req) => prefsView(req.account));
  sc.on('PUT', '/v1/preferences/notifications', (req) => {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return { status: 400, body: { error: 'body must be a JSON object' } };
    const known = ['dnd_until', 'quiet_start', 'quiet_end', 'quiet_tz', 'desktop_mode', 'notify_level', 'notify_threads', 'keywords'];
    if (Object.keys(b).some((k) => !known.includes(k))) return { status: 400, body: { error: 'unknown preference' } };
    const next = { ...prefsOf(req.account) };
    for (const [k, v] of Object.entries(b)) next[k] = v === '' ? null : v;
    if (next.notify_level == null) next.notify_level = 'mentions';
    if (next.notify_level !== 'all' && next.notify_level !== 'mentions') return { status: 400, body: { error: 'bad notify_level' } };
    if (next.notify_threads == null) next.notify_threads = true;
    if (typeof next.notify_threads !== 'boolean') return { status: 400, body: { error: 'notify_threads must be true or false' } };
    if (next.keywords == null) next.keywords = [];
    if (!Array.isArray(next.keywords) || next.keywords.length > 20) return { status: 400, body: { error: 'at most 20 keywords' } };
    if (next.dnd_until) {
      const at = Date.parse(next.dnd_until);
      if (!Number.isFinite(at)) return { status: 400, body: { error: 'dnd_until must be an RFC 3339 time' } };
      next.dnd_until = new Date(at).toISOString();
    }
    if (!next.desktop_mode) next.desktop_mode = 'all';
    if (Boolean(next.quiet_start) !== Boolean(next.quiet_end)) return { status: 400, body: { error: 'set both quiet_start and quiet_end, or neither' } };
    sc.prefs.set(req.account, next);
    return prefsView(req.account);
  });
  // Bookmarks (sidecar docs/API.md "Bookmarks"). Channels are readable when
  // in `sc.channels`; `sc.bookmarkOps` holds "#channel account" operator pairs.
  /** Stored bookmarks: {id, key, title, url, added_by, created_at}. */
  sc.bookmarks = [];
  sc.bookmarkOps = new Set();
  let bookmarkSeq = 0;
  const bmMissing = { status: 404, body: { error: 'not found' } };
  // A conv label as a storage key for `account` ('#chan', or 'd:a,b' for a DM), or null.
  const bmKey = (label, account) => {
    if (!muteConv(label)) return null;
    if (label.startsWith('#')) return lc(label);
    return `d:${[lc(account), lc(label.slice(1))].sort().join(',')}`;
  };
  const bmVisible = (key, account) =>
    key.startsWith('#') ? sc.channels.map(lc).includes(key) : key.slice(2).split(',').includes(lc(account));
  const bmView = (b, account) => {
    const conv = b.key.startsWith('#') ? b.key : `@${b.key.slice(2).split(',').find((x) => x !== lc(account)) || lc(account)}`;
    const op = b.key.startsWith('#') && sc.bookmarkOps.has(`${b.key} ${lc(account)}`);
    return { id: b.id, conv, title: b.title, url: b.url, added_by: b.added_by, created_at: b.created_at, can_delete: op || lc(b.added_by) === lc(account) };
  };
  sc.on('GET', '/v1/bookmarks', (req) => {
    const key = bmKey(req.query.get('conv'), req.account);
    if (!key) return { status: 400, body: { error: 'bad conv (use #channel or @peer)' } };
    if (!bmVisible(key, req.account)) return bmMissing;
    const list = sc.bookmarks.filter((b) => b.key === key).map((b) => bmView(b, req.account));
    return { conv: key.startsWith('#') ? key : `@${lc(req.query.get('conv').slice(1))}`, bookmarks: list };
  });
  sc.on('POST', '/v1/bookmarks', (req) => {
    const key = bmKey(req.body?.conv, req.account);
    if (!key) return { status: 400, body: { error: 'bad conv (use #channel or @peer)' } };
    const title = String(req.body?.title ?? '').trim();
    if (!title || [...title].length > 120) return { status: 400, body: { error: 'title must be 1-120 characters without control characters' } };
    const url = String(req.body?.url ?? '').trim();
    if (!/^https?:\/\/[^\s/?#@]+/i.test(url) || url.length > 2048) return { status: 400, body: { error: 'url must be an http or https link with a host' } };
    if (!bmVisible(key, req.account)) return bmMissing;
    if (sc.bookmarks.filter((b) => b.key === key).length >= 50) return { status: 409, body: { error: 'too many bookmarks in this conversation' } };
    bookmarkSeq += 1;
    const b = { id: bookmarkSeq, key, title, url, added_by: req.account, created_at: '2026-12-28T12:00:00.000Z' };
    sc.bookmarks.push(b);
    return { status: 201, body: bmView(b, req.account) };
  });
  sc.on('DELETE', '/v1/bookmarks/([^/]+)', (req) => {
    const b = sc.bookmarks.find((x) => String(x.id) === req.params[0]);
    if (!b || !bmVisible(b.key, req.account)) return bmMissing;
    if (!bmView(b, req.account).can_delete) {
      return { status: 403, body: { error: 'only whoever added a bookmark or a channel operator can remove it' } };
    }
    sc.bookmarks = sc.bookmarks.filter((x) => x !== b);
    return { status: 204 };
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

/** A GET /v1/threads item for `root` with `replies` (sidecar message objects). */
export function threadItem(conv, root, replies = [], { unread = 0, participants = null } = {}) {
  return {
    conv,
    root: { ...root, reply_count: replies.length },
    reply_count: replies.length,
    latest_replies: replies.slice(-3).map((r) => ({ ...r, reply_to: root.msgid })),
    participants: participants || [...new Set([root.account, ...replies.map((r) => r.account)])],
    unread_count: unread,
    last_read: null,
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
