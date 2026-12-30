// Instant updates: the sidecar change feed (GET /v1/changes, sidecar
// docs/API.md "Change feed").
//
// One long poll stays open while signed in (paused while the page is
// hidden). Each answer names what changed, as hints `{topic, conv?}`; the
// caller refetches only that data through the normal routes. Nothing here
// trusts a hint for data.
//
// - createChangeFeed: the poll loop. The cursor is taken (prime) before
//   the first data load so nothing changed meanwhile is missed. Errors back
//   off (CHANGES_RETRY_MS); an empty answer that came back early waits
//   CHANGES_MIN_GAP_MS so a proxy that ignores `wait` cannot make it spin;
//   a 404 (an older sidecar) stops it for this session and the caller keeps
//   its periodic refresh. `reset` (a restarted sidecar, a lost cursor)
//   asks the caller to refetch everything.
// - groupChanges: hints -> Map(topic -> Set of conv labels, or null for
//   "any conversation").
// - createRerunner: one refresh per topic at a time; hints that arrive
//   meanwhile run it once more afterwards (bursts coalesce, nothing is
//   left stale).
//
// No DOM. Injected: fetch(query) (api.changes), timers, now().

export const CHANGES_WAIT_S = 25;
export const CHANGES_RETRY_MS = Object.freeze([1_000, 2_000, 5_000, 15_000, 30_000]);
export const CHANGES_MIN_GAP_MS = 1_000;

/** Every topic the sidecar publishes, in its documentation order. */
export const TOPICS = Object.freeze([
  'profiles',
  'presence-dnd',
  'bookmarks',
  'pins',
  'channel-meta',
  'channel-rename',
  'group-dms',
  'groups',
  'emoji',
  'prefs',
  'mutes',
  'notify-levels',
  'follows',
  'drafts',
  'saves',
  'sections',
  'read',
  'scheduled',
  'reminders',
  'previews',
  'e2ee-keys',
  'e2ee-links',
]);
const KNOWN = new Set(TOPICS);

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** A random id for this tab (`client` / `X-Dsc-Client`), 16 of [a-z0-9]. */
export function newClientId(random = defaultRandom) {
  let s = '';
  for (let i = 0; i < 16; i++) s += ID_CHARS[Math.floor(random() * ID_CHARS.length) % ID_CHARS.length];
  return s;
}

function defaultRandom() {
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === 'function') return c.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
  return Math.random();
}

/**
 * Hints -> Map(topic -> Set of conv labels). A hint without `conv` makes
 * its value null ("whatever is open"). Unknown topics and malformed items
 * are dropped.
 */
export function groupChanges(list) {
  const out = new Map();
  for (const it of Array.isArray(list) ? list : []) {
    if (!it || typeof it.topic !== 'string' || !KNOWN.has(it.topic)) continue;
    const conv = typeof it.conv === 'string' && it.conv ? it.conv : null;
    if (!out.has(it.topic)) out.set(it.topic, conv === null ? null : new Set());
    const cur = out.get(it.topic);
    if (conv === null) out.set(it.topic, null);
    else if (cur) cur.add(conv);
  }
  return out;
}

/** Every topic with "any conversation": what a reset refetches. */
export function allChanges() {
  return new Map(TOPICS.map((t) => [t, null]));
}

/** Merge two runs' conv sets; null (any conversation) wins. */
export function mergeConvs(a, b) {
  if (a === undefined) return b;
  if (a === null || b === null) return null;
  return new Set([...a, ...b]);
}

/** Whether a conv set (null: any) names a conversation `key` (casefolded). */
export function touches(convs, key, keyOf) {
  if (convs === null || convs === undefined) return true;
  for (const label of convs) if (keyOf(label) === key) return true;
  return false;
}

/**
 * Run `fn(arg)` one at a time. A call while it runs queues one more run
 * (args merged with `merge`) and returns the running promise. Errors go to
 * onError; the returned promise never rejects.
 */
export function createRerunner(fn, { merge = mergeConvs, onError = null } = {}) {
  let active = null;
  let queued = false;
  let queuedArg;

  async function loop(arg) {
    let next = arg;
    for (;;) {
      try {
        await fn(next);
      } catch (e) {
        if (onError) onError(e);
      }
      if (!queued) return;
      queued = false;
      next = queuedArg;
      queuedArg = undefined;
    }
  }

  return {
    run(arg) {
      if (active) {
        queuedArg = queued ? merge(queuedArg, arg) : arg;
        queued = true;
        return active;
      }
      active = loop(arg).finally(() => {
        active = null;
      });
      return active;
    },
    get busy() {
      return active !== null;
    },
  };
}

