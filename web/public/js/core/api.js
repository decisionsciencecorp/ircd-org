// HTTP client for the history sidecar (ircd-history, docs/API.md), reached
// through the gateway at config.apiUrl ("/api").
//
// The bearer token and the credentials used to get it live only in this
// closure: never in state, storage, or URLs. On a 401 the client signs in
// again once with the in-memory credentials and repeats the request.
//
// Injected: fetch, and setTimeout (for retry delays), so tests are
// deterministic.

export class ApiError extends Error {
  constructor(status, message, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

/** Sidecar limit on msgids per channel tags request. */
export const TAGS_CHUNK = 100;
/** Retry delays for reads that race the sidecar's ingest of the event log. */
export const INGEST_RETRY_MS = Object.freeze([150, 300, 600, 1200, 2400]);

// File ids and push subscription ids: 32 lowercase hex characters.
const FILE_ID_RE = /^[0-9a-f]{32}$/;
const PUSH_ID_RE = FILE_ID_RE;
// Custom emoji names (sidecar docs/API.md, "Custom emoji").
const EMOJI_NAME_RE = /^[a-z0-9_-]{2,32}$/;

const seg = (s) => encodeURIComponent(String(s));

/** Split a list into chunks of at most `n`. */
export function chunks(list, n) {
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

/** Readable text for a failed request. */
export function errorText(e) {
  if (!e) return 'Something went wrong.';
  if (e.status === 0) return 'The history service could not be reached.';
  if (e.status === 413) return 'That file is too large to upload.';
  if (e.status === 415) return e.message || 'That file type is not supported.';
  if (e.status === 429) return 'Too many sign-in attempts. Try again in a minute.';
  if (e.status >= 500) return 'The history service had a problem. Try again in a moment.';
  return e.message || `Request failed (${e.status}).`;
}

export function createApi({
  baseUrl = '/api',
  fetch: doFetch = globalThis.fetch?.bind(globalThis),
  setTimeout: setT = globalThis.setTimeout?.bind(globalThis),
} = {}) {
  const base = String(baseUrl).replace(/\/+$/, '');
  let creds = null; // {account, password}
  let token = null;
  let account = null;
  let loginPromise = null;
  let generation = 0; // bumps on clear(): late logins from an old session are dropped

  const sleep = (ms) => new Promise((resolve) => setT(resolve, ms));

  function url(path, query) {
    let u = base + path;
    if (query) {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
      }
      const qs = q.toString();
      if (qs) u += `?${qs}`;
    }
    return u;
  }

  async function send(method, path, { query, json, body, form, auth = true, as = 'json', keepalive = false, bearer = null } = {}) {
    const headers = {};
    const t = bearer || token;
    if (auth && t) headers.authorization = `Bearer ${t}`;
    let payload;
    if (json !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(json);
    } else if (body !== undefined) {
      headers['content-type'] = 'application/octet-stream';
      payload = body;
    } else if (form !== undefined) {
      // fetch sets multipart/form-data with its boundary.
      payload = form;
    }
    let res;
    try {
      res = await doFetch(url(path, query), {
        method,
        headers,
        body: payload,
        credentials: 'same-origin',
        cache: 'no-store',
        keepalive,
      });
    } catch (e) {
      throw new ApiError(0, 'network error', null);
    }
    if (res.ok && as === 'blob') return { status: res.status, data: await res.blob() };
    let data = null;
    if (res.status !== 204) {
      try {
        data = await res.json();
      } catch {
        data = null;
      }
    }
    return { status: res.status, ok: res.ok, data };
  }

  async function doLogin() {
    if (!creds) throw new ApiError(401, 'not signed in');
    const gen = generation;
    const res = await send('POST', '/v1/session', {
      json: { account: creds.account, password: creds.password },
      auth: false,
    });
    if (gen !== generation) throw new ApiError(401, 'signed out');
    if (!res.ok || !res.data || typeof res.data.token !== 'string') {
      throw new ApiError(res.status, res.data?.error || 'sign-in failed', res.data);
    }
    token = res.data.token;
    account = res.data.account || creds.account;
    return { account, expiresIn: res.data.expires_in };
  }

  /** Sign in (shared by concurrent callers). */
  function login() {
    if (!loginPromise) {
      loginPromise = doLogin().finally(() => {
        loginPromise = null;
      });
    }
    return loginPromise;
  }

  async function request(method, path, opts = {}) {
    if (!token) await login();
    const sent = token;
    let res = await send(method, path, opts);
    if (res.status === 401 && creds) {
      // Expired or revoked (a sidecar restart): sign in again once.
      if (token === sent) token = null;
      if (!token) await login(); // shared with concurrent callers
      res = await send(method, path, opts);
    }
    if (res.ok === false) {
      throw new ApiError(res.status, res.data?.error || `HTTP ${res.status}`, res.data);
    }
    return res.data;
  }

  /**
   * Run `fn` again after a short delay while it fails with one of `statuses`
   * (the sidecar has not ingested a just-sent message or join yet).
   */
  async function retrying(fn, { statuses = [403, 404], delays = INGEST_RETRY_MS } = {}) {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof ApiError) || !statuses.includes(e.status) || i >= delays.length) throw e;
        await sleep(delays[i]);
      }
    }
  }

  const get = (path, query) => request('GET', path, { query });

  function pushUnsubscribeWith(call, id) {
    if (!PUSH_ID_RE.test(String(id))) return Promise.reject(new ApiError(400, 'bad subscription id'));
    return call('DELETE', `/v1/push/subscribe/${id}`);
  }

  /**
   * The few calls sign-out cleanup needs, bound to an already-forgotten
   * token `t`: no re-login, and nothing leaks into a newer session.
   */
  function boundTo(t) {
    const call = async (method, path) => {
      const res = await send(method, path, { bearer: t });
      if (res.ok === false) throw new ApiError(res.status, res.data?.error || `HTTP ${res.status}`, res.data);
      return res.data;
    };
    return {
      pushSubscriptions: () => call('GET', '/v1/push/subscriptions'),
      pushUnsubscribe: (id) => pushUnsubscribeWith(call, id),
    };
  }

  return {
    ApiError,
    retrying,
    sleep,

    setCredentials(acct, password) {
      creds = { account: String(acct), password: String(password) };
    },
    hasToken: () => token !== null,
    get account() {
      return account;
    },
    login,

    /** Forget the token and credentials (no network). */
    clear() {
      generation += 1;
      creds = null;
      token = null;
      account = null;
      loginPromise = null;
    },

    /**
     * Revoke the token (DELETE /v1/session) and forget everything. The token
     * is forgotten at once; `before(boundApi)` runs first with calls bound to
     * it (sign-out cleanup such as dropping the push subscription).
     */
    async logout({ keepalive = false, before = null } = {}) {
      const t = token;
      this.clear();
      if (!t) return;
      if (before) {
        try {
          await before(boundTo(t));
        } catch {
          // best effort: revoke the token regardless
        }
      }
      try {
        await doFetch(url('/v1/session'), {
          method: 'DELETE',
          headers: { authorization: `Bearer ${t}` },
          credentials: 'same-origin',
          keepalive,
        });
      } catch {
        // best effort: the token expires on its own
      }
    },

    // ---------------------------------------------------------------- reads
    dms: () => get('/v1/dms'),
    dmMessages: (peer, { before, limit } = {}) => get(`/v1/dms/${seg(peer)}/messages`, { before, limit }),
    people: () => get('/v1/people'),
    channels: () => get('/v1/channels'),
    thread: (msgid, { limit } = {}) => get(`/v1/threads/${seg(msgid)}`, { limit }),
    messages: (conv, { before, limit, topLevel } = {}) =>
      get('/v1/messages', { conv, before, limit, top_level: topLevel ? 1 : undefined }),
    context: (msgid, { limit } = {}) => get(`/v1/messages/${seg(msgid)}/context`, { limit }),

    /** Tag info for msgids, in chunks of TAGS_CHUNK. Returns the merged entries. */
    async channelTags(channel, msgids) {
      const ids = [...new Set((msgids || []).filter(Boolean))];
      const out = [];
      for (const part of chunks(ids, TAGS_CHUNK)) {
        const data = await get(`/v1/channels/${seg(channel)}/tags`, { msgids: part.join(',') });
        out.push(...(data?.messages || []));
      }
      return out;
    },

    // ---------------------------------------------------------------- unread
    unread: () => get('/v1/unread'),
    read: (conv, msgid) => request('POST', '/v1/read', { json: msgid ? { conv, msgid } : { conv } }),
    markUnread: (conv, msgid) => request('POST', '/v1/unread', { json: { conv, msgid } }),
    activity: ({ before, limit } = {}) => get('/v1/activity', { before, limit }),
    activityRead: () => request('POST', '/v1/activity/read'),

    // ---------------------------------------------------------------- search
    search: (q, { limit, offset } = {}) => get('/v1/search', { q, limit, offset }),

    // ---------------------------------------------------------------- files
    upload: (conv, name, data) => request('POST', '/v1/files', { query: { conv, name }, body: data }),
    files: (conv, { limit } = {}) => get('/v1/files', { conv, limit }),
    deleteFile(id) {
      if (!FILE_ID_RE.test(String(id))) return Promise.reject(new ApiError(400, 'bad file id'));
      return request('DELETE', `/v1/files/${id}`);
    },
    /** The file bytes as a Blob (fetched with the bearer token, never via URL). */
    fileBlob(id) {
      if (!FILE_ID_RE.test(String(id))) return Promise.reject(new ApiError(400, 'bad file id'));
      return request('GET', `/v1/files/${id}`, { as: 'blob' });
    },

    // ---------------------------------------------------------------- custom emoji
    /** {emoji: [{name, mime, size, uploader, ts, url}]} */
    emojiList: () => get('/v1/emoji'),
    /** Upload `file` (a Blob) as `:name:`; multipart `name` + `image`. */
    uploadEmoji(name, file, { FormData: FD = globalThis.FormData } = {}) {
      if (!EMOJI_NAME_RE.test(String(name))) return Promise.reject(new ApiError(400, 'Emoji names use 2-32 of a-z, 0-9, _ and -.'));
      const form = new FD();
      form.append('name', String(name));
      form.append('image', file, String(file?.name || 'emoji'));
      return request('POST', '/v1/emoji', { form });
    },
    deleteEmoji(name) {
      if (!EMOJI_NAME_RE.test(String(name))) return Promise.reject(new ApiError(400, 'bad emoji name'));
      return request('DELETE', `/v1/emoji/${name}`);
    },
    /** The emoji image as a Blob (fetched with the bearer token, never via URL). */
    emojiImage(name) {
      if (!EMOJI_NAME_RE.test(String(name))) return Promise.reject(new ApiError(400, 'bad emoji name'));
      return request('GET', `/v1/emoji/${name}/image`, { as: 'blob' });
    },

    // ---------------------------------------------------------------- pins and saves
    pin: (msgid) => request('PUT', `/v1/pins/${seg(msgid)}`),
    unpin: (msgid) => request('DELETE', `/v1/pins/${seg(msgid)}`),
    pins: (conv) => get('/v1/pins', { conv }),
    save: (msgid, done) =>
      request('PUT', `/v1/saves/${seg(msgid)}`, done === undefined ? {} : { json: { done: Boolean(done) } }),
    unsave: (msgid) => request('DELETE', `/v1/saves/${seg(msgid)}`),
    saves: ({ before, limit } = {}) => get('/v1/saves', { before, limit }),

    // ---------------------------------------------------------------- group DMs
    /** {group_dms: [...]}: the caller's visible group DMs. */
    groupDms: () => get('/v1/group-dms'),
    /** One group DM by channel name (`#gdm-...`). */
    groupDm: (conv) => get(`/v1/group-dms/${seg(conv)}`),
    /**
     * Create (201) or reuse (200, unnamed with the same members) a group DM.
     * `members` are the other accounts; the caller is always included.
     */
    createGroupDm(members, displayName) {
      const json = { members: [...(members || [])] };
      const name = String(displayName ?? '').trim();
      if (name) json.display_name = name;
      return request('POST', '/v1/group-dms', { json });
    },
    /** Rename; '' or null clears back to the participant list. */
    renameGroupDm: (conv, displayName) =>
      request('PATCH', `/v1/group-dms/${seg(conv)}`, {
        json: { display_name: displayName === null || displayName === undefined ? null : String(displayName).trim() },
      }),

    // ---------------------------------------------------------------- Web Push
    /** {public_key}; 404 when the sidecar has no [push]. */
    pushVapidKey: () => get('/v1/push/vapid-public-key'),
    /** Register this browser's PushSubscription. Returns {id, endpoint, label, created}. */
    pushSubscribe: ({ endpoint, p256dh, auth, label } = {}) =>
      request('POST', '/v1/push/subscribe', { json: { endpoint, p256dh, auth, label } }),
    pushUnsubscribe: (id) => pushUnsubscribeWith(request, id),
    pushSubscriptions: () => get('/v1/push/subscriptions'),
  };
}
