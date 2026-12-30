// Sidecar-backed features layered on the IRC controller: DM history,
// threads, reactions, unread state, Activity, search, files, edits and
// deletes, pins, saves, Web Push, group DMs, and composer drafts with the
// Drafts & sent view, and per-conversation mute and do-not-disturb
// (core/notify-prefs.js; GET /v1/mutes and /v1/preferences/notifications),
// and custom sidebar sections (core/sections.js, `features.sections`;
// GET / PUT /v1/sidebar/sections, loaded on each sidecar session start).
//
// Bookmarks (core/bookmarks.js, `features.bookmarks`): the open
// conversation's bookmark bar, loaded when a conversation opens and
// refreshed by the reconcile poll; hidden with the sidecar off or down, or
// an older sidecar without /v1/bookmarks.
//
// Drafts (core/drafts.js) are written to Web Storage at once, per account,
// and sent to the sidecar (PUT/DELETE /v1/drafts) after DRAFT_SYNC_MS of
// quiet. On each sidecar session start, GET /v1/drafts is merged in and any
// change the sidecar has not stored yet is sent again.
//
// Group DMs are private (+i) channels named `#gdm-<id>` with sidecar
// metadata (GET /v1/group-dms). GET /v1/channels hides them, so their
// membership and labels come from the group-DM routes instead.
//
// Home triage (core/triage.js, `features.triage`): the Unreads feed with
// Catch Up, and the Threads view. Live messages are forwarded to it while a
// view is open; opening a thread pane marks that thread read
// (POST /v1/threads/{root}/read).
//
// The IRC client stays the source of live events. This module listens to
// it, calls the sidecar API (api.js), and writes results back through
// client.apply(action). With no API configured (config.apiEnabled false) or
// with the sidecar down, every feature degrades to the plain shell.
//
// Forward (core/forward.js): a PRIVMSG tagged `+dsc/quote=<msgid>` with an
// optional note. Quote cards come only from the sidecar, resolved for this
// account: message objects and channel tags carry `quoted`; live forwards
// (the client's 'quoted' event) and any still unresolved after a reconcile
// ask GET /v1/quotes (retried while ingest catches up). Forward is offered
// only while the sidecar session is up.
//
// Moderation and channel metadata (core/moderation.js, `features.moderation`):
// GET /v1/channels/details on each session start, on the reconcile poll, and
// shortly after an archive or operator MODE change; the member panel's
// offline members (GET /v1/channels/{channel}/members); descriptions (PUT
// /v1/channels/{channel}/meta). Archived channels leave the forward targets,
// and uploads and pins there are refused up front.
//
// Desktop notifications (opt-in): a message that arrives while the tab is
// hidden and alerts by the sidecar's push rule (notify-prefs.js alertFor:
// mention-like including your keywords, a reply in a thread you follow, a
// 1:1 DM, or a top-level message at level `all`; then mutes, do-not-disturb
// and `desktop_mode`), with notification permission granted, shows a
// browser Notification, unless Web Push is on (the service worker shows
// that one). Permission is only asked by enableNotifications(), from the
// user's click; never on load. The same rule sets side.tabAlert (the
// tab-title dot).
//
// Notification levels and following: GET /v1/notify-levels and
// GET /v1/threads/following load on each session start (an older sidecar's
// 404 leaves the defaults); your own replies, @mentions of you in replies,
// and the thread route's `following` keep the followed set current.
// GET /v1/people `paused` (refreshed with the unread poll) says who is in
// do-not-disturb or quiet hours.
//
// Instant updates (core/changes.js): one GET /v1/changes long poll while
// the sidecar session is up and the page is visible. Its cursor is taken
// before the session's first loads; each hint refetches only that topic
// (profiles, do-not-disturb, bookmarks and pins of the open conversation,
// channel details, group DMs, user groups, preferences, mutes, levels,
// follows, drafts, Saved, sections, read markers); `emoji` and `scheduled`
// go to onChanges() listeners (the UI owns those lists). A reset refetches
// all of it. Writes carry this tab's X-Dsc-Client id so its own poll skips
// the echo. An older sidecar (404) keeps only the periodic polls below,
// which stay on as a safety net either way.
//
// Android app (`appPush`, the webpush-shim.js `window.chatAppPush`): the
// notification delivery choice, Standard (Google push) or Private
// (UnifiedPush). Switching deletes this device's subscription at the
// sidecar, asks the app to switch, and subscribes again; a failure is
// reported, never answered by moving back to the other mode.
//
// Injected: client, api, timers {setTimeout, clearTimeout}, now(), location,
// isVisible(), createObjectURL/revokeObjectURL, push (core/push.js, or
// null for no Web Push), storage (Web Storage for drafts, or null),
// Notification (the browser constructor, or null), isHidden() (the tab is
// hidden), focusWindow(), and onNotificationOpen(target, opened) (after a
// notification click opened its conversation). No DOM.

import { errorText, INGEST_RETRY_MS } from './api.js';
import { casefold, isChannelName } from './irc.js';
import {
  convLabel,
  GROUP_DM_MAX_OTHERS,
  GROUP_DM_MIN_OTHERS,
  groupDmInfo,
  hasReacted,
  isAuthor,
  isGroupDmName,
  parseConvLabel,
  timelineItems,
} from './meta.js';
import { oldestMsgid } from './messages.js';
import { activeConversation, getConversation } from './state.js';
import { byteLength, createDraftStore, DRAFT_SYNC_MS, draftKey, MAX_DRAFT_BYTES } from './drafts.js';
import { createBlobCache, fileMessageUrl, uploadName } from './files.js';
import { isSearchable, searchQueryError } from './search.js';
import { DEFAULT_BROADCAST_CONFIRM, groupIndex, isGroupHandle } from './text.js';
import {
  alertBody,
  alertFor,
  alertPreview,
  dndActive as prefsDndActive,
  dndPresetBody,
  effectiveLevel,
  emptyFollow,
  followsThread,
  LEVEL_ALL,
  LEVEL_MENTIONS,
  matchesKeywords,
  mentionsMeDirectly,
  muteOf,
  noteFollow,
  notifyExceptions,
  quietTzStale,
  tzOffset,
  DELIVERY_MODES,
} from './notify-prefs.js';
import { createTriage } from './triage.js';
import { createSectionStore } from './sections.js';
import { canForwardMessage, createQuoteResolver, forwardTargets } from './forward.js';
import { createBookmarks } from './bookmarks.js';
import { createModeration } from './moderation.js';
import { createProfiles } from './profiles.js';
import { canRemovePreviews, createPreviewPrefs, PREVIEW_NOTICES } from './previews.js';
import { allChanges, createChangeFeed, createRerunner, newClientId, touches } from './changes.js';
import { canRename, checkNewName, createAliases, RENAME_CAP } from './rename.js';

export const UNREAD_POLL_MS = 30_000;
export const RECONCILE_MS = 15_000;
/** How long a live unread count outranks a lower one from the sidecar, which may not have ingested the message yet. */
export const UNREAD_HOLD_MS = 5_000;
export const READ_DELAY_MS = 800;
export const API_RETRY_MS = 30_000;
export const DM_PAGE = 50;
export const SEARCH_PAGE = 20;
export const ACTIVITY_PAGE = 30;
export const SAVES_PAGE = 30;
export const SENT_PAGE = 30;
export const RECONCILE_TAGS = 200;
export const THREAD_LIMIT = 200;
export const CONTEXT_LIMIT = 25;
/** Wait before marking an open thread read after a reply arrives (ingest lag). */
export const THREAD_READ_DELAY_MS = 2_000;

export const NOTICES = {
  down: 'History, threads, search, and files are unavailable right now. Chat still works.',
  needsApi: 'That needs the history service, which is not available right now.',
  levelsOld: 'Notification levels need a newer version of the history service.',
  followOld: 'Following threads needs a newer version of the history service.',
};

