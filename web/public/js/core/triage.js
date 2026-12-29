// Home triage views: Unreads (with the narrow-screen Catch Up step-through)
// and Threads. No DOM; ui/panels.js draws what this store holds and
// ui/app.js forwards clicks.
//
// - Unreads: GET /v1/unreads/feed, grouped by conversation (channel, DM,
//   group DM), newest group first. Muted conversations are left out (the
//   feed's default, and the client's own mute state on top). "Mark as read"
//   is POST /v1/read up to the newest message shown; "Mark all read" is
//   POST /v1/read/all. A sidecar without the feed (404) falls back to the
//   counts of GET /v1/unread, without messages; one without /v1/read/all
//   gets one POST /v1/read per group.
// - Threads: GET /v1/threads (followed threads, latest reply first) with
//   "Load more". Threads with unread replies get a dot; while the view is
//   open (and the tab visible) each one is marked read with
//   POST /v1/threads/{root}/read. The dot stays until the view is reloaded
//   so you can see what was new.
// - Live: features.js forwards each incoming message while a view is open.
//   New messages join their Unreads group at once; replies join their
//   thread. A reply to a thread the list does not have yet (or your own
//   inline reply) refetches the first page after REFETCH_MS, since the
//   sidecar ingests the event log with a small lag.
// - Follow / Unfollow (features.setFollowing): an unfollowed thread stays in
//   the list until the view reloads, marked `following: false`, so it can
//   be followed again; following marks its replies read.
//
// Messages are kept as messages.js objects (fromApiMessage), so the views
// render them with the same code as the timeline.

import { errorText } from './api.js';
import { fromApiMessage, parseConvLabel } from './meta.js';
import { makeMessage } from './messages.js';

export const FEED_LIMIT_PER_CONV = 50;
export const THREADS_PAGE = 20;
/** Replies shown under each root in the Threads view (the sidecar sends 3). */
export const THREAD_PREVIEW = 3;
/** Delays before refetching Threads after a live event the list cannot place. */
export const REFETCH_MS = Object.freeze([1200, 3500]);

export const TRIAGE_TEXT = Object.freeze({
  needsApi: 'That needs the history service, which is not available right now.',
  threadsOld: 'Threads need a newer version of the history service.',
  caughtUp: "You're all caught up",
  noThreads: 'No threads yet. Threads you start or reply to show up here.',
});

const toMsg = (m) => makeMessage(fromApiMessage(m));

/** A feed entry (GET /v1/unreads/feed or GET /v1/unread) -> an Unreads group. */
export function feedGroup(entry) {
  const p = parseConvLabel(entry?.conv);
  if (!p) return null;
  return {
    conv: entry.conv,
    key: `${p.type}:${p.key}`,
    unread: Number(entry.unread) || 0,
    mentions: Number(entry.mentions) || 0,
    lastRead: entry.last_read || null,
    hasMore: Boolean(entry.has_more),
    messages: (Array.isArray(entry.messages) ? entry.messages : []).filter((m) => m && m.msgid && !m.deleted).map(toMsg),
  };
}

/** A GET /v1/threads item -> a Threads entry. */
export function threadEntry(item) {
  const root = item?.root;
  if (!root || !root.msgid || !parseConvLabel(item.conv)) return null;
  return {
    conv: item.conv,
    root: toMsg(root),
    rootId: root.msgid,
    replies: (Array.isArray(item.latest_replies) ? item.latest_replies : []).filter((m) => m && m.msgid).map(toMsg),
    replyCount: Number(item.reply_count) || 0,
    participants: Array.isArray(item.participants) ? [...item.participants] : [],
    unreadCount: Number(item.unread_count) || 0,
    lastRead: item.last_read || null,
    // Listed threads are followed; an older sidecar omits the field.
    following: item.following !== false,
  };
}

/** {unread, mentions, conversations} over Unreads groups. */
export function unreadTotals(groups) {
  let unread = 0;
  let mentions = 0;
  for (const g of groups || []) {
    unread += g.unread;
    mentions += g.mentions;
  }
  return { unread, mentions, conversations: (groups || []).length };
}

/**
 * The Catch Up step for `groups` and progress {done, skipped}:
 * {current, n, m, finished, kept}. `current` is the first group not kept
 * unread; `n of m` counts the ones already handled in this pass. `kept` is
 * how many were kept unread.
 */
