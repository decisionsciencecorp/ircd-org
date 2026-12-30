// HTTP client for the history sidecar (toight-sidecar, docs/API.md), reached
// through the gateway at config.apiUrl ("/api").
//
// The password is never written anywhere: it lives in this closure only
// until the sidecar answers the login.
//
// - Ticket mode (the sidecar has `session_secret_file`): the login response
//   carries an IRC session ticket. The password is dropped at once, and the
//   bearer token alone is saved (sessionStorage, or localStorage with "Stay
//   signed in") so a reload can resume: resume() trades the stored token for
//   a fresh IRC ticket (POST /v1/session/irc-ticket). Sign-out revokes the
//   token and clears storage.
// - Password mode (no secret on the sidecar, the v1 behavior): nothing is
//   stored; the credentials stay in memory so a 401 signs in again once.
//
// Injected: fetch, setTimeout (for retry delays), and the two Web Storage
// objects, so tests are deterministic.

/** Web Storage key holding {v, token, account} in ticket mode. Never a password. */
export const SESSION_KEY = 'toight.session';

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
const E2EE_DEVICE_RE = /^[A-Za-z0-9_-]{16}$/;
const E2EE_LINK_RE = FILE_ID_RE;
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
  sessionStorage: shortStore = null,
  localStorage: longStore = null,
} = {}) {
  const base = String(baseUrl).replace(/\/+$/, '');
  let creds = null; // {account, password, remember}: password mode, or until the login answers
  let token = null;
  let account = null;
  let ticketMode = false; // the sidecar mints IRC tickets; the token is stored for reloads
  let loginPromise = null;
  let generation = 0; // bumps on clear(): late logins from an old session are dropped
  let clientId = null; // X-Dsc-Client on writes, once the sidecar has the change feed
  let responseHook = null; // decrypts encrypted DM text in answers (core/e2ee-session.js)

  // ------------------------------------------------------------ stored session

  function storeGet(store) {
    try {
      const raw = store?.getItem(SESSION_KEY);
      if (!raw) return null;
      const v = JSON.parse(raw);
      if (!v || v.v !== 1 || typeof v.token !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(v.token)) return null;
      return { token: v.token, account: typeof v.account === 'string' ? v.account : null };
    } catch {
      return null;
    }
  }

  function storeRemove(store) {
    try {
      store?.removeItem(SESSION_KEY);
    } catch {
      // storage unavailable: nothing to remove
    }
  }

  /** Remove the stored session from both storages. */
  function forgetStored() {
    storeRemove(shortStore);
    storeRemove(longStore);
  }

  /** Save the bearer token (and account name) only; never the password. */
  function saveStored(remember) {
    const keep = remember ? longStore : shortStore;
    forgetStored();
    try {
      keep?.setItem(SESSION_KEY, JSON.stringify({ v: 1, token, account }));
    } catch {
      // storage full or blocked: this tab still works, a reload asks again
    }
  }

  /** Best-effort revoke of a token that is no longer ours. */
  function revoke(t, keepalive = false) {
    if (!t) return Promise.resolve();
    return Promise.resolve()
      .then(() =>
        doFetch(url('/v1/session'), {
          method: 'DELETE',
          headers: { authorization: `Bearer ${t}` },
          credentials: 'same-origin',
          keepalive,
        }),
      )
      .catch(() => {
        // best effort: the token expires on its own
      });
  }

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

  async function send(method, path, { query, json, body, form, auth = true, as = 'json', keepalive = false, bearer = null, signal } = {}) {
    const headers = {};
    const t = bearer || token;
    if (auth && t) headers.authorization = `Bearer ${t}`;
    // Names this tab on writes so its own change-feed poll skips the echo.
    if (auth && clientId && method !== 'GET') headers['x-dsc-client'] = clientId;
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
        ...(signal ? { signal } : {}),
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
    const sent = creds;
    const json = { account: sent.account, password: sent.password };
    if (sent.remember) json.remember = true;
    const res = await send('POST', '/v1/session', { json, auth: false });
    if (gen !== generation) throw new ApiError(401, 'signed out');
    if (!res.ok || !res.data || typeof res.data.token !== 'string') {
      throw new ApiError(res.status, res.data?.error || 'sign-in failed', res.data);
    }
    token = res.data.token;
    account = res.data.account || sent.account;
    const ticket = typeof res.data.irc_ticket === 'string' && res.data.irc_ticket ? res.data.irc_ticket : null;
    if (ticket) {
      // Ticket mode: the password is not needed again. Keep only the token.
      const old = storeGet(shortStore) || storeGet(longStore);
      ticketMode = true;
      creds = null;
      saveStored(sent.remember);
      if (old && old.token !== token) revoke(old.token); // an earlier stored session
    } else {
      ticketMode = false;
    }
    return { account, expiresIn: res.data.expires_in, ticket };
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
    } else if (res.status === 401 && ticketMode && token === sent) {
      // Ticket mode has no password to sign in again with: the stored
      // session is over.
      token = null;
      forgetStored();
    }
    if (res.ok === false) {
      throw new ApiError(res.status, res.data?.error || `HTTP ${res.status}`, res.data);
    }
    // Encrypted messages are decrypted here, once, for every caller; the
    // directory's own answers hold no messages.
    if (responseHook && res.data && typeof res.data === 'object' && !(opts.as === 'blob') && !path.startsWith('/v1/e2ee/')) {
      return responseHook(res.data, method, path);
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

    /**
     * Credentials for the next login, held in memory only. With `remember`
     * a ticket-mode token goes to localStorage instead of sessionStorage.
     */
    setCredentials(acct, password, { remember = false } = {}) {
      creds = { account: String(acct), password: String(password), remember: Boolean(remember) };
    },
    hasToken: () => token !== null,
    /** `fn(data, method, path)` → data (or a promise of it) for every JSON answer; null to stop. */
    setResponseHook(fn) {
      responseHook = typeof fn === 'function' ? fn : null;
    },
    /**
     * Send `id` as X-Dsc-Client on writes (null: stop). Only set once the
     * sidecar answered /v1/changes: an older one may not allow the header
     * cross-origin.
     */
    setClientId(id) {
      clientId = typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
    },
    get clientId() {
      return clientId;
    },
    /** True while a password is held in memory (password mode, or before the login answers). */
    hasPassword: () => creds !== null,
    get account() {
      return account;
    },
    /** The sidecar mints IRC tickets; the token is stored for reloads. */
    get ticketMode() {
      return ticketMode;
    },
    /** A token is saved in Web Storage (so a page hide must not revoke it). */
    get persistent() {
      return ticketMode && token !== null && Boolean(storeGet(shortStore) || storeGet(longStore));
    },
    login,

    /**
     * Resume a stored session after a reload: trade the stored token for a
     * fresh IRC ticket. Returns {account, ticket}, or null when there is no
     * usable stored session (it is then removed). Throws ApiError(0) when
     * the sidecar cannot be reached, keeping the stored token for later.
     */
    async resume() {
      const stored = storeGet(shortStore) || storeGet(longStore);
      if (!stored) {
        forgetStored(); // drop anything malformed
        return null;
      }
      const gen = generation;
      const res = await send('POST', '/v1/session/irc-ticket', { bearer: stored.token });
      if (gen !== generation) return null;
      const ticket = res.ok && typeof res.data?.ticket === 'string' ? res.data.ticket : null;
      if (!ticket) {
        if (res.status >= 500) throw new ApiError(res.status, res.data?.error || `HTTP ${res.status}`, res.data);
        forgetStored(); // revoked, expired, or tickets turned off
        return null;
      }
      creds = null;
      token = stored.token;
      account = res.data.account || stored.account;
      ticketMode = true;
      return { account, ticket };
    },

    /** A fresh IRC ticket for the current token (ticket mode). */
    async ircTicket() {
      const t = token;
      if (!t || !ticketMode) throw new ApiError(401, 'not signed in');
      const res = await send('POST', '/v1/session/irc-ticket', { bearer: t });
      if (res.ok && typeof res.data?.ticket === 'string' && res.data.ticket) return res.data.ticket;
      if ((res.status === 401 || res.status === 404) && token === t) {
        token = null;
        forgetStored();
      }
      throw new ApiError(res.status, res.data?.error || 'no ticket', res.data);
    },

    /** Forget the token and credentials (no network). The stored session is kept. */
    clear() {
      generation += 1;
      creds = null;
      token = null;
      account = null;
      ticketMode = false;
      loginPromise = null;
      clientId = null;
    },

    /** Remove the stored session (no network). */
    forgetStored,

    /**
     * Revoke the token (DELETE /v1/session) and forget everything. The token
     * is forgotten at once; `before(boundApi)` runs first with calls bound to
     * it (sign-out cleanup such as dropping the push subscription).
     */
    async logout({ keepalive = false, before = null } = {}) {
      const stored = storeGet(shortStore) || storeGet(longStore);
      const t = token || stored?.token || null;
      this.clear();
      forgetStored();
      if (!t) return;
      if (before) {
        try {
          await before(boundTo(t));
        } catch {
          // best effort: revoke the token regardless
        }
      }
      await revoke(t, keepalive);
      if (stored && stored.token !== t) await revoke(stored.token, keepalive);
    },

    // ---------------------------------------------------------------- reads
    dms: () => get('/v1/dms'),
    dmMessages: (peer, { before, limit } = {}) => get(`/v1/dms/${seg(peer)}/messages`, { before, limit }),
    people: () => get('/v1/people'),
    channels: () => get('/v1/channels'),
    /** {channels: [{name, archived, archived_at, archived_by, description, is_op}]}; 404 on an older sidecar. */
    channelDetails: () => get('/v1/channels/details'),
    /** Earlier names of the caller's channels: {renames: [{old, channel, renamed_at, renamed_by}]}. */
    channelRenames: () => get('/v1/channels/renames'),
    /** Set (or with '' clear) a channel's description; channel operators only. Returns the detail object. */
    putChannelMeta: (channel, description) =>
      request('PUT', `/v1/channels/${seg(channel)}/meta`, { json: { description: String(description ?? '') } }),
    /** {channel, members: [{account, is_op}]}: member accounts, online or not. */
    channelMembers: (channel) => get(`/v1/channels/${seg(channel)}/members`),
    thread: (msgid, { limit } = {}) => get(`/v1/threads/${seg(msgid)}`, { limit }),
    /** {threads: [{conv, root, reply_count, latest_replies, participants, unread_count, last_read}], has_more} */
    threads: ({ before, limit } = {}) => get('/v1/threads', { before, limit }),
    /** Mark a thread's replies read; returns the thread in the list shape. */
    threadRead: (msgid) => request('POST', `/v1/threads/${seg(msgid)}/read`),
    /** Follow the thread rooted at `msgid`; returns the thread in the list shape (`following: true`). */
    followThread: (msgid) => request('PUT', `/v1/threads/${seg(msgid)}/follow`, { json: {} }),
    /** Unfollow it (an explicit choice); same shape, `following: false`. */
    unfollowThread: (msgid) => request('DELETE', `/v1/threads/${seg(msgid)}/follow`),
    /** {roots: [msgid], unfollowed: [msgid], has_more}: the caller's follow state for live alerts. */
    threadFollowing: ({ limit } = {}) => get('/v1/threads/following', { limit }),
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

    /**
     * GET /v1/quotes: the forwarded-message quotes of `msgids`, resolved for
     * the caller ([{msgid, quoted}]). Unknown and invisible ids are omitted.
     */
    async quotes(msgids) {
      const ids = [...new Set((msgids || []).filter(Boolean))];
      const out = [];
      for (const part of chunks(ids, TAGS_CHUNK)) {
        const data = await get('/v1/quotes', { msgids: part.join(',') });
        out.push(...(data?.messages || []));
      }
      return out;
    },

    // ---------------------------------------------------------------- change feed
    /**
     * GET /v1/changes: {cursor, changes: [{topic, conv?}]} or {cursor, reset: true}.
     * Long polls up to `wait` seconds; `signal` aborts it (ApiError 0).
     */
    changes: ({ since, wait, client, signal } = {}) =>
      request('GET', '/v1/changes', { query: { since, wait, client }, signal }),

    // ---------------------------------------------------------------- unread
    unread: () => get('/v1/unread'),
    read: (conv, msgid) => request('POST', '/v1/read', { json: msgid ? { conv, msgid } : { conv } }),
    markUnread: (conv, msgid) => request('POST', '/v1/unread', { json: { conv, msgid } }),
    /** {conversations: [{...unread entry, messages, has_more}], unread, mentions}; muted ones left out unless `includeMuted`. */
    unreadsFeed: ({ includeMuted = false, limitPerConv } = {}) =>
      get('/v1/unreads/feed', { include_muted: includeMuted ? 1 : undefined, limit_per_conv: limitPerConv }),
    /** Mark every conversation and followed thread read: {conversations, threads}. */
    readAll: () => request('POST', '/v1/read/all'),
    activity: ({ before, limit } = {}) => get('/v1/activity', { before, limit }),
    activityRead: () => request('POST', '/v1/activity/read'),

    // ---------------------------------------------------------------- mute and do-not-disturb
    /** {mutes: [{conv, mute_mentions, created}]}: the caller's own mutes. */
    mutes: () => get('/v1/mutes'),
    /** Mute `conv`; `muteMentions` lets mentions still notify. Returns the mute. */
    mute: (conv, muteMentions = false) =>
      request('PUT', `/v1/mutes/${seg(conv)}`, { json: { mute_mentions: Boolean(muteMentions) } }),
    unmute: (conv) => request('DELETE', `/v1/mutes/${seg(conv)}`),
    /** {dnd_until, quiet_start, quiet_end, quiet_tz, desktop_mode, notify_level, notify_threads, keywords, dnd_active, quiet_active} */
    notificationPrefs: () => get('/v1/preferences/notifications'),
    /** Partial update: absent fields keep, null clears. Returns the full object. */
    putNotificationPrefs: (fields) => request('PUT', '/v1/preferences/notifications', { json: { ...(fields || {}) } }),
    /** {levels: [{conv, level}]}: the caller's per-conversation notify levels. */
    notifyLevels: () => get('/v1/notify-levels'),
    /** Set a channel's or group DM's level (`all` | `mentions`); returns {conv, level}. */
    putNotifyLevel: (conv, level) => request('PUT', `/v1/notify-levels/${seg(conv)}`, { json: { level } }),
    /** Remove the override (back to the default). */
    deleteNotifyLevel: (conv) => request('DELETE', `/v1/notify-levels/${seg(conv)}`),

    // ---------------------------------------------------------------- sidebar sections
    /** {sections: [{id, name, collapsed, convs}]}: the caller's own custom sections, in order. */
    sidebarSections: () => get('/v1/sidebar/sections'),
    /** Replace the caller's whole list; returns the stored list. */
    putSidebarSections: (body) => request('PUT', '/v1/sidebar/sections', { json: { sections: [...(body?.sections || [])] } }),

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

    // ---------------------------------------------------------------- bookmarks
    /** {conv, bookmarks: [{id, conv, title, url, added_by, created_at, can_delete}]}, oldest first. */
    bookmarks: (conv) => get('/v1/bookmarks', { conv }),
    /** Add a bookmark to `conv`; returns it (201). */
    addBookmark: ({ conv, title, url } = {}) =>
      request('POST', '/v1/bookmarks', { json: { conv, title: String(title ?? ''), url: String(url ?? '') } }),
    /** Remove a bookmark (204 → null): the adder, or a channel operator. */
    deleteBookmark(id) {
      if (!Number.isSafeInteger(id) || id <= 0) return Promise.reject(new ApiError(400, 'bad bookmark id'));
      return request('DELETE', `/v1/bookmarks/${id}`);
    },

    // ---------------------------------------------------------------- drafts and sent
    /** {drafts: [{conv, reply_to, text, updated_at}]}: the caller's own drafts only. */
    drafts: () => get('/v1/drafts'),
    /** Store a draft; '' (or whitespace) deletes it (204 → null). */
    putDraft: (conv, text, replyTo = null) =>
      request('PUT', '/v1/drafts', { json: replyTo ? { conv, reply_to: replyTo, text: String(text ?? '') } : { conv, text: String(text ?? '') } }),
    deleteDraft: (conv, replyTo = null) =>
      request('DELETE', '/v1/drafts', { query: replyTo ? { conv, reply_to: replyTo } : { conv } }),
    /** {sent: [{id, conv, message}], has_more}: the caller's own recent messages. */
    sent: ({ before, limit } = {}) => get('/v1/sent', { before, limit }),

    // ---------------------------------------------------------------- scheduled send
    /** {scheduled: [...], max_pending}: the caller's own rows; 404 when the sidecar has no irc_upstream. */
    scheduled: ({ status } = {}) => get('/v1/scheduled', { status }),
    /** Queue a message; `sendAt` is an RFC 3339 string. Returns the row (201). */
    schedule: ({ conv, text, sendAt, replyTo = null, broadcast = false } = {}) => {
      const json = { conv, text: String(text ?? ''), send_at: sendAt };
      if (replyTo) json.reply_to = replyTo;
      // A thread reply also sent to the conversation ("Also send to #channel").
      if (replyTo && broadcast) json.broadcast = true;
      return request('POST', '/v1/scheduled', { json });
    },
    /** Edit, reschedule, or send now: {text?, sendAt?, sendNow?}. Returns the row. */
    updateScheduled: (id, { text, sendAt, sendNow } = {}) => {
      const json = {};
      if (text !== undefined) json.text = String(text);
      if (sendAt !== undefined) json.send_at = sendAt;
      if (sendNow) json.send_now = true;
      return request('PATCH', `/v1/scheduled/${seg(id)}`, { json });
    },
    /** Cancel a pending row (returns it, now `canceled`) or remove a finished one (204 → null). */
    cancelScheduled: (id) => request('DELETE', `/v1/scheduled/${seg(id)}`),

    // ---------------------------------------------------------------- link previews
    /** {enabled, available}: the caller's "show link previews" setting; 404 from an older sidecar. */
    linkPreviewPrefs: () => get('/v1/preferences/link-previews'),
    putLinkPreviewPrefs: (enabled) => request('PUT', '/v1/preferences/link-previews', { json: { enabled: Boolean(enabled) } }),
    /** The author removes the link previews of their message (204 → null). */
    removePreviews: (msgid) => request('DELETE', `/v1/messages/${seg(msgid)}/previews`),
    /** A preview image as a Blob (fetched with the bearer token; the linked site is never contacted). */
    previewImage(id) {
      if (!FILE_ID_RE.test(String(id))) return Promise.reject(new ApiError(400, 'bad preview image id'));
      return request('GET', `/v1/previews/images/${id}`, { as: 'blob' });
    },

    // ---------------------------------------------------------------- reminders
    /** {reminders: [...], due_count, max_open}: the caller's own; 404 from an older sidecar. */
    reminders: ({ state } = {}) => get('/v1/reminders', { state }),
    /** New reminder: `text` and/or `msgid`, `dueAt` an RFC 3339 string. Returns it (201). */
    createReminder: ({ text = '', msgid = null, dueAt } = {}) => {
      const json = { text: String(text ?? ''), due_at: dueAt };
      if (msgid) json.msgid = msgid;
      return request('POST', '/v1/reminders', { json });
    },
    /** Complete ({done: true}), reschedule ({dueAt}), or change {text}. Returns it. */
    updateReminder: (id, { text, dueAt, done } = {}) => {
      const json = {};
      if (text !== undefined) json.text = String(text);
      if (dueAt !== undefined) json.due_at = dueAt;
      if (done) json.state = 'done';
      return request('PATCH', `/v1/reminders/${seg(id)}`, { json });
    },
    /** Delete a reminder (204 → null). */
    deleteReminder: (id) => request('DELETE', `/v1/reminders/${seg(id)}`),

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

    // ---------------------------------------------------------------- user groups
    /** {groups: [{handle, description, members, source, ...}], can_manage, broadcast_words, broadcast_confirm_threshold} */
    groups: () => get('/v1/groups'),
    /** Create (201) or replace (200) a group; group admins only. */
    putGroup: (handle, members, description = '') =>
      request('PUT', `/v1/groups/${seg(handle)}`, { json: { members: [...(members || [])].map(String), description: String(description ?? '') } }),
    deleteGroup: (handle) => request('DELETE', `/v1/groups/${seg(handle)}`),

    // ---------------------------------------------------------------- profiles
    /** {profiles: [profile, ...]}: every configured account; 404 on an older sidecar. */
    profiles: () => get('/v1/profiles'),
    /** The caller's own display_name / title / bio / timezone; returns the profile. */
    putProfile: (fields) => request('PUT', '/v1/profile', { json: { ...(fields || {}) } }),
    /** {emoji, text, expires_at}; returns the profile. */
    putStatus: ({ emoji = '', text = '', expires_at = null } = {}) =>
      request('PUT', '/v1/profile/status', { json: { emoji: String(emoji), text: String(text), expires_at } }),
    deleteStatus: () => request('DELETE', '/v1/profile/status'),
    /** Upload `file` (a Blob) as the caller's avatar; multipart field `avatar`. Returns the profile. */
    putAvatar(file, { FormData: FD = globalThis.FormData } = {}) {
      const form = new FD();
      form.append('avatar', file, String(file?.name || 'avatar'));
      return request('PUT', '/v1/profile/avatar', { form });
    },
    deleteAvatar: () => request('DELETE', '/v1/profile/avatar'),
    /** An avatar as a Blob (fetched with the bearer token, never via URL). */
    avatarBlob(account, avatarId) {
      if (!account || !FILE_ID_RE.test(String(avatarId))) return Promise.reject(new ApiError(400, 'bad avatar'));
      return request('GET', `/v1/profiles/${seg(account)}/avatar`, { query: { v: avatarId }, as: 'blob' });
    },

    // ---------------------------------------------------------------- Web Push
    /** {public_key}; 404 when the sidecar has no [push]. */
    pushVapidKey: () => get('/v1/push/vapid-public-key'),
    /** Register this browser's PushSubscription. Returns {id, endpoint, label, created}. */
    pushSubscribe: ({ endpoint, p256dh, auth, label } = {}) =>
      request('POST', '/v1/push/subscribe', { json: { endpoint, p256dh, auth, label } }),
    pushUnsubscribe: (id) => pushUnsubscribeWith(request, id),
    pushSubscriptions: () => get('/v1/push/subscriptions'),

    // ---------------------------------------------------------------- end-to-end encryption
    // All 404 when the sidecar has no [e2ee]. Only public keys, signatures
    // and opaque link blobs travel here; private keys never do.
    /** {account, account_key|null, generation, list_version, list_sig, devices, max_devices} */
    e2eeKeys: (account) => get(`/v1/e2ee/keys/${seg(account)}`),
    /** First key or (with `reset: true`) a new one; returns the keys. */
    e2eePutIdentity: (body) => request('PUT', '/v1/e2ee/identity', { json: body }),
    /** Add a signed device with the next list version; returns the keys. */
    e2eeAddDevice: (body) => request('POST', '/v1/e2ee/devices', { json: body }),
    e2eeRevoke(id, body) {
      if (!E2EE_DEVICE_RE.test(String(id))) return Promise.reject(new ApiError(400, 'bad device id'));
      return request('POST', `/v1/e2ee/devices/${id}/revoke`, { json: body });
    },
    /** A new device asks to be linked: {id, expires_in}. */
    e2eeCreateLink: (body) => request('POST', '/v1/e2ee/links', { json: body }),
    /** {links: [...]}: pending requests of the caller's account. */
    e2eeLinks: () => get('/v1/e2ee/links'),
    e2eeApproveLink(id, blob) {
      if (!E2EE_LINK_RE.test(String(id))) return Promise.reject(new ApiError(400, 'bad link id'));
      return request('POST', `/v1/e2ee/links/${id}/approve`, { json: { blob: String(blob) } });
    },
    /** {id, device_id, state: pending|approved, expires_in, blob?} */
    e2eeLink(id) {
      if (!E2EE_LINK_RE.test(String(id))) return Promise.reject(new ApiError(400, 'bad link id'));
      return get(`/v1/e2ee/links/${id}`);
    },
    /** {peer, enabled, by, msgid, ts}: a 1:1 DM's latest encryption line. */
    e2eeDmState: (peer) => get(`/v1/e2ee/dms/${seg(peer)}`),
  };
}