export function createFeatures({
  client,
  api,
  timers = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) },
  now = () => Date.now(),
  location = globalThis.location,
  isVisible = () => true,
  createObjectURL = (b) => URL.createObjectURL(b),
  revokeObjectURL = (u) => URL.revokeObjectURL(u),
  logger = null,
  push = null,
  storage = null,
  Notification: Notif = globalThis.Notification || null,
  isHidden = () => false,
  focusWindow = () => {},
  onNotificationOpen = null,
  appPush = globalThis.chatAppPush || null,
  clientId = newClientId(),
  e2ee = null, // core/e2ee-session.js: encrypted DMs, when the sidecar has [e2ee]
}) {
  const state = client.state;
  const config = client.config;
  const enabled = Boolean(config.apiEnabled && api);

  let session = 0; // bumps on stop(): late async results of an old session are dropped
  let running = false;
  let savesGen = 0; // a newer load or a local change drops an older list response
  let sentGen = 0;
  const listGen = { files: 0, pins: 0 };
  let hasCreds = false;
  let resumeSeq = 0; // bumps on signIn/signOut: a late resume() result is dropped
  let visible = isVisible();
  let lastActive = null;
  let pollTimer = null;
  let unreadHoldTimer = null;
  const liveBumps = new Map(); // conv key -> time of the last live unread bump
  let reconcileTimer = null;
  let retryTimer = null;
  let activityOpen = false;
  let searchSeq = 0;
  let highlightSeq = 0;
  let uploadSeq = 0;
  let openTab = null; // {key, tab}
  let channelsFetch = null;
  let groupDmsFetch = null;
  const readTimers = new Map();
  const memberWaits = new Map();
  const followPending = new Set(); // roots with a follow / unfollow in flight
  const fileIndex = new Map();
  const drafts = createDraftStore({ storage, now });
  const draftTimers = new Map(); // draft key -> debounce timer
  const draftChains = new Map(); // draft key -> last sync promise (one request at a time per key)
  const changeListeners = new Set(); // onChanges(fn): topics the UI refetches itself
  const aliases = createAliases(); // earlier channel names -> current (renamed channels)

  const blobs = createBlobCache({
    fetchBlob: (id) => api.fileBlob(id),
    createObjectURL,
    revokeObjectURL,
    onChange: () => mutate((s) => {
      s.side.blobRev += 1;
    }),
  });

  // Link preview images: fetched from the sidecar with the bearer token
  // (the linked site is never contacted), shown from blob: URLs, revoked on
  // sign-out like file blobs.
  const bumpPreviews = () => mutate((s) => {
    s.side.previewsRev += 1;
  });
  const previewBlobs = createBlobCache({
    fetchBlob: (id) => api.previewImage(id),
    createObjectURL,
    revokeObjectURL,
    onChange: bumpPreviews,
  });
  // "Show link previews": per account, stored on the sidecar.
  const previewPrefs = createPreviewPrefs({ api: enabled ? api : null, onChange: bumpPreviews });

  function log(...args) {
    if (logger) logger(...args);
  }

  function mutate(fn) {
    client.apply({ type: 'mutate', fn });
  }

  const side = () => state.side;
  const ok = () => enabled && running && state.side.status === 'ok';
  const self = () => ({ account: state.self.account, nick: state.self.nick });

  function isPerson(name) {
    const people = state.side.people;
    return Boolean(people && people.some((p) => casefold(p) === casefold(name)));
  }

  /** The open conversation for a sidecar label, or null. */
  function convOfLabel(label) {
    const p = parseConvLabel(label);
    return p ? state.conversations.get(p.key) || null : null;
  }

  const triage = createTriage({
    api,
    timers,
    now,
    isOk: () => ok(),
    isMuted: (label) => {
      const p = parseConvLabel(label);
      return Boolean(p && muteOf(state.side.mutes, { key: p.key }).muted);
    },
    isVisible: () => !isHidden(),
    self,
    onConvRead(label) {
      const conv = convOfLabel(label);
      if (conv && (conv.unread || conv.mentions)) client.apply({ type: 'clearUnread', target: conv.name });
    },
    onEntry: (entry) => client.apply({ type: 'unread', entries: [entry] }),
    onAllRead: () => mutate((s) => {
      for (const c of s.conversations.values()) {
        c.unread = 0;
        c.mentions = 0;
      }
    }),
    sendReply(label, root, text) {
      const p = parseConvLabel(label);
      const conv = convOfLabel(label);
      if (p.type === 'channel' && !(conv && conv.joined)) {
        client.toast(`You are not in ${features.title(label)}.`);
        return 0;
      }
      return client.sendMessage(conv ? conv.name : p.name, text, { replyTo: root });
    },
    onError: (e, what) => handleError(e, what),
    toast: (text) => client.toast(text),
    onChange: () => mutate((s) => {
      s.side.triageRev = triage.rev;
    }),
  });

  const quotes = createQuoteResolver({
    fetch: (ids) => api.quotes(ids),
    timers,
    isOk: () => ok(),
    onResult(hits) {
      const byKey = new Map();
      for (const { key, item } of hits) {
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push(item);
      }
      for (const [key, items] of byKey) {
        const conv = state.conversations.get(key);
        if (conv) client.apply({ type: 'tagInfo', target: conv.name, items });
      }
    },
    onGiveUp(list) {
      // Never guess: what the sidecar would not resolve reads as unavailable.
      mutate(() => {
        for (const { key, msgid } of list) {
          const msg = state.conversations.get(key)?.log.byMsgid.get(msgid);
          if (msg && msg.quoteId && !msg.quoted) {
            msg.quoted = { msgid: msg.quoteId, unavailable: true };
            state.conversations.get(key).log.rev++;
          }
        }
      });
    },
    onError: (e) => handleError(e, 'quotes'),
  });

  /** Ask the sidecar for the quote card of a forward that has none yet. */
  function requestQuote(conv, msg) {
    if (conv && msg && msg.msgid && msg.quoteId && !msg.quoted && !msg.deleted && ok()) quotes.request(conv.key, msg.msgid);
  }

  /** Every forward in `conv` still without its quote card. */
  function resolvePending(conv) {
    if (!conv || !ok()) return;
    for (const m of conv.log.items) requestQuote(conv, m);
  }

  // Custom sidebar sections: optimistic, one PUT at a time, rolled back with
  // a toast when the sidecar refuses or is unreachable.
  const sections = createSectionStore({
    api: enabled ? api : null,
    canWrite: () => ok(),
    onChange: () => mutate((s) => {
      s.side.sectionsRev += 1;
    }),
    onError(e) {
      client.toast(`Could not save your sidebar sections: ${errorText(e)}`);
      handleError(e, 'sidebar sections');
    },
    onLoadError: (e) => log('api sidebar sections failed', e && e.status),
  });

  // The open conversation's bookmark bar.
  const bookmarks = createBookmarks({
    api: enabled ? api : null,
    isOk: () => ok(),
    // A channel's list waits until the sidecar has seen us join.
    ready: (t) => (t.channel ? waitMember(t.name) : Promise.resolve(true)),
    onChange: () => mutate((s) => {
      s.side.bookmarksRev += 1;
    }),
    onError: (e) => handleError(e, 'bookmarks'),
  });

  // Kick, ban, operators, channel settings, archived channels.
  const moderation = createModeration({
    client,
    api: enabled ? api : null,
    timers,
    isOk: () => ok(),
    ready: (name) => waitMember(name),
    onChange: () => mutate((s) => {
      s.side.moderationRev += 1;
    }),
    onError: (e, what) => handleError(e, what),
  });

  // Profiles (display names, avatars, custom status): GET /v1/profiles on
  // session start and on the reconcile poll; avatars as blob: URLs revoked
  // on replacement and on sign-out (stop()).
  const profiles = createProfiles({
    api: enabled ? api : null,
    createObjectURL,
    revokeObjectURL,
    now,
    log,
    self: () => state.self.account || state.self.nick,
    away: {
      get: () => ({ away: Boolean(state.self.away), message: state.self.awayMessage || '' }),
      set: (message) => client.setAway(message),
    },
    onChange: () => mutate((s) => {
      s.side.profilesRev += 1;
    }),
  });

  // ---------------------------------------------------------------- change feed

  const keyOfLabel = (label) => parseConvLabel(label)?.key ?? null;
  const notifyRefresh = () => refreshNotify(session, { fixTz: false });

  /** What each topic refetches: only data this tab shows or keeps. */
  const topicRefresh = {
    profiles: () => profiles.refresh(),
    'presence-dnd': () => refreshPeople(),
    bookmarks: (convs) => (bookmarks.key && touches(convs, bookmarks.key, keyOfLabel) ? bookmarks.refresh() : null),
    pins: (convs) => refreshPinsOf(convs),
    previews: (convs) => refreshPreviewsOf(convs),
    'channel-meta': () => moderation.refresh(),
    // A real rename names its channel; a reset (every topic, convs null) only reloads the aliases.
    'channel-rename': (convs) => (convs ? afterRenameIngested() : loadAliases()),
    'group-dms': () => (hasGroupDms() ? fetchGroupDms() : null),
    groups: () => refreshGroups(),
    prefs: async () => {
      await notifyRefresh();
      await previewPrefs.load();
    },
    mutes: notifyRefresh,
    'notify-levels': () => refreshLevels(),
    follows: async () => {
      await refreshFollowing();
      if (ok() && triage.store.threads.open) await triage.loadThreads({ quiet: true });
    },
    drafts: () => refreshDrafts(),
    saves: () => (state.side.saves.loaded ? features.loadSaves() : null),
    sections: () => sections.load(),
    read: async () => {
      const gen = session;
      await refreshUnread(gen, true);
      await refreshActivityCount(gen);
    },
  };

  // One runner per refresh function (prefs and mutes share one).
  const topicRunners = new Map();
  {
    const byFn = new Map();
    for (const [topic, fn] of Object.entries(topicRefresh)) {
      if (!byFn.has(fn)) byFn.set(fn, createRerunner(fn, { onError: (e) => handleError(e, `refresh ${topic}`) }));
      topicRunners.set(topic, byFn.get(fn));
    }
  }

  /** Hints from the change feed: Map(topic -> Set of conv labels | null). */
  function applyChanges(groups) {
    if (!ok()) return; // the next session start loads everything anyway
    for (const [topic, convs] of groups) topicRunners.get(topic)?.run(convs);
    for (const fn of [...changeListeners]) {
      try {
        fn(groups);
      } catch (e) {
        log('change listener failed', e);
      }
    }
  }

  function setFeedState(v) {
    if (state.side.changeFeed !== v) {
      mutate((s) => {
        s.side.changeFeed = v;
      });
    }
  }

  const changeFeed = enabled
    ? createChangeFeed({
        fetch: (q) =>
          typeof api.changes === 'function'
            ? api.changes(q)
            : Promise.reject(Object.assign(new Error('no change feed'), { status: 404 })),
        timers,
        now,
        clientId,
        onChanges: (groups) => applyChanges(groups),
        onReset: () => applyChanges(allChanges()),
        onUnsupported: () => {
          api.setClientId?.(null);
          setFeedState('off');
          log('change feed unavailable; periodic refresh only');
        },
        log,
      })
    : null;

  /** Pin marks of the open conversation, and its Pins tab if shown. */
  async function refreshPinsOf(convs) {
    const conv = activeConversation(state);
    if (!conv || !ok() || !touches(convs, conv.key, keyOfLabel)) return;
    if (state.side.pins.key === conv.key && state.side.pins.loaded) await loadPins(conv.name, { quiet: true });
    if (conv.type === 'channel') {
      const ids = state.side.members.has(conv.key) ? loadedMsgids(conv) : [];
      if (ids.length) await fetchTags(conv, ids);
    } else if (isPerson(conv.name)) {
      await loadDmLatest(conv);
    }
  }

  /**
   * Link previews of the open conversation are ready (or were removed):
   * refetch its loaded messages (channel tags, the DM's latest page) and
   * the open thread.
   */
  async function refreshPreviewsOf(convs) {
    const conv = activeConversation(state);
    if (!conv || !ok() || !touches(convs, conv.key, keyOfLabel)) return;
    if (conv.type === 'channel') {
      const ids = state.side.members.has(conv.key) ? loadedMsgids(conv) : [];
      if (ids.length) await fetchTags(conv, ids);
    } else if (isPerson(conv.name)) {
      await loadDmLatest(conv);
    }
    const t = state.side.thread;
    if (t && t.key === conv.key && !t.loading) await loadThread(conv, t.root, { quiet: true });
  }

  /**
   * Drafts changed in another tab or device: take the sidecar's list.
   * Local edits not sent yet win (drafts.merge keeps them) and nothing is
   * sent back, so two tabs cannot keep rewriting each other.
   */
  async function refreshDrafts() {
    const acct = drafts.account;
    if (!acct) return;
    const gen = session;
    const list = await fetchDrafts();
    if (gen !== session || drafts.account !== acct || !list) return;
    if (drafts.merge(currentDrafts(list))) publishDrafts();
  }

  /** Follow the active conversation's bookmarks (or none). */
  function followBookmarks(conv) {
    const shown = conv && ok() && (conv.type === 'channel' || isPerson(conv.name));
    bookmarks.open(shown ? { key: conv.key, label: convLabel(conv), name: conv.name, channel: conv.type === 'channel' } : null);
  }

  /** Network failures and 5xx mean the sidecar is down; 4xx are per-request. */
  function handleError(e, what = 'request') {
    log(`api ${what} failed`, e && e.status, e && e.message);
    if (!e || e.status === 0 || e.status >= 500 || e.status === 401) markDown(e);
  }

  function markDown(e) {
    if (!running) return;
    mutate((s) => {
      s.side.status = 'down';
      s.side.error = errorText(e);
    });
    scheduleRetry();
  }

  function scheduleRetry() {
    if (retryTimer !== null) return;
    const gen = session;
    retryTimer = timers.setTimeout(() => {
      retryTimer = null;
      if (gen === session && running) start();
    }, API_RETRY_MS);
  }

  function clearTimer(t) {
    if (t !== null) timers.clearTimeout(t);
    return null;
  }

  function stop() {
    session += 1;
    running = false;
    pollTimer = clearTimer(pollTimer);
    unreadHoldTimer = clearTimer(unreadHoldTimer);
    liveBumps.clear();
    reconcileTimer = clearTimer(reconcileTimer);
    retryTimer = clearTimer(retryTimer);
    for (const t of readTimers.values()) timers.clearTimeout(t);
    readTimers.clear();
    // Unsent drafts stay dirty in storage and go out on the next session start.
    for (const t of draftTimers.values()) timers.clearTimeout(t);
    draftTimers.clear();
    draftChains.clear();
    memberWaits.clear();
    followPending.clear();
    channelsFetch = null;
    groupDmsFetch = null;
    fileIndex.clear();
    blobs.revokeAll();
    previewBlobs.revokeAll();
    previewPrefs.reset();
    activityOpen = false;
    openTab = null;
    lastActive = null;
    triage.reset();
    sections.reset();
    aliases.clear();
    quotes.reset();
    bookmarks.reset();
    moderation.reset();
    profiles.reset();
    if (changeFeed) changeFeed.stop();
    if (enabled) api.setClientId?.(null);
    setFeedState('off');
  }

  function syncFeedState() {
    if (!changeFeed || !changeFeed.running) return setFeedState('off');
    setFeedState(changeFeed.paused ? 'paused' : 'live');
  }

  // ---------------------------------------------------------------- session

  let starting = null;
  function start() {
    const p = startSession().finally(() => {
      if (starting === p) starting = null;
    });
    starting = p;
    return p;
  }

  async function startSession() {
    running = true;
    const gen = session;
    if (state.side.status !== 'ok') {
      mutate((s) => {
        s.side.status = 'connecting';
      });
    }
    try {
      if (!api.hasToken()) await api.login();
      if (gen !== session) return;
      // Ticket mode: the password is gone from the API client; drop it from
      // the IRC client too and reconnect with fresh tickets instead.
      if (api.ticketMode) client.useTickets(() => api.ircTicket());
      // Encryption keys first: messages loaded below are decrypted as they arrive.
      if (e2ee) await e2ee.start(api.account || state.self.account);
      if (gen !== session) return;
      // Change feed: the cursor comes first, so a change made while the
      // lists below load is still reported.
      if (changeFeed && !changeFeed.running && (await changeFeed.prime()) && gen === session) {
        api.setClientId?.(changeFeed.clientId);
      }
      if (gen !== session) return;
      await loadInitial(gen);
      if (gen !== session) return;
      mutate((s) => {
        s.side.status = 'ok';
        s.side.error = null;
      });
      schedulePoll();
      scheduleReconcile();
      if (changeFeed) {
        changeFeed.setPaused(isHidden());
        changeFeed.start();
        syncFeedState();
      }
      // Channel details (archived flags, descriptions); best effort, needs the session up.
      moderation.loadDetails();
      // Profiles: best effort (an older sidecar answers 404 and nothing changes).
      profiles.refresh();
      // "Show link previews": best effort (404: an older sidecar, no previews).
      previewPrefs.load();
      // Drafts changed while the sidecar was away (or before a reload) go out now.
      for (const key of drafts.dirtyKeys()) syncDraft(key);
      // Channels whose history arrived before the API session was up.
      for (const c of state.conversations.values()) {
        if (c.type === 'channel' && c.joined && c.log.items.length) onSelfJoin({ channel: c.name });
      }
      onActivated(null);
      // Unreads or Threads opened while the sidecar was away: load them now.
      if (triage.store.unreads.open) triage.loadUnreads();
      if (triage.store.threads.open) triage.loadThreads();
      // Subscribes only if notifications are already allowed: never a prompt here.
      syncPush(gen);
    } catch (e) {
      if (gen !== session) return;
      log('api start failed', e && e.status);
      mutate((s) => {
        s.side.status = 'down';
        s.side.error = errorText(e);
      });
      scheduleRetry();
    }
  }

  async function loadInitial(gen) {
    const [people, dms, channels, gdms, serverDrafts] = await Promise.all([
      api.people(),
      api.dms(),
      api.channels(),
      listGroupDms(),
      fetchDrafts(),
    ]);
    if (gen !== session) return;
    if (serverDrafts) drafts.merge(currentDrafts(serverDrafts));
    publishDrafts();
    mutate((s) => {
      storePeople(s, people);
      s.side.members = new Set((channels?.channels || []).map(casefold));
    });
    storeGroupDms(gdms);
    for (const c of dms?.conversations || []) {
      if (c && c.peer && !state.conversations.has(casefold(c.peer))) {
        client.apply({ type: 'openDm', nick: c.peer, focus: false });
      }
    }
    // Group DMs are not in /v1/channels: rejoin them from their own list.
    const names = [...(channels?.channels || []), ...(gdms || []).map((g) => g.conv)];
    for (const name of names) {
      const conv = getConversation(state, name);
      if (!conv || !conv.joined) client.join(name, { focus: false });
    }
    client.refreshPresence();
    await refreshUnread(gen);
    await refreshActivityCount(gen);
    await refreshGroups(gen);
    await refreshNotify(gen);
    await refreshLevels(gen);
    await refreshFollowing(gen);
    if (gen === session) await sections.load();
    if (gen === session) loadPushDelivery();
    if (gen === session) await loadAliases(gen);
  }

  // ---------------------------------------------------------------- channel renames

  /** GET /v1/channels/renames: earlier names of your channels. Best effort (404: older sidecar). */
  async function loadAliases(gen = session) {
    if (typeof api.channelRenames !== 'function') return false;
    try {
      const data = await api.channelRenames();
      if (gen !== session) return false;
      aliases.load(data?.renames);
      return true;
    } catch (e) {
      if (e && e.status !== 404 && e.status !== 403) handleError(e, 'channel renames');
      return false;
    }
  }

  /** A conversation label with an earlier channel name mapped to the current one. */
  function currentLabel(label) {
    const p = parseConvLabel(label);
    if (!p || p.type !== 'channel') return label;
    const now_ = aliases.resolve(p.name);
    return now_ ? casefold(now_) : label;
  }

  /** Sidecar drafts saved under a channel's earlier name (not ingested yet) count under the new one. */
  function currentDrafts(list) {
    return (list || []).map((d) => (d && typeof d.conv === 'string' ? { ...d, conv: currentLabel(d.conv) } : d));
  }

  /**
   * A channel we know was renamed (RENAME, or a JOIN redirect). The client
   * state is already rekeyed; move what this module keeps per
   * conversation, then catch up with the sidecar once it has ingested the
   * rename (it lags the IRC line by a moment).
   */
  function onRenamed(ev) {
    const from = casefold(ev.from);
    const to = casefold(ev.to);
    aliases.add(ev.from, ev.to);
    if (from === to) {
      moderation.rekey(from, to, ev.to);
      return;
    }
    for (const [oldKey, newKey] of drafts.rename(from, to)) {
      const t = draftTimers.get(oldKey);
      if (t !== undefined) {
        timers.clearTimeout(t);
        draftTimers.delete(oldKey);
        scheduleDraftSync(newKey);
      }
      const chain = draftChains.get(oldKey);
      if (chain) {
        draftChains.delete(oldKey);
        draftChains.set(newKey, chain);
      }
    }
    publishDrafts();
    if (readTimers.has(from)) {
      timers.clearTimeout(readTimers.get(from));
      readTimers.delete(from);
    }
    if (liveBumps.has(from)) {
      liveBumps.set(to, liveBumps.get(from));
      liveBumps.delete(from);
    }
    memberWaits.delete(from);
    if (openTab && openTab.key === from) openTab = { ...openTab, key: to };
    if (lastActive === from) lastActive = to;
    sections.renameConv(from, to);
    bookmarks.rename(from, to, ev.to);
    moderation.rekey(from, to, ev.to);
    if (!ok()) return;
    const gen = session;
    waitMember(ev.to).then((member) => {
      if (member && gen === session) afterRenameIngested();
    });
  }

  /**
   * The sidecar has the rename (the `channel-rename` change, or our
   * membership under the new name showed up): reload what is keyed by
   * channel, so nothing is left under the earlier name.
   */
  async function afterRenameIngested() {
    if (!ok()) return;
    const gen = session;
    await loadAliases(gen);
    if (gen !== session) return;
    await fetchChannels();
    for (const [topic, runner] of topicRunners) {
      if (topic !== 'channel-rename' && topic !== 'profiles' && topic !== 'presence-dnd') runner.run(null);
    }
    await reconcileOpen();
    const conv = activeConversation(state);
    if (conv && conv.type === 'channel' && gen === session) scheduleRead(conv);
  }

  /** GET /v1/people: the directory, your own pause, and who else is paused. */
  function storePeople(s, people) {
    s.side.people = (people?.people || []).slice();
    s.side.notify.dndActive = Boolean(people?.dnd_active);
    s.side.paused = new Set((Array.isArray(people?.paused) ? people.paused : []).filter((n) => typeof n === 'string').map(casefold));
  }

  async function refreshPeople(gen = session) {
    const people = await api.people();
    if (gen !== session) return;
    const before = [...state.side.paused].sort().join(',');
    const after = (Array.isArray(people?.paused) ? people.paused : []).map((n) => casefold(String(n))).sort().join(',');
    const names = (people?.people || []).join(',');
    if (before === after && names === (state.side.people || []).join(',')) return;
    mutate((s) => storePeople(s, people));
  }

  /** GET /v1/notify-levels. Best effort: an older sidecar (404) keeps the defaults. */
  async function refreshLevels(gen = session) {
    let data;
    try {
      data = await api.notifyLevels();
    } catch (e) {
      if (!(e && e.status === 404)) log('api notify levels failed', e && e.status);
      return;
    }
    if (gen !== session) return;
    mutate((s) => {
      s.side.notifyLevels = new Map();
      for (const it of data?.levels || []) {
        const p = parseConvLabel(it?.conv);
        if (p && p.type === 'channel' && (it.level === LEVEL_ALL || it.level === LEVEL_MENTIONS)) {
          s.side.notifyLevels.set(p.key, { conv: it.conv, level: it.level });
        }
      }
      s.side.notifyLevelsRev += 1;
    });
  }

  /**
   * GET /v1/threads/following. Best effort: an older sidecar (404) leaves
   * the default rule alone (you wrote the root, replied, were mentioned, or
   * it is a 1:1 DM).
   */
  async function refreshFollowing(gen = session) {
    let data;
    try {
      data = await api.threadFollowing({ limit: 1000 });
    } catch (e) {
      if (!(e && e.status === 404)) log('api thread following failed', e && e.status);
      return;
    }
    if (gen !== session) return;
    mutate((s) => {
      const f = emptyFollow();
      for (const r of data?.roots || []) if (typeof r === 'string') f.roots.add(r);
      for (const r of data?.unfollowed || []) if (typeof r === 'string') f.unfollowed.add(r);
      f.loaded = true;
      f.rev = s.side.follow.rev + 1;
      s.side.follow = f;
    });
  }

  // ---------------------------------------------------------------- mute and do-not-disturb

  /**
   * GET /v1/mutes and /v1/preferences/notifications. Best effort: an older
   * sidecar without them (404) or a failure keeps what we have. Quiet hours
   * saved in another UTC offset (a DST switch) are re-sent in the current one.
   */
  async function refreshNotify(gen = session, { fixTz = true } = {}) {
    let mutes = null;
    let prefs = null;
    try {
      [mutes, prefs] = await Promise.all([api.mutes(), api.notificationPrefs()]);
    } catch (e) {
      if (!(e && e.status === 404)) log('api notify prefs failed', e && e.status);
      return;
    }
    if (gen !== session) return;
    mutate((s) => {
      s.side.mutes = new Map();
      for (const m of mutes?.mutes || []) {
        const p = parseConvLabel(m?.conv);
        if (p) s.side.mutes.set(p.key, { muteMentions: Boolean(m.mute_mentions) });
      }
      storePrefs(s, prefs);
    });
    // Never from a change hint: two devices in different offsets would
    // keep rewriting each other's quiet_tz.
    if (fixTz && prefs && quietTzStale(prefs, now())) {
      try {
        const fresh = await api.putNotificationPrefs({ quiet_tz: tzOffset(now()) });
        if (gen === session) mutate((s) => storePrefs(s, fresh));
      } catch (e) {
        log('api quiet_tz update failed', e && e.status);
      }
    }
  }

  function storePrefs(s, prefs) {
    if (!prefs) return;
    s.side.notify = { prefs, dndActive: Boolean(prefs.dnd_active), loaded: true };
  }

  async function setMuteState(conv, next) {
    if (!conv || !needApi()) return false;
    const key = conv.key;
    const before = state.side.mutes.get(key) || null;
    const apply = (v) => mutate((s) => {
      if (v) s.side.mutes.set(key, v);
      else s.side.mutes.delete(key);
    });
    apply(next);
    try {
      if (next) await api.mute(convLabel(conv), next.muteMentions);
      else await api.unmute(convLabel(conv));
      return true;
    } catch (e) {
      apply(before);
      client.toast(errorText(e));
      handleError(e, next ? 'mute' : 'unmute');
      return false;
    }
  }

  async function putPrefs(fields) {
    if (!needApi()) return false;
    const gen = session;
    try {
      const prefs = await api.putNotificationPrefs(fields);
      if (gen === session) mutate((s) => storePrefs(s, prefs));
      return true;
    } catch (e) {
      client.toast(errorText(e));
      handleError(e, 'notification prefs');
      return false;
    }
  }

  // ---------------------------------------------------------------- user groups

  /**
   * GET /v1/groups into state.side.groups. Best effort: a sidecar without
   * groups (404) or a failure keeps the defaults (no groups, threshold 20).
   */
  async function refreshGroups(gen = session) {
    let data = null;
    try {
      data = await api.groups();
    } catch (e) {
      if (!(e && e.status === 404)) log('api groups failed', e && e.status);
    }
    if (gen !== session) return;
    const list = (data?.groups || []).filter((g) => g && isGroupHandle(g.handle));
    const threshold = Number(data?.broadcast_confirm_threshold);
    mutate((s) => {
      s.side.groups = {
        list,
        index: groupIndex(list),
        canManage: Boolean(data?.can_manage),
        confirmThreshold: Number.isFinite(threshold) && threshold >= 0 ? threshold : DEFAULT_BROADCAST_CONFIRM,
        loaded: true,
      };
    });
  }

  function schedulePoll() {
    pollTimer = clearTimer(pollTimer);
    const gen = session;
    pollTimer = timers.setTimeout(async () => {
      pollTimer = null;
      if (gen !== session || !ok()) return;
      try {
        if (visible) client.refreshPresence();
        await refreshUnread(gen);
        await refreshActivityCount(gen);
        await refreshPeople(gen); // who is paused (do-not-disturb, quiet hours)
        if (hasGroupDms()) await fetchGroupDms(); // renames by other members
      } catch (e) {
        handleError(e, 'poll');
      }
      if (gen === session && ok()) schedulePoll();
    }, UNREAD_POLL_MS);
  }

  function scheduleReconcile() {
    reconcileTimer = clearTimer(reconcileTimer);
    const gen = session;
    reconcileTimer = timers.setTimeout(async () => {
      reconcileTimer = null;
      if (gen !== session || !ok()) return;
      await reconcileOpen();
      // Channel details (archived, descriptions) and the member panel's offline members.
      if (gen === session && ok()) await moderation.refresh();
      if (gen === session && ok()) await profiles.refresh();
      if (gen === session && ok()) scheduleReconcile();
    }, RECONCILE_MS);
  }

  /** Keep counts bumped live a moment ago; the sidecar catches up and a later refresh settles them. */
  function holdLiveUnread(entries, gen) {
    const out = [...entries];
    let held = false;
    for (const [key, at] of liveBumps) {
      const conv = state.conversations.get(key);
      if (!conv || now() - at >= UNREAD_HOLD_MS) {
        liveBumps.delete(key);
        continue;
      }
      const i = out.findIndex((e) => parseConvLabel(e.conv)?.key === key);
      const e = i >= 0 ? out[i] : { conv: convLabel(conv), unread: 0, mentions: 0, last_read: conv.lastRead };
      const unread = Number(e.unread) || 0;
      const mentions = Number(e.mentions) || 0;
      if (unread >= conv.unread && mentions >= conv.mentions) continue;
      held = true;
      const kept = { ...e, unread: Math.max(unread, conv.unread), mentions: Math.max(mentions, conv.mentions) };
      if (i >= 0) out[i] = kept;
      else out.push(kept);
    }
    if (held) {
      unreadHoldTimer = clearTimer(unreadHoldTimer);
      unreadHoldTimer = timers.setTimeout(async () => {
        unreadHoldTimer = null;
        if (gen !== session || !ok()) return;
        try {
          await refreshUnread(gen, true);
        } catch (e) {
          handleError(e, 'poll');
        }
      }, UNREAD_HOLD_MS);
    }
    return out;
  }

  async function refreshUnread(gen = session, hold = false) {
    const data = await api.unread();
    if (gen !== session) return;
    const entries = data?.conversations || [];
    client.apply({ type: 'unread', entries: hold ? holdLiveUnread(entries, gen) : entries, replace: true, createDms: true });
    const conv = activeConversation(state);
    if (conv && visible && !conv.manualUnread && conv.unread > 0) {
      snapshotDivider(conv);
      scheduleRead(conv);
    }
  }

  /** Remember where "New messages" goes before the unread count is cleared. */
  function snapshotDivider(conv) {
    if (conv.unread > 0 && !conv.divider) {
      mutate(() => {
        conv.divider = { lastRead: conv.lastRead, count: conv.unread };
      });
    }
  }

  async function refreshActivityCount(gen = session) {
    if (activityOpen) return;
    const data = await api.activity({ limit: 1 });
    if (gen !== session) return;
    mutate((s) => {
      s.side.activityUnread = Number(data?.unread) || 0;
    });
  }

  // ---------------------------------------------------------------- Web Push

  /** Subscribe this browser if allowed (`prompt` only from a user tap). */
  async function syncPush(gen, opts) {
    if (!push) return null;
    let status;
    try {
      status = await push.sync(opts);
    } catch (e) {
      log('push sync failed', e && e.message);
      status = 'error';
    }
    if (gen !== session) return null;
    mutate((s) => {
      s.side.push = status;
    });
    return status;
  }

  // ---------------------------------------------------------------- group DMs

  /** GET /v1/group-dms as a list; [] from a sidecar without group DMs (404). */
  async function listGroupDms() {
    try {
      const data = await api.groupDms();
      return (data?.group_dms || []).filter((g) => g && isGroupDmName(g.conv));
    } catch (e) {
      if (e && e.status === 404) return [];
      throw e;
    }
  }

  /** Keep the listed group DMs' metadata; their keys count as memberships. */
  function storeGroupDms(list, { replace = true } = {}) {
    mutate((s) => {
      const map = replace ? new Map() : s.side.groupDms;
      for (const g of list || []) map.set(casefold(g.conv), g);
      if (replace) {
        // Metadata of group DMs still open here survives a list that lags behind.
        for (const [k, g] of s.side.groupDms) {
          if (!map.has(k) && state.conversations.has(k)) map.set(k, g);
        }
        for (const k of [...s.side.members]) if (isGroupDmName(k) && !map.has(k)) s.side.members.delete(k);
      }
      for (const g of list || []) s.side.members.add(casefold(g.conv));
      s.side.groupDms = map;
    });
  }

  function storeGroupDm(g) {
    if (g && isGroupDmName(g.conv)) storeGroupDms([g], { replace: false });
  }

  function hasGroupDms() {
    for (const c of state.conversations.values()) if (isGroupDmName(c.name)) return true;
    return state.side.groupDms.size > 0;
  }

  /** Refresh group-DM metadata; resolves to the set of visible group-DM keys. */
  function fetchGroupDms() {
    if (!groupDmsFetch) {
      const gen = session;
      groupDmsFetch = listGroupDms().then(
        (list) => {
          groupDmsFetch = null;
          if (gen === session) storeGroupDms(list);
          return new Set(list.map((g) => casefold(g.conv)));
        },
        (e) => {
          groupDmsFetch = null;
          throw e;
        },
      );
    }
    return groupDmsFetch;
  }

  /** Metadata for a group DM just joined (an invite), once the sidecar has the JOIN. */
  async function loadGroupDm(name) {
    const gen = session;
    try {
      const g = await api.retrying(() => api.groupDm(name), { statuses: [404] });
      if (gen === session && getConversation(state, name)) storeGroupDm(g);
    } catch (e) {
      if (e.status !== 404) handleError(e, 'group dm');
    }
  }

  function selfNames() {
    return [state.self.account, state.self.nick];
  }

  function joinedNicks(conv) {
    return conv ? [...conv.members.values()].map((m) => m.nick) : [];
  }

  // ---------------------------------------------------------------- membership

  function fetchChannels() {
    if (!channelsFetch) {
      channelsFetch = api.channels().then(
        (data) => {
          channelsFetch = null;
          const set = new Set((data?.channels || []).map(casefold));
          mutate((s) => {
            // /v1/channels never lists group DMs: keep what their own list said.
            for (const k of s.side.members) if (isGroupDmName(k)) set.add(k);
            s.side.members = set;
          });
          return set;
        },
        (e) => {
          channelsFetch = null;
          throw e;
        },
      );
    }
    return channelsFetch;
  }

  /**
   * Resolve true once the sidecar has ingested our JOIN of `name`, polling
   * GET /v1/channels briefly. Channel routes answer 403/404 before that.
   */
  function waitMember(name) {
    const key = casefold(name);
    if (state.side.members.has(key)) return Promise.resolve(true);
    if (memberWaits.has(key)) return memberWaits.get(key);
    const gen = session;
    const p = (async () => {
      for (const delay of [0, ...INGEST_RETRY_MS]) {
        if (delay) await api.sleep(delay);
        const conv = getConversation(state, name);
        if (gen !== session || !conv || !conv.joined) return false;
        const set = isGroupDmName(name) ? await fetchGroupDms() : await fetchChannels();
        if (set.has(key)) return true;
      }
      return false;
    })()
      .catch((e) => {
        handleError(e, 'channels');
        return false;
      })
      .finally(() => {
        if (memberWaits.get(key) === p) memberWaits.delete(key);
      });
    memberWaits.set(key, p);
    return p;
  }

  // ---------------------------------------------------------------- drafts

  /** The caller's drafts from the sidecar, or null (an older sidecar answers 404). */
  async function fetchDrafts() {
    try {
      const data = await api.drafts();
      return Array.isArray(data?.drafts) ? data.drafts : null;
    } catch (e) {
      log('drafts fetch failed', e && e.status);
      if (e && (e.status === 0 || e.status >= 500)) throw e;
      return null;
    }
  }

  function publishDrafts() {
    mutate((s) => {
      s.side.drafts = drafts.list();
      s.side.draftsRev += 1;
    });
  }

  /** Sidecar label (`#chan` / `@peer`) for a conversation object or name. */
  function labelOf(convOrName) {
    if (!convOrName) return null;
    if (typeof convOrName === 'object') return convLabel(convOrName);
    const name = String(convOrName);
    if (name.startsWith('#')) return casefold(name);
    if (name.startsWith('@')) return `@${casefold(name.slice(1))}`;
    const conv = getConversation(state, name);
    return conv ? convLabel(conv) : `@${casefold(name)}`;
  }

  function scheduleDraftSync(key, delay = DRAFT_SYNC_MS) {
    const old = draftTimers.get(key);
    if (old !== undefined) timers.clearTimeout(old);
    draftTimers.set(
      key,
      timers.setTimeout(() => {
        draftTimers.delete(key);
        syncDraft(key);
      }, delay),
    );
  }

  /** Send one draft key's current state to the sidecar, after any request still in flight for it. */
  function syncDraft(key) {
    const prev = draftChains.get(key) || Promise.resolve();
    const p = prev.then(() => sendDraft(key));
    draftChains.set(key, p);
    p.finally(() => {
      if (draftChains.get(key) === p) draftChains.delete(key);
    });
    return p;
  }

  async function sendDraft(key) {
    if (!ok()) return false; // stays dirty; sent on the next session start
    const e = drafts.entry(key);
    if (!e || !e.dirty) return true;
    const text = e.text;
    // Too long for the sidecar: kept in this browser only.
    if (text && byteLength(text) > MAX_DRAFT_BYTES) return false;
    // A draft for a DM with encryption on stays on this device; a copy the
    // sidecar held from before is removed.
    if (e2ee && typeof e.conv === 'string' && e.conv.startsWith('@') && e2ee.dmOn(e.conv.slice(1))) {
      api.deleteDraft(e.conv, e.replyTo).catch(() => {});
      return false;
    }
    const gen = session;
    const acct = drafts.account;
    try {
      if (text) await api.putDraft(e.conv, text, e.replyTo);
      else await api.deleteDraft(e.conv, e.replyTo);
      if (gen !== session || drafts.account !== acct) return false;
      drafts.synced(key, text);
      return true;
    } catch (err) {
      if (gen !== session) return false;
      log('draft sync failed', err && err.status);
      // 4xx: this sidecar will not take it (too many, or no drafts route). Keep it local.
      if (!err || err.status === 0 || err.status >= 500 || err.status === 401) handleError(err, 'draft');
      return false;
    }
  }

  // ---------------------------------------------------------------- client events

  client.subscribe((_s, ev) => {
    try {
      switch (ev.type) {
        case 'change':
          onChange();
          break;
        case 'ready':
          if (enabled && hasCreds) start();
          break;
        case 'ticketRejected':
          // The stored session cannot sign in to IRC any more: revoke and forget it.
          if (enabled) api.logout();
          break;
        case 'incoming':
          onIncoming(ev);
          break;
        case 'reacted':
          onReacted(ev);
          break;
        case 'history':
          onHistory(ev);
          break;
        case 'quoted':
          requestQuote(getConversation(state, ev.target), ev.msg);
          break;
        case 'selfJoin':
          onSelfJoin(ev);
          break;
        case 'selfPart':
          onSelfPart(ev);
          break;
        case 'renamed':
          onRenamed(ev);
          break;
        default:
          break;
      }
    } catch (e) {
      log('features listener error', e);
    }
  });

  function onChange() {
    const status = state.connection.status;
    if ((status === 'failed' || status === 'idle') && (running || hasCreds)) {
      stop();
      hasCreds = false;
      api?.clear();
      return;
    }
    acceptGroupDmInvites();
    if (state.activeKey !== lastActive) {
      const prev = lastActive;
      lastActive = state.activeKey;
      Promise.resolve().then(() => onActivated(prev));
    }
  }

  /** Being added to a group DM needs no accept step: join it quietly. */
  function acceptGroupDmInvites() {
    const invites = state.invites.filter((i) => isGroupDmName(i.channel));
    if (!invites.length || !client.isReady()) return;
    for (const inv of invites) {
      client.dismissInvite(inv.id);
      const conv = getConversation(state, inv.channel);
      if (!conv || !conv.joined) client.join(inv.channel, { focus: false });
    }
  }

  function hasOthers(conv) {
    return conv.log.items.some((m) => m.kind !== 'system' && m.author && casefold(m.author) !== casefold(state.self.nick || ''));
  }

  function onActivated(prevKey) {
    const prev = prevKey ? state.conversations.get(prevKey) : null;
    const conv = activeConversation(state);
    mutate((s) => {
      if (prev && prev !== conv) {
        prev.divider = null;
        prev.manualUnread = false;
        prev.contextView = null;
      }
      if (s.side.thread && (!conv || s.side.thread.key !== conv.key)) s.side.thread = null;
      if (conv && conv.unread > 0 && !conv.divider) conv.divider = { lastRead: conv.lastRead, count: conv.unread };
    });
    if (openTab && (!conv || openTab.key !== conv.key)) openTab = null;
    // A DM to a name the sidecar does not know is not kept once you leave it.
    if (prev && prev !== conv && prev.type === 'dm' && state.side.people && !isPerson(prev.name) && !hasOthers(prev)) {
      client.leave(prev.name);
    }
    followBookmarks(conv);
    if (!conv || !ok()) return;
    if (conv.type === 'dm') {
      if (!isPerson(conv.name)) return;
      loadDmLatest(conv).then(() => scheduleRead(conv), (e) => handleError(e, 'dm'));
    } else {
      scheduleRead(conv);
      reconcileOpen();
    }
  }

  /**
   * A conversation for follow decisions: an object, an open conversation's
   * name, or a sidecar label (`#chan` / `@peer`; a conversation not open
   * here gets an empty stand-in, so only the follow sets decide).
   */
  function followConv(x) {
    if (!x) return null;
    if (typeof x === 'object') return x;
    const name = String(x);
    if (name.startsWith('#') || name.startsWith('@')) {
      const p = parseConvLabel(name);
      if (!p) return null;
      return state.conversations.get(p.key) || { key: p.key, name: p.name, type: p.type, log: { byMsgid: new Map(), items: [] } };
    }
    return getConversation(state, name);
  }

  /** The viewer's keywords (GET /v1/preferences/notifications), or []. */
  function keywords() {
    const k = state.side.notify.prefs?.keywords;
    return Array.isArray(k) ? k : [];
  }

  /** Whether the viewer follows the thread rooted at `root` in `conv` (core/notify-prefs.js). */
  function isFollowing(conv, root, { except = null } = {}) {
    if (!conv || !root) return false;
    const me = self();
    const rootMsg = conv.log.byMsgid.get(root) || null;
    return followsThread(state.side.follow, root, {
      dm: conv.type === 'dm',
      rootMine: Boolean(rootMsg && isAuthor(rootMsg, me)),
      rootMentionsMe: Boolean(rootMsg && mentionsMeDirectly(rootMsg.text, me)),
      replied: conv.log.items.some((m) => m !== except && m.replyTo === root && isAuthor(m, me)),
    });
  }

  /** A keyword match counts in channels and group DMs, for replies only in followed threads. */
  function keywordHit(conv, msg, follows) {
    if (conv.type !== 'channel' || (msg.replyTo && !follows)) return false;
    return matchesKeywords(msg.text, keywords());
  }

  /** The level of a channel or group DM for alerts; null for a 1:1 DM. */
  function levelOf(conv) {
    if (!conv || conv.type !== 'channel') return null;
    return effectiveLevel(state.side.notifyLevels.get(conv.key)?.level, {
      groupDm: isGroupDmName(conv.name),
      defaultLevel: state.side.notify.prefs?.notify_level,
    });
  }

  function onIncoming(ev) {
    const conv = getConversation(state, ev.target);
    const msg = ev.msg;
    if (!conv || !msg) return;
    const reply = Boolean(msg.replyTo);
    // Follow state as it was before this message (the sidecar decides the same way).
    const follows = reply ? isFollowing(conv, msg.replyTo, { except: msg }) : false;
    const keyword = keywordHit(conv, msg, follows);
    // Keyword matches count in the mentions badge, like the sidecar's `keyword` items.
    const mention = Boolean(ev.mention) || keyword;
    // A reply also sent to the conversation (`+dsc/broadcast`) counts as top-level.
    const top = !reply || Boolean(msg.broadcast);
    const here = conv.key === state.activeKey && visible && !conv.manualUnread;
    if (here) {
      scheduleRead(conv);
    } else if (top || mention) {
      client.apply({ type: 'bumpUnread', target: conv.name, mention, top });
      liveBumps.set(conv.key, now());
    }
    // Activity: mention-like items, and `reply` items for followers of the thread.
    if (mention || (reply && follows)) bumpActivity();
    if (msg.fileId && !msg.file && ok()) resolveFile(conv, msg);
    alertIncoming(conv, msg, { mention, follows });
    // Being @mentioned in a reply follows the thread (unless you unfollowed it).
    if (reply && mentionsMeDirectly(msg.text, self())) {
      mutate((s) => {
        noteFollow(s.side.follow, msg.replyTo, 'mention');
      });
    }
    // An open thread pane on screen reads its new replies.
    const t = state.side.thread;
    if (here && reply && t && t.key === conv.key && t.root === msg.replyTo) scheduleThreadRead(t.root);
    triage.onIncoming({ label: convLabel(conv), msg, mention });
  }

  /** POST /v1/threads/{root}/read, best effort (an older sidecar answers 404). */
  function markThreadRead(root) {
    if (!ok() || !root) return;
    api.threadRead(root).catch((e) => {
      if (e && e.status !== 404) handleError(e, 'thread read');
    });
  }

  function scheduleThreadRead(root) {
    const key = `thread\u001f${root}`;
    if (readTimers.has(key)) timers.clearTimeout(readTimers.get(key));
    readTimers.set(
      key,
      timers.setTimeout(() => {
        readTimers.delete(key);
        markThreadRead(root);
      }, THREAD_READ_DELAY_MS),
    );
  }

  // ---------------------------------------------------------------- desktop notifications

  /** 'unsupported' | 'prompt' | 'granted' | 'denied' for browser notifications. */
  function notifyPermission() {
    if (!Notif || typeof Notif.requestPermission !== 'function') return 'unsupported';
    const p = Notif.permission;
    return p === 'granted' || p === 'denied' ? p : 'prompt';
  }

  /** Ask for permission. Only ever called from enableNotifications() (a click). */
  function requestPermission() {
    return new Promise((resolve) => {
      try {
        // Older Safari takes a callback; the rest return a promise.
        const r = Notif.requestPermission(resolve);
        if (r && typeof r.then === 'function') r.then(resolve, () => resolve('error'));
      } catch {
        resolve('error');
      }
    }).then((perm) => {
      const status = perm === 'error' ? 'error' : notifyPermission();
      mutate((s) => {
        s.side.notifyPerm = status;
      });
      return status;
    });
  }

  /**
   * The alert kind for a new message from someone else in `conv`
   * (core/notify-prefs.js alertFor, the sidecar's push rule), or null.
   */
  function alertKindFor(conv, msg, { mention = false, follows = false } = {}) {
    if (msg.kind === 'notice' || isAuthor(msg, self())) return null;
    const prefs = state.side.notify.prefs;
    return alertFor({
      dm: conv.type === 'dm',
      reply: Boolean(msg.replyTo),
      broadcast: Boolean(msg.replyTo && msg.broadcast),
      mention,
      follows,
      notifyThreads: prefs?.notify_threads !== false,
      level: levelOf(conv) || LEVEL_MENTIONS,
      mute: muteOf(state.side.mutes, conv),
      dnd: features.dndActive(),
      desktopMode: prefs?.desktop_mode || 'all',
    });
  }

  /** A new message from someone else: tab-title dot and desktop notification. */
  function alertIncoming(conv, msg, flags) {
    const kind = alertKindFor(conv, msg, flags);
    if (!kind) return;
    if (!isHidden()) return;
    if (!state.side.tabAlert) {
      mutate((s) => {
        s.side.tabAlert = true;
      });
    }
    showNotification(conv, msg, kind);
  }

  function showNotification(conv, msg, kind) {
    if (notifyPermission() !== 'granted') return;
    if (state.side.push === 'on') return; // Web Push shows it (sw.js); never two
    const dm = conv.type === 'dm';
    const label = convLabel(conv);
    const from = msg.author || 'Someone';
    const title = dm ? from : `${from} in ${features.title(conv)}`;
    const text = alertPreview(msg.text);
    const body = msg.kind === 'action' ? `* ${from} ${text}` : text || alertBody(kind);
    const target = { conv: label, msgid: msg.msgid || null, root: msg.replyTo || null };
    let n;
    try {
      // Same tag as a Web Push for the conversation: a newer one replaces it.
      n = new Notif(title, { body, tag: `conv:${label}`, icon: '/icons/icon-192.png', data: target });
    } catch (e) {
      // Android Chrome allows only service worker notifications.
      log('notification failed', e && e.message);
      return;
    }
    n.onclick = (e) => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      try {
        n.close();
      } catch {
        // already gone
      }
      openNotification(target);
    };
  }

  /**
   * A desktop notification for a reminder that came due (core/reminders.js
   * reminderNotification), only while Web Push is off (otherwise sw.js shows
   * the `reminder` push). A click opens the message, or calls `onOpenLater`.
   * Returns whether one was shown.
   */
  function showReminderNotification(note, { onOpenLater = null } = {}) {
    if (!note || notifyPermission() !== 'granted') return false;
    if (state.side.push === 'on') return false;
    if (features.dndActive()) return false;
    let n;
    try {
      n = new Notif(note.title, { body: note.body, tag: note.tag, icon: '/icons/icon-192.png', data: note.target });
    } catch (e) {
      log('notification failed', e && e.message);
      return false;
    }
    n.onclick = (e) => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      try {
        n.close();
      } catch {
        // already gone
      }
      if (note.target) {
        openNotification(note.target);
      } else {
        focusWindow();
        if (onOpenLater) onOpenLater();
      }
    };
    return true;
  }

  /** A notification was clicked: focus the tab, open its conversation (and thread). */
  function openNotification(target) {
    focusWindow();
    const opened = features.openConversation(target.conv);
    if (opened && target.root) {
      const p = parseConvLabel(target.conv);
      const conv = p ? getConversation(state, p.name) : null;
      if (conv) features.openThread(conv.name, target.root);
    }
    if (onNotificationOpen) onNotificationOpen(target, opened);
    return opened;
  }

  function onReacted(ev) {
    if (isAuthor(ev.msg, self())) bumpActivity();
  }

  function bumpActivity() {
    if (activityOpen && ok()) {
      features.loadActivity();
      return;
    }
    mutate((s) => {
      s.side.activityUnread += 1;
    });
  }

  function onHistory(ev) {
    if (!ok() || !ev.msgids.length) return;
    if (!isChannelName(ev.target)) {
      resolvePending(getConversation(state, ev.target));
      return;
    }
    const gen = session;
    waitMember(ev.target).then((member) => {
      const conv = getConversation(state, ev.target);
      if (member && conv && gen === session) fetchTags(conv, ev.msgids);
    });
  }

  function onSelfJoin(ev) {
    if (!ok()) return;
    const gen = session;
    if (isGroupDmName(ev.channel) && !state.side.groupDms.has(casefold(ev.channel))) loadGroupDm(ev.channel);
    waitMember(ev.channel).then((member) => {
      const conv = getConversation(state, ev.channel);
      if (!member || !conv || gen !== session) return;
      const ids = loadedMsgids(conv);
      if (ids.length) fetchTags(conv, ids);
      if (conv.key === state.activeKey) scheduleRead(conv);
    });
  }

  function onSelfPart(ev) {
    const key = casefold(ev.channel);
    mutate((s) => {
      s.side.members.delete(key);
      s.side.groupDms.delete(key); // a group DM you left is gone from the sidebar
      if (s.side.thread && s.side.thread.key === key) s.side.thread = null;
    });
  }

  // ---------------------------------------------------------------- Android push delivery

  /** A delivery state from the app, checked field by field; null if malformed. */
  function deliveryState(d) {
    if (!d || typeof d !== 'object' || !DELIVERY_MODES.includes(d.mode)) return null;
    return {
      mode: d.mode,
      standard: d.standard === true,
      private: d.private === true,
      error: typeof d.error === 'string' && d.error ? d.error.slice(0, 40) : null,
      busy: false,
    };
  }

  async function loadPushDelivery() {
    if (!appPush || typeof appPush.delivery !== 'function') return null;
    try {
      const d = deliveryState(await appPush.delivery());
      if (d) {
        mutate((s) => {
          s.side.pushDelivery = { ...d, busy: Boolean(s.side.pushDelivery?.busy) };
        });
      }
      return d;
    } catch (e) {
      log('push delivery failed', e && e.message);
      return null;
    }
  }

  async function setPushDelivery(mode) {
    if (!appPush || typeof appPush.setDelivery !== 'function' || !DELIVERY_MODES.includes(mode)) return false;
    const cur = state.side.pushDelivery;
    if (cur?.busy) return false;
    if (cur && cur.mode === mode && state.side.push === 'on') return true;
    const setBusy = (busy, extra = {}) => mutate((s) => {
      s.side.pushDelivery = { ...(s.side.pushDelivery || { mode, standard: false, private: false }), ...extra, busy };
    });
    setBusy(true, { error: null });
    let status = null;
    try {
      // The old endpoint goes first: at the sidecar, then in the app.
      if (push && ok()) await push.disable();
      const d = deliveryState(await appPush.setDelivery(mode));
      if (!d || d.mode !== mode) throw new Error('rejected');
      setBusy(true, { ...d, error: null });
      if (push && ok()) status = await syncPush(session, { prompt: true });
      const after = (await loadPushDelivery()) || d;
      const error = status === null || status === 'on' ? null : after.error || (status === 'denied' ? 'denied' : 'failed');
      setBusy(false, { ...after, error });
      return status === 'on';
    } catch (e) {
      log('push delivery switch failed', e && e.message);
      const after = await loadPushDelivery();
      setBusy(false, { ...(after || {}), error: after?.error || 'failed' });
      return false;
    }
  }

  // ---------------------------------------------------------------- tags, DMs, reconcile

  function loadedMsgids(conv, n = RECONCILE_TAGS) {
    const ids = [];
    for (let i = conv.log.items.length - 1; i >= 0 && ids.length < n; i--) {
      const m = conv.log.items[i];
      if (m.msgid && m.kind !== 'system') ids.push(m.msgid);
    }
    return ids.reverse();
  }

  async function fetchTags(conv, msgids) {
    const gen = session;
    try {
      const items = await api.channelTags(conv.name, msgids);
      if (gen !== session) return;
      client.apply({ type: 'tagInfo', target: conv.name, items });
      resolvePending(conv);
    } catch (e) {
      handleError(e, 'tags');
    }
  }

  async function loadDmLatest(conv) {
    const gen = session;
    const data = await api.dmMessages(conv.name, { limit: DM_PAGE });
    if (gen !== session) return;
    client.apply({ type: 'apiPage', target: conv.name, kind: 'latest', messages: data?.messages || [], hasMore: Boolean(data?.has_more) });
    resolvePending(conv);
  }

  async function reconcileOpen() {
    const conv = activeConversation(state);
    if (!conv || !ok()) return;
    try {
      if (conv.type === 'channel') {
        if (state.side.members.has(conv.key)) {
          const ids = loadedMsgids(conv);
          if (ids.length) await fetchTags(conv, ids);
        }
      } else if (isPerson(conv.name)) {
        await loadDmLatest(conv);
      }
      const t = state.side.thread;
      if (t && t.key === conv.key && !t.loading) await loadThread(conv, t.root, { quiet: true });
      if (openTab && openTab.key === conv.key) {
        if (openTab.tab === 'files') await loadFiles(conv.name, { quiet: true });
        if (openTab.tab === 'pins') await loadPins(conv.name, { quiet: true });
      }
      if (bookmarks.key === conv.key) await bookmarks.refresh();
      else followBookmarks(conv);
    } catch (e) {
      handleError(e, 'reconcile');
    }
  }

  // ---------------------------------------------------------------- read markers

  function scheduleRead(conv, delay = READ_DELAY_MS) {
    if (!conv || conv.key !== state.activeKey || !visible || conv.manualUnread) return;
    if (conv.unread || conv.mentions) client.apply({ type: 'clearUnread', target: conv.name });
    if (!ok()) return;
    const key = conv.key;
    const seen = loadedMsgids(conv, 1)[0] || null;
    if (readTimers.has(key)) timers.clearTimeout(readTimers.get(key));
    readTimers.set(
      key,
      timers.setTimeout(() => {
        readTimers.delete(key);
        doRead(key, seen);
      }, delay),
    );
  }

  async function doRead(key, seen = null) {
    const conv = state.conversations.get(key);
    if (!conv || !ok() || conv.manualUnread || !visible) return;
    if (conv.type === 'channel' && !(await waitMember(conv.name))) return;
    if (conv.type === 'dm' && !isPerson(conv.name)) return;
    const gen = session;
    // Left before the marker was sent: mark only what was on screen.
    const left = conv.key !== state.activeKey;
    if (left && !seen) return;
    try {
      const entry = left ? await api.retrying(() => api.read(convLabel(conv), seen)) : await api.read(convLabel(conv));
      if (gen !== session || conv.manualUnread) return;
      if (conv.key !== state.activeKey) {
        client.apply({ type: 'unread', entries: entry ? [entry] : [] });
        return;
      }
      client.apply({ type: 'unread', entries: entry ? [{ ...entry, unread: 0, mentions: 0 }] : [] });
    } catch (e) {
      handleError(e, 'read');
    }
  }

  // ---------------------------------------------------------------- threads

  async function loadThread(conv, root, { quiet = false } = {}) {
    const gen = session;
    try {
      const data = await api.retrying(() => api.thread(root, { limit: THREAD_LIMIT }));
      if (gen !== session) return;
      client.apply({
        type: 'apiPage',
        target: conv.name,
        kind: 'detached',
        messages: [data.parent, ...(data.replies || [])].filter(Boolean),
      });
      mutate((s) => {
        const t = s.side.thread;
        if (t && t.root === root) {
          t.loading = false;
          t.error = null;
          t.hasMore = Boolean(data.has_more);
        }
        // The sidecar's follow state for this thread (absent on an older sidecar).
        const r = data.parent?.reply_to || data.parent?.msgid || root;
        if (typeof data.following === 'boolean' && !followPending.has(r)) noteFollow(s.side.follow, r, 'known', data.following);
      });
    } catch (e) {
      if (gen !== session) return;
      mutate((s) => {
        const t = s.side.thread;
        if (t && t.root === root) {
          t.loading = false;
          if (!quiet) t.error = e.status === 404 ? 'This thread is not available.' : errorText(e);
        }
      });
      if (e.status !== 404) handleError(e, 'thread');
    }
  }

  // ---------------------------------------------------------------- files

  async function resolveFile(conv, msg) {
    const id = msg.fileId;
    const known = fileIndex.get(id);
    if (known) {
      client.apply({ type: 'fileInfo', target: conv.name, msgid: msg.msgid, file: known });
      return;
    }
    const gen = session;
    try {
      if (conv.type === 'channel' && !(await waitMember(conv.name))) return;
      for (const delay of [0, ...INGEST_RETRY_MS]) {
        if (delay) await api.sleep(delay);
        if (gen !== session) return;
        const data = await api.files(convLabel(conv), { limit: 50 });
        for (const f of data?.files || []) fileIndex.set(f.id, f);
        const f = fileIndex.get(id);
        if (f) {
          client.apply({ type: 'fileInfo', target: conv.name, msgid: msg.msgid, file: f });
          return;
        }
      }
      // Not among the newest uploads: ask for the message itself.
      if (msg.msgid) {
        const ctx = await api.retrying(() => api.context(msg.msgid, { limit: 1 }));
        const m = (ctx?.messages || []).find((x) => x.msgid === msg.msgid);
        if (m && m.file && gen === session) client.apply({ type: 'fileInfo', target: conv.name, msgid: msg.msgid, file: m.file });
      }
    } catch (e) {
      handleError(e, 'file');
    }
  }

  async function uploadOne(conv, file) {
    uploadSeq += 1;
    const id = `up${uploadSeq}`;
    const name = uploadName(file, now());
    const gen = session;
    mutate((s) => {
      s.side.uploads.push({ id, key: conv.key, name, size: file.size, status: 'uploading', error: null });
    });
    try {
      if (conv.type === 'channel') await waitMember(conv.name);
      const info = await api.retrying(() => api.upload(convLabel(conv), name, file), { statuses: [404] });
      if (gen !== session) return null;
      fileIndex.set(info.id, info);
      mutate((s) => {
        s.side.uploads = s.side.uploads.filter((u) => u.id !== id);
      });
      client.sendFile(conv.name, info, fileMessageUrl(config.apiUrl, info, location));
      if (openTab && openTab.key === conv.key && openTab.tab === 'files') loadFiles(conv.name, { quiet: true });
      return info;
    } catch (e) {
      if (gen !== session) return null;
      const why = e.status === 413 ? `"${name}" is too large to upload.` : `Could not upload "${name}". ${errorText(e)}`;
      mutate((s) => {
        const u = s.side.uploads.find((x) => x.id === id);
        if (u) {
          u.status = 'error';
          u.error = why;
        }
      });
      if (e.status !== 413) handleError(e, 'upload');
      return null;
    }
  }

  async function loadList(which, convName, fetcher, { quiet = false } = {}) {
    const conv = getConversation(state, convName);
    if (!conv) return;
    if (!ok()) {
      mutate((s) => {
        s.side[which] = { key: conv.key, items: [], hasMore: false, loading: false, error: NOTICES.needsApi, loaded: false };
      });
      return;
    }
    const gen = session;
    const mine = ++listGen[which];
    mutate((s) => {
      const cur = s.side[which];
      const keep = cur.key === conv.key;
      s.side[which] = { key: conv.key, items: keep ? cur.items : [], hasMore: false, loading: !quiet || !keep, error: null, loaded: keep && cur.loaded };
    });
    try {
      if (conv.type === 'channel' && !(await waitMember(conv.name))) throw Object.assign(new Error('not a member yet'), { status: 403 });
      const items = await fetcher(conv);
      if (gen !== session || mine !== listGen[which]) return;
      mutate((s) => {
        if (s.side[which].key !== conv.key) return;
        s.side[which] = { key: conv.key, items, hasMore: false, loading: false, error: null, loaded: true };
      });
    } catch (e) {
      if (gen !== session || mine !== listGen[which]) return;
      mutate((s) => {
        if (s.side[which].key !== conv.key) return;
        s.side[which].loading = false;
        s.side[which].error = errorText(e);
      });
      handleError(e, which);
    }
  }

  /** Apply a confirmed save change to the current list, even if it was reloaded meanwhile. */
  function changeSaves(apply) {
    const reloading = state.side.saves.loading;
    savesGen++;
    mutate((s) => apply(s.side.saves));
    if (reloading) features.loadSaves();
  }

  function loadFiles(convName, opts) {
    return loadList(
      'files',
      convName,
      async (conv) => {
        const data = await api.files(convLabel(conv), { limit: 100 });
        for (const f of data?.files || []) fileIndex.set(f.id, f);
        return data?.files || [];
      },
      opts,
    );
  }

  function loadPins(convName, opts) {
    return loadList(
      'pins',
      convName,
      async (conv) => {
        const data = await api.pins(convLabel(conv));
        const pins = data?.pins || [];
        // Keep the open conversation's pin marks in step with the list.
        client.apply({ type: 'tagInfo', target: conv.name, items: pins.map((p) => ({ msgid: p.message.msgid, pinned: true })) });
        return pins;
      },
      opts,
    );
  }

  // ---------------------------------------------------------------- public API

  function needApi() {
    if (ok()) return true;
    client.toast(NOTICES.needsApi);
    return false;
  }

  function highlight(conv, msgid, where) {
    highlightSeq += 1;
    const seq = highlightSeq;
    mutate((s) => {
      s.side.highlight = { key: conv.key, msgid, where, seq };
    });
  }

  const features = {
    enabled,
    client,
    state,
    /** Custom sidebar sections (core/sections.js createSectionStore). */
    sections,
    /** The open conversation's bookmark bar (core/bookmarks.js). */
    bookmarks,
    /** Kick, ban, operators, channel settings, archived channels (core/moderation.js). */
    moderation,
    profiles,

    /**
     * Sign in to IRC with the password, holding it in memory for the sidecar
     * login. If the sidecar mints IRC tickets, the password is dropped once
     * that login answers and only the bearer token is stored: sessionStorage,
     * or localStorage with `remember` ("Stay signed in").
     */
    signIn(account, password, { remember = false } = {}) {
      resumeSeq += 1; // a resume still in flight must not override this
      const started = client.signIn(account, password);
      if (started) {
        drafts.load(String(account).trim());
        publishDrafts();
      }
      if (started && enabled) {
        api.setCredentials(account, password, { remember });
        hasCreds = true;
      }
      return started;
    },

    /**
     * After a reload: sign back in with the stored token and a fresh IRC
     * ticket. Resolves true when IRC sign-in started, false when there is no
     * usable stored session (show the login form).
     */
    async resume() {
      if (!enabled) return false;
      const mine = ++resumeSeq;
      let r = null;
      try {
        r = await api.resume();
      } catch (e) {
        log('resume failed', e && e.status);
        return false;
      }
      if (mine !== resumeSeq || !r) return false;
      const started = client.signIn(r.account, r.ticket, { refresh: () => api.ircTicket() });
      if (started) {
        hasCreds = true;
        drafts.load(r.account);
        publishDrafts();
      }
      return started;
    },

    signOut() {
      resumeSeq += 1;
      const had = running || hasCreds || (enabled && api.hasToken());
      const pushed = Boolean(push && state.side.push === 'on');
      stop();
      hasCreds = false;
      // Encryption keys stay in this browser unless the person chose to
      // remove them (app.js asks, then calls e2ee.forget()).
      if (e2ee) e2ee.stop();
      // Drafts the sidecar holds leave this browser; unsent ones wait for the next sign-in.
      drafts.forgetSynced();
      mutate((s) => {
        s.side.push = null;
      });
      if (enabled && had) {
        // Drop this browser's push subscription with the old token before it
        // is revoked, so a shared device stops getting this account's pushes.
        api.logout(pushed ? { before: (via) => push.disable({ via }) } : undefined);
      } else if (enabled) {
        api.logout(); // clears any stored session; revokes it if there is one
      }
      client.signOut();
    },

    // ---- Web Push
    /** The push state (core/push.js PUSH_STATES), or null before it is known. */
    pushStatus: () => state.side.push || null,

    /** "Enable notifications" was tapped: ask for permission, then subscribe. */
    enablePush() {
      if (!push || !ok()) return Promise.resolve(state.side.push || null);
      return syncPush(session, { prompt: true });
    },

    // ---- desktop notifications
    /** 'unsupported' | 'prompt' | 'granted' | 'denied' (browser notification permission). */
    notifyPermission,
    showReminderNotification,

    /**
     * "Enable notifications" was clicked: the only place permission is asked.
     * With Web Push available this subscribes too (push states); otherwise
     * it resolves the permission ('granted', 'denied', 'prompt', 'error').
     */
    enableNotifications() {
      if (push && ok() && (typeof push.supported !== 'function' || push.supported())) {
        return features.enablePush().then((status) => {
          mutate((s) => {
            s.side.notifyPerm = notifyPermission();
          });
          return status;
        });
      }
      if (notifyPermission() !== 'prompt') return Promise.resolve(notifyPermission());
      return requestPermission();
    },

    /** A DM or mention arrived while the tab was hidden (tab-title dot). */
    tabAlert: () => Boolean(state.side.tabAlert),

    /** The tab is visible again: drop the tab-title dot. */
    clearTabAlert() {
      if (!state.side.tabAlert) return;
      mutate((s) => {
        s.side.tabAlert = false;
      });
    },

    /** Open a notification target {conv, root?}: focus, conversation, thread. */
    openNotification,

    /** The browser replaced the subscription (service worker message): register again. */
    resyncPush() {
      if (!push || !ok()) return Promise.resolve(null);
      return syncPush(session);
    },

    /**
     * Open a conversation by its label (#channel or @peer), for a
     * notification click. False when it cannot be opened yet (a channel
     * not joined), so the caller can try again later.
     */
    /**
     * Whether the viewer may rename `conv` ({ok, error}): channel operators,
     * not group messages or archived channels, on a server with the cap.
     */
    canRename(conv) {
      const c = typeof conv === 'string' ? getConversation(state, conv) : conv;
      return canRename(c, {
        op: Boolean(c && moderation.isOp(c)),
        archived: Boolean(c && c.type === 'channel' && moderation.isArchived(c)),
        cap: client.hasCap(RENAME_CAP),
      });
    },

    /**
     * Rename `conv` to what the operator typed: {ok: true, name} once
     * RENAME is sent (the channel follows when the server echoes it), or
     * {ok: false, error} in plain words.
     */
    renameChannel(conv, input, reason = '') {
      const c = typeof conv === 'string' ? getConversation(state, conv) : conv;
      const allowed = features.canRename(c);
      if (!allowed.ok) return allowed;
      const res = checkNewName(c.name, input, { maxLen: Number(state.isupport?.CHANNELLEN) || 50 });
      if (!res.ok) return res;
      const known = getConversation(state, res.name);
      if (known && known !== c && known.joined) return { ok: false, error: `The name ${res.name} is already taken. Pick another name.` };
      if (!client.rename(c.name, res.name, reason)) return { ok: false, error: 'You are not connected. Try again in a moment.' };
      return { ok: true, name: res.name };
    },

    /** The current name for a channel label or name that may be an earlier name; else it unchanged. */
    resolveChannel(label) {
      return currentLabel(label);
    },

    openConversation(label) {
      const p = parseConvLabel(currentLabel(label));
      if (!p) return false;
      if (p.type === 'channel') {
        const conv = state.conversations.get(p.key);
        if (!conv || !conv.joined) return false;
        client.setActive(conv.name);
        return true;
      }
      return Boolean(client.openDm(p.name));
    },

    /**
     * The page is going away. Password mode: revoke the token without
     * waiting. Ticket mode keeps it (it is stored so a reload can resume);
     * Sign out revokes it.
     */
    pageHide() {
      if (enabled && api.hasToken() && !api.persistent) api.logout({ keepalive: true });
    },

    /**
     * Run `fn(groups)` for each batch of change hints, groups being
     * Map(topic -> Set of conv labels | null); for data the UI loads itself
     * (custom emoji, scheduled messages). Returns an unsubscribe function.
     */
    onChanges(fn) {
      changeListeners.add(fn);
      return () => changeListeners.delete(fn);
    },

    setVisible(v) {
      const was = visible;
      visible = Boolean(v);
      // A hidden page closes its long poll (browsers allow few connections
      // per host); visible again, it resumes from the same cursor.
      if (changeFeed) {
        changeFeed.setPaused(isHidden());
        syncFeedState();
      }
      if (visible && !was) {
        const conv = activeConversation(state);
        if (conv) {
          snapshotDivider(conv);
          scheduleRead(conv);
        }
      }
    },

    // ---- user groups and broadcasts
    /** Re-read GET /v1/groups (after a change elsewhere). */
    refreshGroups: () => (enabled && ok() ? refreshGroups() : Promise.resolve()),
    /** User groups for autocomplete: [{handle, description, members}]. */
    groups: () => state.side.groups.list,
    /** groupIndex() map for highlighting group mentions. */
    groupIndex: () => state.side.groups.index,
    /** Member count at which @channel / @everyone asks first (0 = never). */
    broadcastConfirmThreshold: () => state.side.groups.confirmThreshold,

    // ---- mute and do-not-disturb
    /** {muted, muteMentions} for a conversation object. */
    muteOf: (conv) => muteOf(state.side.mutes, conv),
    /** Mute a conversation; with `muteMentions`, mentions still notify. */
    mute: (conv, { muteMentions = false } = {}) => setMuteState(conv, { muteMentions: Boolean(muteMentions) }),
    unmute: (conv) => setMuteState(conv, null),
    /** The stored notification preferences, or null before they load. */
    notificationPrefs: () => state.side.notify.prefs,
    /** Do-not-disturb or quiet hours right now (the crescent). */
    dndActive() {
      const prefs = state.side.notify.prefs;
      return prefs ? prefsDndActive(prefs, now()) : Boolean(state.side.notify.dndActive);
    },
    /** Apply a DND preset from DND_PRESETS (`30m`, `1h`, `2h`, `tomorrow`, `quiet`). */
    pauseNotifications(id) {
      const body = dndPresetBody(id, now());
      return body ? putPrefs(body) : Promise.resolve(false);
    },
    /** End do-not-disturb (quiet hours stay). */
    resumeNotifications: () => putPrefs({ dnd_until: null }),
    /** Turn quiet hours off. */
    clearQuietHours: () => putPrefs({ quiet_start: null, quiet_end: null, quiet_tz: null }),

    // ---- notification settings, levels, keywords, following
    /** The viewer's keywords (for highlighting and alerts). */
    keywords,
    /**
     * Save the Notification settings dialog (core/notify-prefs.js
     * settingsBody). Resolves {ok} or {ok: false, error} with text for the
     * dialog; nothing is toasted.
     */
    async saveNotificationSettings(body) {
      if (!ok()) return { ok: false, error: NOTICES.needsApi };
      const gen = session;
      try {
        const prefs = await api.putNotificationPrefs(body);
        if (gen === session) mutate((s) => storePrefs(s, prefs));
        return { ok: true };
      } catch (e) {
        handleError(e, 'notification prefs');
        return { ok: false, error: errorText(e) };
      }
    },
    /** Re-read preferences, mutes, and levels (the settings dialog opened). */
    async refreshNotifySettings() {
      if (!ok()) return;
      const gen = session;
      await refreshNotify(gen);
      await refreshLevels(gen);
    },
    /**
     * A channel's or group DM's level: {override, effective, groupDm}, or
     * null for a 1:1 DM (no level: DMs always alert).
     */
    notifyLevelOf(conv) {
      if (!conv || conv.type !== 'channel') return null;
      return {
        override: state.side.notifyLevels.get(conv.key)?.level || null,
        effective: levelOf(conv),
        groupDm: isGroupDmName(conv.name),
      };
    },
    /** Set (`all` | `mentions`) or with null remove a conversation's level. */
    async setNotifyLevel(conv, level) {
      if (!conv || conv.type !== 'channel' || !needApi()) return false;
      const key = conv.key;
      const label = convLabel(conv);
      const before = state.side.notifyLevels.get(key) || null;
      const next = level === LEVEL_ALL || level === LEVEL_MENTIONS ? { conv: label, level } : null;
      const apply = (v) => mutate((s) => {
        if (v) s.side.notifyLevels.set(key, v);
        else s.side.notifyLevels.delete(key);
        s.side.notifyLevelsRev += 1;
      });
      apply(next);
      try {
        if (next) await api.putNotifyLevel(label, level);
        else await api.deleteNotifyLevel(label);
        return true;
      } catch (e) {
        apply(before);
        client.toast(e && e.status === 404 && !next ? NOTICES.levelsOld : errorText(e));
        handleError(e, 'notify level');
        return false;
      }
    },
    /** Conversations with a level override or a mute, for the settings dialog. */
    notifyExceptions: () => notifyExceptions({ levels: state.side.notifyLevels, mutes: state.side.mutes, title: (l) => features.title(l) }),
    /** Back to the defaults for one exception row: no level override, no mute. */
    async resetException(row) {
      if (!row || !needApi()) return false;
      const p = parseConvLabel(row.conv);
      const conv = (p && state.conversations.get(p.key)) || (p ? { key: p.key, name: p.name, type: p.type } : null);
      if (!conv) return false;
      let done = true;
      if (row.level) {
        const before = state.side.notifyLevels.get(row.key) || null;
        mutate((s) => {
          s.side.notifyLevels.delete(row.key);
          s.side.notifyLevelsRev += 1;
        });
        try {
          await api.deleteNotifyLevel(row.conv);
        } catch (e) {
          mutate((s) => {
            if (before) s.side.notifyLevels.set(row.key, before);
            s.side.notifyLevelsRev += 1;
          });
          client.toast(errorText(e));
          handleError(e, 'notify level');
          done = false;
        }
      }
      if (row.muted) done = (await setMuteState(conv, null)) && done;
      return done;
    },

    /** Whether you follow the thread rooted at `root` in a conversation (object, name, or label). */
    isFollowing(convOrName, root) {
      return isFollowing(followConv(convOrName), root);
    },
    /**
     * Follow (`follow` true) or unfollow a thread: PUT / DELETE
     * /v1/threads/{root}/follow. Optimistic; rolled back with a toast on
     * failure. Following also marks the replies read.
     */
    async setFollowing(convOrName, root, follow) {
      const conv = followConv(convOrName);
      if (!conv || !root || !needApi()) return false;
      const f = state.side.follow;
      const before = { roots: f.roots.has(root), unfollowed: f.unfollowed.has(root), off: f.off.has(root) };
      const was = isFollowing(conv, root);
      const want = Boolean(follow);
      followPending.add(root);
      mutate((s) => {
        noteFollow(s.side.follow, root, want);
      });
      triage.setFollowing(root, want);
      const gen = session;
      try {
        const item = await (want ? api.followThread(root) : api.unfollowThread(root));
        if (gen !== session) return false;
        const now = typeof item?.following === 'boolean' ? item.following : want;
        mutate((s) => {
          noteFollow(s.side.follow, root, now);
        });
        triage.setFollowing(root, now);
        return true;
      } catch (e) {
        if (gen !== session) return false;
        mutate((s) => {
          const g = s.side.follow;
          for (const k of ['roots', 'unfollowed', 'off']) {
            if (before[k]) g[k].add(root);
            else g[k].delete(root);
          }
          g.rev += 1;
        });
        triage.setFollowing(root, was);
        client.toast(e && e.status === 404 ? NOTICES.followOld : errorText(e));
        handleError(e, 'follow');
        return false;
      } finally {
        followPending.delete(root);
      }
    },

    /** Whether `nick` is in do-not-disturb or quiet hours (GET /v1/people `paused`). */
    isPaused(nick) {
      if (!nick) return false;
      const k = casefold(nick);
      if ([state.self.nick, state.self.account].some((n) => n && casefold(n) === k)) return features.dndActive();
      return state.side.paused.has(k);
    },

    // ---- Android app: notification delivery
    /** {mode, standard, private, error, busy} inside the Android app; null elsewhere. */
    pushDelivery: () => state.side.pushDelivery,
    /** Ask the app for its delivery state again. */
    loadPushDelivery,
    /**
     * Switch delivery (`standard` | `private`): delete this device's
     * subscription at the sidecar (DELETE /v1/push/subscribe/{id}) and in the
     * app, switch, and subscribe again. Resolves true when notifications are
     * on afterwards. A failure stays on the chosen mode and sets `error`.
     */
    setPushDelivery,

    isOk: ok,
    isPerson,
    isOwn: (msg) => isAuthor(msg, self()),

    // ---- forward
    /** Forward is offered for a sent chat line while the sidecar is up. */
    canForward: (msg) => ok() && canForwardMessage(msg),

    /** Conversations to forward to, filtered by `query` (see forward.js). */
    forwardTargets(query = '') {
      // An archived channel takes no new messages.
      const convs = [...state.conversations.values()].filter((c) => !(c.type === 'channel' && moderation.isArchived(c)));
      // People without an open DM can receive a forward too.
      const me = casefold(state.self.account || state.self.nick || '');
      for (const name of state.side.people || []) {
        const key = casefold(name);
        if (key !== me && !state.conversations.has(key)) convs.push({ type: 'dm', name });
      }
      // A DM with encryption on takes no forwards yet (the copy would be plain).
      const open = convs.filter((c) => !(c.type === 'dm' && client.e2eeMode && client.e2eeMode(c.name) !== 'plain'));
      return forwardTargets(open, { query, title: (c) => features.title(c) });
    },

    /**
     * Forward `msg` to the conversation `label` (`#chan` or `@peer`) with an
     * optional note. {ok: true, title} or {ok: false, error}.
     */
    forward(msg, label, note = '') {
      if (!ok()) return { ok: false, error: NOTICES.needsApi };
      if (!canForwardMessage(msg)) return { ok: false, error: 'That message cannot be forwarded.' };
      const p = parseConvLabel(label);
      if (!p) return { ok: false, error: 'Pick a conversation.' };
      const conv = getConversation(state, p.name);
      if (p.type === 'channel' && !(conv && conv.joined)) return { ok: false, error: `You are not in ${features.title(label)}.` };
      if (conv && conv.type === 'channel' && moderation.isArchived(conv)) return { ok: false, error: `${features.title(conv)} is archived.` };
      // A note over the server's multiline limit stays in the dialog.
      const check = client.checkMessage(conv ? conv.name : p.name, note);
      if (!check.ok) return { ok: false, error: check.error };
      if (!client.sendForward(conv ? conv.name : p.name, msg.msgid, note)) return { ok: false, error: 'Not connected to chat right now. Try again in a moment.' };
      return { ok: true, title: features.title(label) };
    },

    // ---- group DMs
    /** Group-DM metadata for a channel name, or null. */
    groupDm(name) {
      return isGroupDmName(name) ? state.side.groupDms.get(casefold(name)) || null : null;
    },

    /** {label, people, count, named} for a group DM conversation (or name). */
    groupDmInfo(convOrName) {
      const conv = typeof convOrName === 'string' ? getConversation(state, convOrName) : convOrName;
      const name = typeof convOrName === 'string' ? convOrName : conv?.name;
      return groupDmInfo(features.groupDm(name), joinedNicks(conv), selfNames());
    },

    /** Joined group DMs, for the sidebar's direct messages. */
    groupDmList() {
      return [...state.conversations.values()].filter((c) => c.type === 'channel' && isGroupDmName(c.name));
    },

    /**
     * What to show for a conversation or a sidecar conv label: a group DM's
     * label (never `#gdm-…`), a DM peer's name, or `#channel`.
     */
    title(convOrLabel) {
      if (!convOrLabel) return '';
      if (typeof convOrLabel !== 'string') {
        return isGroupDmName(convOrLabel.name) ? features.groupDmInfo(convOrLabel).label : convOrLabel.name;
      }
      const p = parseConvLabel(convOrLabel);
      if (!p) return convOrLabel;
      if (p.type === 'dm') return p.name;
      if (isGroupDmName(p.name)) return features.groupDmInfo(getConversation(state, p.name)?.name || p.name).label;
      return getConversation(state, p.name)?.name || p.name;
    },

    /**
     * New message to `people` (account names; yourself is ignored). One
     * person opens the 1:1 DM. Two or more create (or reuse) a group DM,
     * join its +i channel, and invite the others at once.
     * Resolves {ok: true, name, group} or {ok: false, error}.
     */
    async startConversation(people, { displayName = '' } = {}) {
      const mine = new Set(selfNames().filter(Boolean).map(casefold));
      const seen = new Set();
      const others = [];
      for (const raw of people || []) {
        const n = String(raw || '').trim().replace(/^@/, '');
        const k = casefold(n);
        if (!n || mine.has(k) || seen.has(k)) continue;
        seen.add(k);
        others.push(n);
      }
      if (!others.length) return { ok: false, error: 'Pick someone to message.' };
      if (others.length > GROUP_DM_MAX_OTHERS) {
        return { ok: false, error: `A group message can include up to ${GROUP_DM_MAX_OTHERS} other people.` };
      }
      if (others.length < GROUP_DM_MIN_OTHERS) {
        const name = client.openDm(others[0]);
        return name ? { ok: true, name, group: false } : { ok: false, error: 'That is not a valid name.' };
      }
      if (starting && !ok()) await starting;
      if (!ok()) return { ok: false, error: NOTICES.needsApi };
      if (!client.isReady()) return { ok: false, error: 'Not connected to chat right now. Try again in a moment.' };
      const gen = session;
      let g;
      try {
        g = await api.createGroupDm(others, displayName);
      } catch (e) {
        if (e.status !== 400) handleError(e, 'create group dm');
        return { ok: false, error: errorText(e) };
      }
      if (gen !== session || !g || !isGroupDmName(g.conv)) return { ok: false, error: 'Something went wrong.' };
      storeGroupDm(g);
      const conv = getConversation(state, g.conv);
      if (conv && conv.joined) client.setActive(conv.name);
      else client.join(g.conv, { focus: true, isPrivate: true });
      // INVITE right behind the JOIN: the server handles them in order.
      const here = getConversation(state, g.conv);
      for (const m of g.members || []) {
        const k = casefold(m);
        if (mine.has(k) || (here && here.members.has(k))) continue;
        client.invite(m, g.conv);
      }
      return { ok: true, name: g.conv, group: true };
    },

    /** Rename a group DM; '' clears back to the participant list. {ok, error}. */
    async renameGroupDm(name, displayName) {
      if (!isGroupDmName(name)) return { ok: false, error: 'That is not a group message.' };
      if (!needApi()) return { ok: false, error: NOTICES.needsApi };
      try {
        const g = await api.renameGroupDm(casefold(name), String(displayName ?? '').trim());
        storeGroupDm(g);
        return { ok: true };
      } catch (e) {
        if (e.status !== 400 && e.status !== 404) handleError(e, 'rename group dm');
        return { ok: false, error: errorText(e) };
      }
    },

    /** Invite more people to a group DM (they join without an accept step). Returns how many. */
    addToGroupDm(name, people) {
      const conv = getConversation(state, name);
      if (!conv || !conv.joined || !isGroupDmName(conv.name)) return 0;
      const mine = new Set(selfNames().filter(Boolean).map(casefold));
      let n = 0;
      for (const raw of people || []) {
        const p = String(raw || '').trim().replace(/^@/, '');
        if (!p || mine.has(casefold(p)) || conv.members.has(casefold(p))) continue;
        if (client.invite(p, conv.name)) n += 1;
      }
      return n;
    },

    /** Thread replies stay out of the timeline only when threads can be opened. */
    threadsOn: () => enabled && state.side.status !== 'off' && state.side.status !== 'down',

    timeline(conv) {
      return timelineItems(conv.log, { threads: features.threadsOn() });
    },

    // ---- history paging (channels: CHATHISTORY; DMs: sidecar)
    loadOlder(name) {
      const conv = getConversation(state, name);
      if (!conv) return false;
      if (conv.type === 'channel') return client.loadOlder(name);
      if (!features.canLoadOlder(name) || conv.log.loadingOlder) return false;
      const before = oldestMsgid(conv.log);
      if (!before) return false;
      const gen = session;
      mutate(() => {
        conv.log.loadingOlder = true;
        conv.log.rev++;
      });
      api.dmMessages(conv.name, { before, limit: DM_PAGE }).then(
        (data) => {
          if (gen !== session) return;
          client.apply({ type: 'apiPage', target: conv.name, kind: 'before', messages: data?.messages || [], hasMore: Boolean(data?.has_more) });
        },
        (e) => {
          if (gen !== session) return;
          mutate(() => {
            conv.log.loadingOlder = false;
            if (e.status === 404 || e.status === 400) conv.log.reachedStart = true; // do not retry a bad cursor
            conv.log.rev++;
          });
          handleError(e, 'dm page');
        },
      );
      return true;
    },

    canLoadOlder(name) {
      const conv = getConversation(state, name);
      if (!conv) return false;
      if (conv.type === 'channel') return client.canLoadOlder(name);
      return ok() && isPerson(conv.name) && conv.log.apiLoaded && !conv.log.reachedStart;
    },

    // ---- threads
    openThread(convName, root) {
      const conv = getConversation(state, convName);
      if (!conv || !root) return;
      mutate((s) => {
        s.side.thread = { key: conv.key, root, loading: true, error: null, hasMore: false };
      });
      if (!ok()) {
        mutate((s) => {
          s.side.thread.loading = false;
          s.side.thread.error = NOTICES.needsApi;
        });
        return;
      }
      loadThread(conv, root);
      // Opening the pane reads the thread (its Threads entry loses the dot).
      markThreadRead(root);
      triage.threadOpened(root);
    },

    closeThread() {
      mutate((s) => {
        s.side.thread = null;
      });
    },

    /** Send a reply in the open thread; `broadcast` also sends it to the conversation. */
    replyInThread(text, { broadcast = false } = {}) {
      const t = state.side.thread;
      const conv = t && state.conversations.get(t.key);
      if (!conv) return 0;
      return client.sendMessage(conv.name, text, { replyTo: t.root, broadcast: Boolean(broadcast) });
    },

    // ---- reactions, edits, deletes
    toggleReaction(convName, msg, reaction) {
      if (!msg || !msg.msgid) return false;
      const me = state.self.account || state.self.nick;
      return client.react(convName, msg.msgid, reaction, { remove: hasReacted(msg, reaction, me) });
    },

    editMessage(convName, msg, text) {
      if (!msg || !msg.msgid || !features.isOwn(msg)) return false;
      return client.editMessage(convName, msg.msgid, text);
    },

    deleteMessage(convName, msg) {
      if (!msg || !msg.msgid || !features.isOwn(msg)) return false;
      return client.deleteMessage(convName, msg.msgid);
    },

    // ---- link previews (core/previews.js)
    /** The per-account "Show link previews" setting (enabled, available, shown, set). */
    previewPrefs,
    /** Whether message cards are rendered now. */
    previewsShown: () => previewPrefs.shown,
    /** Whether the menu offers "Remove link previews" for `msg`. */
    canRemovePreviews: (msg) => ok() && canRemovePreviews(msg, features.isOwn(msg)),

    async setLinkPreviews(on) {
      if (!needApi()) return false;
      const r = await previewPrefs.set(on);
      if (!r.ok) client.toast(r.error);
      return r.ok;
    },

    /** Object URL for a preview image, or null while it loads (or without one). */
    previewImageUrl(p) {
      if (!p || !p.imageId || !ok()) return null;
      return previewBlobs.get(p.imageId);
    },

    previewImageFailed: (p) => Boolean(p && p.imageId && previewBlobs.failed(p.imageId)),

    /** The author removes the link previews of their message. */
    async removePreviews(convName, msg) {
      const conv = getConversation(state, convName);
      if (!conv || !msg || !features.canRemovePreviews(msg) || !needApi()) return false;
      try {
        await api.removePreviews(msg.msgid);
        client.apply({ type: 'tagInfo', target: conv.name, items: [{ msgid: msg.msgid, previews: [] }] });
        client.toast(PREVIEW_NOTICES.removed, 'info');
        return true;
      } catch (e) {
        client.toast(e.status === 403 ? PREVIEW_NOTICES.notAuthor : PREVIEW_NOTICES.removeFailed);
        handleError(e, 'remove previews');
        return false;
      }
    },

    // ---- pins and saves
    async setPinned(convName, msg, pinned) {
      const conv = getConversation(state, convName);
      if (!conv || !msg?.msgid || !moderation.allowed(conv) || !needApi()) return false;
      try {
        await api.retrying(() => (pinned ? api.pin(msg.msgid) : api.unpin(msg.msgid)), { statuses: [404] });
        client.apply({ type: 'pinned', target: conv.name, msgid: msg.msgid, pinned });
        if (state.side.pins.key === conv.key) loadPins(conv.name, { quiet: true });
        return true;
      } catch (e) {
        client.toast(e.status === 404 ? 'That message is not available to pin yet.' : errorText(e));
        handleError(e, 'pin');
        return false;
      }
    },

    async saveForLater(msg) {
      if (!msg?.msgid || !needApi()) return false;
      try {
        await api.retrying(() => api.save(msg.msgid), { statuses: [404] });
        client.toast('Saved for later.', 'info');
        if (state.side.saves.loaded) features.loadSaves();
        return true;
      } catch (e) {
        client.toast(errorText(e));
        handleError(e, 'save');
        return false;
      }
    },

    async loadSaves({ more = false } = {}) {
      if (!ok()) return;
      const cur = state.side.saves;
      const before = more && cur.items.length ? cur.items[cur.items.length - 1].id : undefined;
      const gen = session;
      const mine = ++savesGen;
      mutate((s) => {
        s.side.saves.loading = true;
        s.side.saves.error = null;
      });
      try {
        const data = await api.saves({ before, limit: SAVES_PAGE });
        if (gen !== session || mine !== savesGen) return;
        mutate((s) => {
          const items = data?.saves || [];
          s.side.saves = { key: null, items: more ? [...s.side.saves.items, ...items] : items, hasMore: Boolean(data?.has_more), loading: false, error: null, loaded: true };
        });
      } catch (e) {
        if (gen !== session || mine !== savesGen) return;
        mutate((s) => {
          s.side.saves.loading = false;
          s.side.saves.error = errorText(e);
        });
        handleError(e, 'saves');
      }
    },

    async setSaveDone(item, done) {
      if (!needApi()) return false;
      try {
        const data = await api.save(item.message.msgid, done);
        const value = data && typeof data.done === 'boolean' ? data.done : Boolean(done);
        item.done = value;
        changeSaves((list) => {
          for (const x of list.items) if (x.message.msgid === item.message.msgid) x.done = value;
        });
        return true;
      } catch (e) {
        client.toast(errorText(e));
        handleError(e, 'save');
        return false;
      }
    },

    async removeSave(item) {
      if (!needApi()) return false;
      try {
        await api.unsave(item.message.msgid);
        changeSaves((list) => {
          list.items = list.items.filter((x) => x.message.msgid !== item.message.msgid);
        });
        return true;
      } catch (e) {
        client.toast(errorText(e));
        handleError(e, 'unsave');
        return false;
      }
    },

    // ---- unread
    // ---- drafts and sent
    /** Draft text for a conversation (object or name) and optional thread root, or ''. */
    draft(convOrName, replyTo = null) {
      const label = labelOf(convOrName);
      return label ? drafts.text(label, replyTo) : '';
    },

    /** Whether the main composer of a conversation has a draft (the sidebar pencil). */
    hasDraft(convOrName) {
      return Boolean(features.draft(convOrName));
    },

    /**
     * The composer text changed: store it now, send it to the sidecar after
     * DRAFT_SYNC_MS of quiet. '' (after a send, or erased) deletes the draft.
     */
    setDraft(convOrName, text, replyTo = null) {
      const label = labelOf(convOrName);
      if (!label || !drafts.account) return false;
      const r = drafts.set(label, replyTo, text);
      if (!r.changed) return false;
      // Re-render only when a draft appears or goes away (the pencil), not per keystroke.
      if (r.had !== r.has) publishDrafts();
      if (enabled) scheduleDraftSync(r.key);
      return true;
    },

    /** Non-empty drafts, most recently changed first: {key, conv, replyTo, text, ts}. */
    draftList: () => drafts.list(),

    /** Delete a draft from the Drafts list (DELETE /v1/drafts at once). */
    async deleteDraft(item) {
      if (!item || !drafts.account) return false;
      const r = drafts.set(item.conv, item.replyTo || null, '');
      if (!r.changed) return false;
      publishDrafts();
      const t = draftTimers.get(r.key);
      if (t !== undefined) timers.clearTimeout(t);
      draftTimers.delete(r.key);
      if (enabled) await syncDraft(r.key);
      return true;
    },

    /** Open a draft's conversation (and thread). False when it cannot be opened yet. */
    openDraft(item) {
      if (!item || !features.openConversation(item.conv)) return false;
      if (item.replyTo) {
        const p = parseConvLabel(item.conv);
        const conv = p && state.conversations.get(p.key);
        if (conv) features.openThread(conv.name, item.replyTo);
      }
      return true;
    },

    /** Send every unsynced draft now (tests, and before the page goes away). */
    flushDrafts() {
      for (const t of draftTimers.values()) timers.clearTimeout(t);
      draftTimers.clear();
      return Promise.all(drafts.dirtyKeys().map((k) => syncDraft(k)));
    },

    /** GET /v1/sent: the caller's own recent messages, newest first. */
    async loadSent({ more = false } = {}) {
      if (!ok()) return;
      const cur = state.side.sent;
      const before = more && cur.items.length ? cur.items[cur.items.length - 1].id : undefined;
      const gen = session;
      const mine = ++sentGen;
      mutate((s) => {
        s.side.sent.loading = true;
        s.side.sent.error = null;
      });
      try {
        const data = await api.sent({ before, limit: SENT_PAGE });
        if (gen !== session || mine !== sentGen) return;
        mutate((s) => {
          const items = data?.sent || [];
          s.side.sent = { key: null, items: more ? [...s.side.sent.items, ...items] : items, hasMore: Boolean(data?.has_more), loading: false, error: null, loaded: true };
        });
      } catch (e) {
        if (gen !== session || mine !== sentGen) return;
        mutate((s) => {
          s.side.sent.loading = false;
          s.side.sent.error = errorText(e);
        });
        handleError(e, 'sent');
      }
    },

    async markUnread(convName, msg) {
      const conv = getConversation(state, convName);
      if (!conv || !msg?.msgid || !needApi()) return false;
      mutate(() => {
        conv.manualUnread = true;
      });
      try {
        const entry = await api.retrying(() => api.markUnread(convLabel(conv), msg.msgid), { statuses: [404] });
        client.apply({ type: 'unread', entries: entry ? [entry] : [] });
        return true;
      } catch (e) {
        client.toast(errorText(e));
        handleError(e, 'unread');
        return false;
      }
    },

    // ---- Activity
    async loadActivity({ more = false } = {}) {
      if (!ok()) return;
      const cur = state.side.activity;
      const before = more && cur.items.length ? cur.items[cur.items.length - 1].id : undefined;
      const gen = session;
      mutate((s) => {
        s.side.activity.loading = true;
        s.side.activity.error = null;
      });
      try {
        const data = await api.activity({ before, limit: ACTIVITY_PAGE });
        if (gen !== session) return;
        mutate((s) => {
          const items = data?.items || [];
          s.side.activity = { key: null, items: more ? [...s.side.activity.items, ...items] : items, hasMore: Boolean(data?.has_more), loading: false, error: null, loaded: true };
          s.side.activityUnread = Number(data?.unread) || 0;
        });
        if (activityOpen && Number(data?.unread) > 0) {
          await api.activityRead();
          if (gen !== session) return;
          mutate((s) => {
            s.side.activityUnread = 0;
          });
        }
      } catch (e) {
        if (gen !== session) return;
        mutate((s) => {
          s.side.activity.loading = false;
          s.side.activity.error = errorText(e);
        });
        handleError(e, 'activity');
      }
    },

    openActivity() {
      activityOpen = true;
      return features.loadActivity();
    },

    closeActivity() {
      activityOpen = false;
    },

    // ---- search
    async search(query, { more = false } = {}) {
      const q = more ? state.side.search.query : String(query || '').trim();
      if (!isSearchable(q)) {
        mutate((s) => {
          s.side.search = { query: q, results: [], hasMore: false, loading: false, error: 'Type something to search for.' };
        });
        return;
      }
      // An unknown has: value: the sidecar would answer 400; say which one.
      const badFilter = searchQueryError(q);
      if (badFilter) {
        searchSeq += 1;
        mutate((s) => {
          s.side.search = { query: q, results: [], hasMore: false, loading: false, error: badFilter };
        });
        return;
      }
      if (!ok()) {
        mutate((s) => {
          s.side.search = { query: q, results: [], hasMore: false, loading: false, error: NOTICES.needsApi };
        });
        return;
      }
      searchSeq += 1;
      const seq = searchSeq;
      const offset = more ? state.side.search.results.length : 0;
      mutate((s) => {
        s.side.search = { query: q, results: more ? s.side.search.results : [], hasMore: false, loading: true, error: null };
      });
      try {
        const data = await api.search(q, { limit: SEARCH_PAGE, offset });
        if (seq !== searchSeq) return;
        mutate((s) => {
          s.side.search.results = [...s.side.search.results, ...(data?.results || [])];
          s.side.search.hasMore = Boolean(data?.has_more);
          s.side.search.loading = false;
        });
      } catch (e) {
        if (seq !== searchSeq) return;
        const why =
          e.status === 400
            ? `Search could not run: ${e.message}`
            : e.status === 404
              ? 'Search could not run: that conversation does not exist or you are not in it.'
              : errorText(e);
        mutate((s) => {
          s.side.search.loading = false;
          s.side.search.error = why;
        });
        if (e.status !== 400 && e.status !== 404) handleError(e, 'search');
      }
    },

    // ---- jumping to a message (search, Activity, Later, Pins)
    // `quiet`: no toasts (a permalink shows its own single error).
    // `context`: a /context response already fetched for this msgid.
    async jumpTo(label, msgid, { quiet = false, context = null } = {}) {
      const p = parseConvLabel(label);
      if (!p || !msgid) return false;
      let conv = state.conversations.get(p.key);
      if (p.type === 'channel') {
        if (!conv || !conv.joined) {
          if (!quiet) client.toast(`You are not in ${features.title(label)}.`);
          return false;
        }
        client.setActive(conv.name);
      } else {
        if (!client.openDm(p.name)) return false;
        conv = getConversation(state, p.name);
      }
      const known = conv.log.byMsgid.get(msgid);
      if (known && !known.detached) {
        if (known.replyTo) {
          features.openThread(conv.name, known.replyTo);
          highlight(conv, msgid, 'thread');
        } else {
          mutate(() => {
            conv.contextView = null;
          });
          highlight(conv, msgid, 'main');
        }
        return true;
      }
      if (quiet ? !ok() : !needApi()) return false;
      const gen = session;
      try {
        const data =
          context && context.msgid === msgid && Array.isArray(context.messages)
            ? context
            : await api.retrying(() => api.context(msgid, { limit: CONTEXT_LIMIT }), { statuses: [404] });
        if (gen !== session) return false;
        const list = data?.messages || [];
        const at = list.findIndex((m) => m.msgid === msgid);
        const anchor = list[at];
        if (anchor && anchor.reply_to) {
          client.apply({ type: 'apiPage', target: conv.name, kind: 'detached', messages: [anchor] });
          features.openThread(conv.name, anchor.reply_to);
          highlight(conv, msgid, 'thread');
          return true;
        }
        // The context window is itself contiguous, so if it overlaps what the
        // timeline already shows, merging it leaves no gap.
        const contiguous =
          !timelineItems(conv.log).length ||
          list.some((m) => {
            const x = conv.log.byMsgid.get(m.msgid);
            return x && !x.detached;
          });
        client.apply({ type: 'apiPage', target: conv.name, kind: contiguous ? 'merge' : 'detached', messages: list });
        mutate(() => {
          conv.contextView = contiguous ? null : { anchor: msgid, msgids: list.filter((m) => !m.reply_to).map((m) => m.msgid) };
        });
        highlight(conv, msgid, 'main');
        return true;
      } catch (e) {
        if (!quiet) client.toast(e.status === 404 ? 'That message is no longer available.' : errorText(e));
        if (e.status !== 404) handleError(e, 'context');
        return false;
      }
    },

    /**
     * The context around a message, for a permalink: one request, no retry
     * (a 404 is final). Throws the ApiError; rejects when the sidecar is off.
     */
    async messageContext(msgid) {
      if (!ok()) throw new Error('sidecar unavailable');
      try {
        return await api.context(msgid, { limit: CONTEXT_LIMIT });
      } catch (e) {
        if (e && e.status !== 404 && e.status !== 403 && e.status !== 400) handleError(e, 'context');
        throw e;
      }
    },

    jumpToLatest(convName) {
      const conv = getConversation(state, convName);
      if (!conv) return;
      mutate((s) => {
        conv.contextView = null;
        if (s.side.highlight && s.side.highlight.key === conv.key) s.side.highlight = null;
      });
    },

    // ---- files
    async uploadFiles(convName, files) {
      const conv = getConversation(state, convName);
      if (!conv || !moderation.allowed(conv) || !needApi()) return [];
      if (client.e2eeMode && client.e2eeMode(conv.name) !== 'plain') {
        // Files are not encrypted yet: never upload one into an encrypted DM.
        client.apply({ type: 'toast', text: 'Files cannot be sent encrypted yet.' });
        return [];
      }
      const out = [];
      for (const f of files || []) out.push(await uploadOne(conv, f));
      return out;
    },

    dismissUpload(id) {
      mutate((s) => {
        s.side.uploads = s.side.uploads.filter((u) => u.id !== id);
      });
    },

    /** Object URL for an inline image, or null while it loads. */
    blobUrl(file) {
      if (!file || !ok()) return null;
      return blobs.get(file.id);
    },

    blobFailed: (file) => Boolean(file && blobs.failed(file.id)),

    /** The file bytes, for a download link. */
    fetchFile(file) {
      return api.fileBlob(file.id);
    },

    async deleteFile(file) {
      if (!file || !needApi()) return false;
      try {
        await api.deleteFile(file.id);
        fileIndex.delete(file.id);
        const p = parseConvLabel(file.conv);
        const conv = p && state.conversations.get(p.key);
        if (conv) {
          client.apply({ type: 'fileInfo', target: conv.name, fileId: file.id, file: null });
          if (state.side.files.key === conv.key) loadFiles(conv.name, { quiet: true });
        }
        return true;
      } catch (e) {
        client.toast(e.status === 403 ? 'Only the person who uploaded a file can delete it.' : errorText(e));
        handleError(e, 'delete file');
        return false;
      }
    },

    /** The conversation tab changed: 'messages' | 'files' | 'pins'. */
    setTab(convName, tab) {
      const conv = getConversation(state, convName);
      openTab = conv ? { key: conv.key, tab } : null;
      if (!conv) return;
      if (tab === 'files') loadFiles(conv.name);
      if (tab === 'pins') loadPins(conv.name);
    },

    loadFiles,
    loadPins,

    // ---- Home triage: Unreads (Catch Up) and Threads (core/triage.js)
    triage,
    openUnreads: (opts) => triage.openUnreads(opts),
    closeUnreads: () => triage.closeUnreads(),
    openThreads: () => triage.openThreads(),
    closeThreads: () => triage.closeThreads(),

    /** Open a thread from the Threads view: its conversation, then the pane. */
    openThreadOf(label, root) {
      if (!features.openConversation(label)) {
        client.toast(`You are not in ${features.title(label)}.`);
        return false;
      }
      const conv = convOfLabel(label);
      if (conv) features.openThread(conv.name, root);
      return true;
    },
  };

  // Actions taken while the sidecar session is still opening wait for it.
  for (const name of ['openThread', 'setPinned', 'saveForLater', 'loadSaves', 'setSaveDone', 'removeSave',
    'loadSent', 'markUnread', 'loadActivity', 'search', 'jumpTo', 'messageContext', 'uploadFiles', 'deleteFile', 'setTab', 'openUnreads', 'openThreads']) {
    const fn = features[name];
    features[name] = (...args) => {
      if (!starting || ok()) return fn.apply(features, args);
      const gen = session;
      return starting.then(() => (gen === session ? fn.apply(features, args) : undefined));
    };
  }

  Object.defineProperty(features, '_debug', {
    value: {
      get session() {
        return session;
      },
      get running() {
        return running;
      },
      reconcileOpen,
      refreshUnread,
      waitMember,
      fileIndex,
      quotes,
      blobs,
      previewBlobs,
      drafts,
      draftKey,
      side,
    },
  });

  return features;
}