export function catchupView(groups, { done = 0, skipped = new Set() } = {}) {
  const left = (groups || []).filter((g) => !skipped.has(g.key));
  const current = left[0] || null;
  const kept = (groups || []).length - left.length;
  return { current, n: current ? done + 1 : done, m: done + left.length, finished: !current, kept };
}

/** Newest msgid in a list of messages, or null. */
function newestMsgid(list) {
  for (let i = list.length - 1; i >= 0; i--) if (list[i].msgid) return list[i].msgid;
  return null;
}

const groupKey = (label) => {
  const p = parseConvLabel(label);
  return p ? `${p.type}:${p.key}` : null;
};

export function createTriage({
  api,
  timers = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) },
  isOk = () => true,
  isMuted = () => false,
  isVisible = () => true,
  self = () => ({ nick: null, account: null }),
  now = () => Date.now(),
  // A group was marked read: clear its sidebar badge; then the server entry.
  onConvRead = () => {},
  onEntry = () => {},
  onAllRead = () => {},
  // Send a thread reply: (conv label, root msgid, text) -> lines sent.
  sendReply = () => 0,
  onError = () => {},
  toast = () => {},
  onChange = () => {},
} = {}) {
  let gen = 0; // bumps on reset(): late results of an old session are dropped
  let feedSeq = 0;
  let threadsSeq = 0;
  let refetchTimer = null;
  let refetchStep = 0;
  let pendingLive = []; // live messages that arrived while the feed was loading
  const posted = new Set(); // thread roots marked read while the view is open
  let localSeq = 0;
  const lagTimers = new Map(); // root -> delayed read marker for a live reply

  const store = {
    rev: 0,
    unreads: { open: false, loaded: false, loading: false, error: null, fallback: false, groups: [], collapsed: new Set() },
    catchup: { done: 0, skipped: new Set() },
    threads: { open: false, loaded: false, loading: false, error: null, unavailable: false, items: [], hasMore: false, fresh: new Set() },
  };

  function changed() {
    store.rev += 1;
    onChange();
  }

  // ---------------------------------------------------------------- unreads

  function visibleGroups(groups) {
    return groups.filter((g) => g && !isMuted(g.conv) && (g.unread > 0 || g.mentions > 0 || g.messages.length));
  }

  async function fetchGroups() {
    try {
      const data = await api.unreadsFeed({ limitPerConv: FEED_LIMIT_PER_CONV });
      return { groups: (data?.conversations || []).map(feedGroup), fallback: false };
    } catch (e) {
      if (!e || e.status !== 404) throw e;
    }
    // An older sidecar: counts only.
    const data = await api.unread();
    const entries = (data?.conversations || []).filter((c) => c && !c.muted && (c.unread > 0 || c.mentions > 0));
    return { groups: entries.map(feedGroup), fallback: true };
  }

  async function loadUnreads() {
    const u = store.unreads;
    if (!isOk()) {
      u.loading = false;
      u.error = TRIAGE_TEXT.needsApi;
      changed();
      return;
    }
    const mine = ++feedSeq;
    const g0 = gen;
    u.loading = true;
    u.error = null;
    changed();
    try {
      const { groups, fallback } = await fetchGroups();
      if (g0 !== gen || mine !== feedSeq) return;
      u.groups = visibleGroups(groups);
      u.fallback = fallback;
      u.loaded = true;
      u.loading = false;
      const live = pendingLive;
      pendingLive = [];
      for (const ev of live) addLive(ev);
      changed();
    } catch (e) {
      if (g0 !== gen || mine !== feedSeq) return;
      u.loading = false;
      u.error = errorText(e);
      onError(e, 'unreads feed');
      changed();
    }
  }

  /** Add one live message to its Unreads group (the group moves to the top). */
  function addLive({ label, msg, mention }) {
    const key = groupKey(label);
    if (!key) return false;
    const u = store.unreads;
    let g = u.groups.find((x) => x.key === key);
    if (g && msg.msgid && g.messages.some((m) => m.msgid === msg.msgid)) return false;
    if (!g) {
      g = { conv: label, key, unread: 0, mentions: 0, lastRead: null, hasMore: false, messages: [] };
    } else {
      u.groups.splice(u.groups.indexOf(g), 1);
    }
    u.groups.unshift(g);
    g.messages.push(makeMessage({ ...msg, id: undefined, pending: false, failed: false }));
    if (!msg.replyTo || msg.broadcast) g.unread += 1;
    if (mention) g.mentions += 1;
    return true;
  }

  function restoreGroup(g, at) {
    const u = store.unreads;
    if (u.groups.some((x) => x.key === g.key)) return;
    u.groups.splice(Math.min(at, u.groups.length), 0, g);
  }

  async function markRead(key) {
    const u = store.unreads;
    const at = u.groups.findIndex((x) => x.key === key);
    if (at === -1) return false;
    if (!isOk()) {
      toast(TRIAGE_TEXT.needsApi);
      return false;
    }
    const g = u.groups[at];
    u.groups.splice(at, 1);
    onConvRead(g.conv);
    changed();
    const g0 = gen;
    const msgid = newestMsgid(g.messages);
    try {
      // A message that arrived live may not be ingested yet: retry its 404.
      const entry = msgid ? await api.retrying(() => api.read(g.conv, msgid), { statuses: [404] }) : await api.read(g.conv);
      if (g0 === gen && entry) onEntry(entry);
      return true;
    } catch (e) {
      if (g0 !== gen) return false;
      restoreGroup(g, at);
      toast(errorText(e));
      onError(e, 'read');
      changed();
      return false;
    }
  }

  async function markAllRead() {
    const u = store.unreads;
    if (!isOk()) {
      toast(TRIAGE_TEXT.needsApi);
      return false;
    }
    const before = u.groups;
    u.groups = [];
    onAllRead();
    changed();
    const g0 = gen;
    try {
      try {
        await api.readAll();
      } catch (e) {
        if (!e || e.status !== 404) throw e;
        // An older sidecar: one marker at a time.
        for (const g of before) await api.read(g.conv);
      }
      return true;
    } catch (e) {
      if (g0 !== gen) return false;
      u.groups = [...before, ...u.groups.filter((x) => !before.some((b) => b.key === x.key))];
      toast(errorText(e));
      onError(e, 'read all');
      changed();
      return false;
    }
  }

  // ---------------------------------------------------------------- threads

  /** POST /v1/threads/{root}/read for threads with unread replies, once per view. */
  function markSeen() {
    const t = store.threads;
    if (!t.open || !isVisible() || !isOk()) return;
    for (const it of t.items) {
      if (it.unreadCount > 0 && !posted.has(it.rootId)) {
        posted.add(it.rootId);
        t.fresh.add(it.rootId);
        api.threadRead(it.rootId).catch((e) => {
          if (e && e.status !== 404) onError(e, 'thread read');
        });
      }
    }
  }

  /** The sidecar may not have a live reply yet: post its marker again later. */
  function markSeenLater(rootId) {
    if (!isVisible() || !isOk()) return;
    if (lagTimers.has(rootId)) timers.clearTimeout(lagTimers.get(rootId));
    lagTimers.set(rootId, timers.setTimeout(() => {
      lagTimers.delete(rootId);
      api.threadRead(rootId).catch((e) => {
        if (e && e.status !== 404) onError(e, 'thread read');
      });
    }, REFETCH_MS[0]));
  }

  function mergeThreads(list, { more, quiet }) {
    const t = store.threads;
    if (more) {
      const have = new Set(t.items.map((x) => x.rootId));
      t.items = [...t.items, ...list.filter((x) => !have.has(x.rootId))];
      return;
    }
    if (!quiet) {
      t.items = list;
      return;
    }
    // A refetch of the first page: its items lead, the rest keep their place.
    const fresh = new Set(list.map((x) => x.rootId));
    t.items = [...list, ...t.items.filter((x) => !fresh.has(x.rootId))];
  }

  async function loadThreads({ more = false, quiet = false } = {}) {
    const t = store.threads;
    if (!isOk()) {
      t.loading = false;
      t.error = TRIAGE_TEXT.needsApi;
      changed();
      return;
    }
    const before = more && t.items.length ? t.items[t.items.length - 1].rootId : undefined;
    if (more && !before) return;
    const mine = ++threadsSeq;
    const g0 = gen;
    if (!quiet) {
      t.loading = true;
      t.error = null;
      changed();
    }
    try {
      const data = await api.threads({ before, limit: THREADS_PAGE });
      if (g0 !== gen || mine !== threadsSeq) return;
      const list = (data?.threads || []).map(threadEntry).filter(Boolean);
      mergeThreads(list, { more, quiet });
      if (!quiet || more) t.hasMore = Boolean(data?.has_more);
      t.loaded = true;
      t.loading = false;
      t.error = null;
      t.unavailable = false;
      markSeen();
      changed();
    } catch (e) {
      if (g0 !== gen || mine !== threadsSeq) return;
      t.loading = false;
      if (e && e.status === 404 && !before) {
        t.unavailable = true;
        t.loaded = true;
      } else if (e && e.status === 404) {
        t.hasMore = false; // the cursor thread is gone: nothing older to page to
      } else if (!quiet) {
        t.error = errorText(e);
      }
      if (!e || e.status !== 404) onError(e, 'threads');
      changed();
    }
  }

  function scheduleRefetch() {
    if (refetchTimer !== null) {
      refetchStep = 0; // a newer event: start the delays over
      return;
    }
    const g0 = gen;
    const step = () => {
      refetchTimer = timers.setTimeout(() => {
        refetchTimer = null;
        if (g0 !== gen || !store.threads.open) return;
        loadThreads({ quiet: true });
        refetchStep += 1;
        if (refetchStep < REFETCH_MS.length) step();
      }, REFETCH_MS[refetchStep]);
    };
    refetchStep = 0;
    step();
  }

  function cancelRefetch() {
    if (refetchTimer !== null) timers.clearTimeout(refetchTimer);
    refetchTimer = null;
    refetchStep = 0;
  }

  function addReply(it, msg, { own }) {
    const t = store.threads;
    if (msg.msgid && (it.replies.some((m) => m.msgid === msg.msgid) || it.rootId === msg.msgid)) return false;
    it.replies.push(makeMessage({ ...msg, id: undefined, pending: false, failed: false }));
    if (it.replies.length > THREAD_PREVIEW) it.replies.splice(0, it.replies.length - THREAD_PREVIEW);
    it.replyCount += 1;
    if (!own) it.unreadCount += 1;
    t.items.splice(t.items.indexOf(it), 1);
    t.items.unshift(it);
    return true;
  }

  // ---------------------------------------------------------------- public

  const triage = {
    store,
    get rev() {
      return store.rev;
    },

    // ---- Unreads
    /**
     * The Unreads view opened: a fresh feed, and a fresh Catch Up pass unless
     * `restart` is false (back from a conversation opened from it).
     */
    openUnreads({ restart = true } = {}) {
      store.unreads.open = true;
      if (restart) store.catchup = { done: 0, skipped: new Set() };
      return loadUnreads();
    },
    closeUnreads() {
      store.unreads.open = false;
      pendingLive = [];
    },
    loadUnreads,
    /** Groups to show (client mutes applied again, they may change while open). */
    groups: () => visibleGroups(store.unreads.groups),
    totals: () => unreadTotals(visibleGroups(store.unreads.groups)),
    markRead,
    markAllRead,
    isCollapsed: (key) => store.unreads.collapsed.has(key),
    toggleCollapsed(key) {
      const c = store.unreads.collapsed;
      if (c.has(key)) c.delete(key);
      else c.add(key);
      changed();
    },

    // ---- Catch Up (narrow screens)
    catchup: () => catchupView(triage.groups(), store.catchup),
    /** Mark the current conversation read and move on. */
    catchupMarkRead() {
      const cur = triage.catchup().current;
      if (!cur) return Promise.resolve(false);
      store.catchup.done += 1;
      return markRead(cur.key).then((ok) => {
        if (!ok) {
          store.catchup.done = Math.max(0, store.catchup.done - 1);
          changed();
        }
        return ok;
      });
    },
    /** Keep the current conversation unread and move on. */
    catchupNext() {
      const cur = triage.catchup().current;
      if (!cur) return false;
      store.catchup.done += 1;
      store.catchup.skipped.add(cur.key);
      changed();
      return true;
    },
    /** Start the pass over (the kept-unread ones come back). */
    catchupRestart() {
      store.catchup = { done: 0, skipped: new Set() };
      changed();
    },

    // ---- Threads
    openThreads() {
      const t = store.threads;
      t.open = true;
      t.fresh = new Set();
      posted.clear();
      return loadThreads();
    },
    closeThreads() {
      const t = store.threads;
      t.open = false;
      cancelRefetch();
      // Leaving the view drops the "new" dots of threads it marked read.
      for (const it of t.items) {
        if (posted.has(it.rootId)) {
          it.unreadCount = 0;
          t.fresh.delete(it.rootId);
        }
      }
    },
    loadThreads,
    loadMoreThreads: () => loadThreads({ more: true }),
    /** The tab became visible again: mark what is on screen read. */
    seen() {
      const before = posted.size;
      markSeen();
      if (posted.size !== before) changed();
    },
    /**
     * The dot: replies unread when the list loaded, or arriving while it is
     * open. It stays after they are marked read, until the view reloads.
     */
    isUnread: (it) => Boolean(it && (it.unreadCount > 0 || store.threads.fresh.has(it.rootId))),
    /** Follow state changed (features.setFollowing): update the listed entry. */
    setFollowing(rootId, following) {
      const it = store.threads.items.find((x) => x.rootId === rootId);
      if (!it || it.following === Boolean(following)) return false;
      it.following = Boolean(following);
      // Following marks the replies so far read (the sidecar does the same).
      if (it.following) it.unreadCount = 0;
      changed();
      return true;
    },
    /** A thread pane was opened: it is read now (features.js posts the marker). */
    threadOpened(rootId) {
      const it = store.threads.items.find((x) => x.rootId === rootId);
      if (it && (it.unreadCount || store.threads.fresh.has(rootId))) {
        it.unreadCount = 0;
        store.threads.fresh.delete(rootId);
        posted.add(rootId);
        changed();
      }
    },

    /**
     * Reply to a thread from the Threads view. The reply shows at once and
     * the list is refetched after the sidecar has it. Returns true if sent.
     */
    reply(rootId, text) {
      const body = String(text ?? '');
      if (!body.trim()) return false;
      const it = store.threads.items.find((x) => x.rootId === rootId);
      if (!it) return false;
      const n = sendReply(it.conv, rootId, body);
      if (!(n > 0)) return false;
      localSeq += 1;
      const me = self();
      addReply(it, { id: `triage-${localSeq}`, author: me.nick, account: me.account, text: body, time: now(), replyTo: rootId }, { own: true });
      changed();
      scheduleRefetch();
      return true;
    },

    /**
     * A live message (features.js forwards client 'incoming' events).
     * `label` is its sidecar conv label; `own` is true for your own lines.
     */
    onIncoming({ label, msg, mention = false, own = false }) {
      if (!msg || !parseConvLabel(label)) return;
      let dirty = false;
      const u = store.unreads;
      if (u.open && !own && !isMuted(label) && (!msg.replyTo || msg.broadcast || mention)) {
        if (u.loading) pendingLive.push({ label, msg, mention });
        else if (u.loaded) dirty = addLive({ label, msg, mention }) || dirty;
      }
      const t = store.threads;
      if (t.open && msg.replyTo) {
        const key = groupKey(label);
        const it = t.items.find((x) => x.rootId === msg.replyTo && groupKey(x.conv) === key);
        if (it) {
          if (addReply(it, msg, { own })) {
            dirty = true;
            if (!own) {
              t.fresh.add(it.rootId);
              posted.delete(it.rootId); // mark the new reply read too
              markSeen();
              markSeenLater(it.rootId);
            }
          }
        } else {
          scheduleRefetch(); // a thread the list does not have yet
        }
      }
      if (dirty) changed();
    },

    /** Sign-out or a new sidecar session: forget everything. */
    reset() {
      gen += 1;
      cancelRefetch();
      for (const id of lagTimers.values()) timers.clearTimeout(id);
      lagTimers.clear();
      pendingLive = [];
      posted.clear();
      store.unreads = { open: false, loaded: false, loading: false, error: null, fallback: false, groups: [], collapsed: new Set() };
      store.catchup = { done: 0, skipped: new Set() };
      store.threads = { open: false, loaded: false, loading: false, error: null, unavailable: false, items: [], hasMore: false, fresh: new Set() };
      // No onChange: this runs inside features' stop(), which may run from a
      // change listener; the sign-out re-renders anyway.
      store.rev += 1;
    },
  };
  return triage;
}