/**
 * The long poll. `fetch({since, wait, client, signal})` resolves to the
 * route's JSON or throws an error with `status` (0 for the network).
 */
export function createChangeFeed({
  fetch: fetchChanges,
  timers,
  now = () => Date.now(),
  onChanges,
  onReset,
  onUnsupported = () => {},
  log = () => {},
  clientId = null,
  wait = CHANGES_WAIT_S,
  retry = CHANGES_RETRY_MS,
  minGap = CHANGES_MIN_GAP_MS,
  AbortController: AC = globalThis.AbortController || null,
}) {
  let cursor = null;
  let gen = 0; // bumps on stop / pause / resume: late answers are dropped
  let running = false;
  let paused = false;
  let supported = true;
  let failures = 0;
  let timer = null;
  let controller = null;

  function clear() {
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
  }

  function abort() {
    const c = controller;
    controller = null;
    if (c) c.abort();
  }

  async function request(since, w) {
    const c = AC ? new AC() : null;
    controller = c;
    const q = { wait: w };
    if (since) q.since = since;
    if (clientId) q.client = clientId;
    if (c) q.signal = c.signal;
    try {
      return await fetchChanges(q);
    } finally {
      if (controller === c) controller = null;
    }
  }

  function unsupported() {
    supported = false;
    running = false;
    gen += 1;
    clear();
    abort();
    try {
      onUnsupported();
    } catch (e) {
      log('change feed callback failed', e);
    }
  }

  function schedule(ms) {
    clear();
    const g = gen;
    timer = timers.setTimeout(() => {
      timer = null;
      if (g === gen) poll();
    }, ms);
  }

  function backoff() {
    failures += 1;
    schedule(retry[Math.min(failures - 1, retry.length - 1)]);
  }

  function deliver(fn, arg) {
    try {
      fn(arg);
    } catch (e) {
      log('change feed callback failed', e);
    }
  }

  async function poll() {
    if (!running || paused || !supported) return;
    const g = gen;
    const started = now();
    const had = cursor;
    let data;
    try {
      data = await request(had, had ? wait : 0);
    } catch (e) {
      if (g !== gen) return;
      if (e && e.status === 404) {
        unsupported();
        return;
      }
      log('change feed failed', e && e.status);
      backoff();
      return;
    }
    if (g !== gen) return;
    if (!data || typeof data.cursor !== 'string' || !data.cursor) {
      log('change feed: unexpected answer');
      backoff();
      return;
    }
    failures = 0;
    cursor = data.cursor;
    let hinted = false;
    if (had !== null && data.reset) {
      hinted = true;
      deliver(onReset);
    } else if (had !== null) {
      const groups = groupChanges(data.changes);
      if (groups.size) {
        hinted = true;
        deliver(onChanges, groups);
      }
    }
    if (g !== gen) return; // a callback stopped or paused the feed
    schedule(!hinted && had !== null && now() - started < minGap ? minGap : 0);
  }

  return {
    /**
     * Take the current cursor before loading data. Resolves true when the
     * sidecar has the feed; never rejects. A running feed keeps its cursor.
     */
    async prime() {
      if (!supported) return false;
      if (running) return true;
      const g = gen;
      try {
        const data = await request(null, 0);
        if (g !== gen) return false;
        if (data && typeof data.cursor === 'string' && data.cursor) {
          cursor = data.cursor;
          return true;
        }
        return false;
      } catch (e) {
        if (g !== gen) return false;
        if (e && e.status === 404) unsupported();
        else log('change feed prime failed', e && e.status);
        return false;
      }
    },

    /** Keep one long poll open (no-op while running or after a 404). */
    start() {
      if (!supported || running) return;
      running = true;
      failures = 0;
      gen += 1;
      if (!paused) poll();
    },

    /** Sign-out: end the poll and forget the cursor; the next session may try again. */
    stop() {
      running = false;
      supported = true;
      gen += 1;
      clear();
      abort();
      cursor = null;
      failures = 0;
    },

    /** Hidden page: close the poll; visible again: resume from the same cursor. */
    setPaused(p) {
      const next = Boolean(p);
      if (next === paused) return;
      paused = next;
      gen += 1;
      clear();
      abort();
      if (!paused && running && supported) {
        failures = 0;
        poll();
      }
    },

    get running() {
      return running;
    },
    get paused() {
      return paused;
    },
    get supported() {
      return supported;
    },
    get cursor() {
      return cursor;
    },
    get clientId() {
      return clientId;
    },
  };
}
