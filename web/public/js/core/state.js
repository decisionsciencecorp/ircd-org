// Client state and the reducer that keeps it current.
//
// reduce(state, action) mutates `state` in place and bumps state.rev so the UI
// can tell something changed. Actions are plain objects produced by the
// controller from IRC lines or user intent.

import { casefold, isChannelName } from './irc.js';
import {
  addReaction,
  applyDelete,
  applyEdit,
  applyInfo,
  isGroupDmName,
  mergeApiMessages,
  parseConvLabel,
  removeReaction,
  resolveRoot,
} from './meta.js';
import {
  addHistory,
  addMessage,
  addSystem,
  createLog,
  failLatestOwn,
  failPending,
  reconcileEcho,
} from './messages.js';
import { applyTyping, clearTyper, createTypers, pruneTypers } from './typing.js';
import { renameState } from './rename.js';
import { emptyFollow, noteFollow } from './notify-prefs.js';

export function createState() {
  return {
    rev: 0,
    connection: { status: 'idle', error: null, retryInMs: null },
    self: { nick: null, account: null, away: false, awayMessage: null },
    caps: [],
    isupport: {},
    users: new Map(), // key -> {nick, away, awayMessage, account}
    conversations: new Map(), // key -> conversation
    activeKey: null,
    invites: [], // {id, channel, from}
    directory: { loading: false, items: [], rev: 0 },
    toasts: [], // {id, text, level}
    registeredOnce: false, // true after the first 001 of this sign-in
    seq: 0,
    side: createSide(),
    typing: createTypers(), // who is typing where (see typing.js); never persisted
  };
}

/** Sidecar-backed state (features.js owns it; see docs/TESTING.md). */
export function createSide() {
  const list = () => ({ key: null, items: [], hasMore: false, loading: false, error: null, loaded: false });
  return {
    status: 'off', // off | connecting | ok | down
    people: null, // configured account names, once loaded
    members: new Set(), // channel keys the sidecar confirmed membership of
    groupDms: new Map(), // '#gdm-…' key -> group DM object from GET /v1/group-dms
    // GET /v1/groups: user groups for @handle mentions, and the @channel /
    // @everyone confirm threshold. `index` is core/text.js groupIndex(list).
    groups: { list: [], index: new Map(), canManage: false, confirmThreshold: 20, loaded: false },
    activityUnread: 0,
    activity: list(),
    saves: list(),
    sent: list(), // GET /v1/sent, for Drafts & sent
    drafts: [], // non-empty drafts (core/drafts.js list()), refreshed with each draftsRev bump
    draftsRev: 0, // bumps when a draft appears, goes away, or the sidecar copy merges in
    files: list(),
    pins: list(),
    search: { query: '', results: [], hasMore: false, loading: false, error: null },
    thread: null, // {key, root, loading, error}
    highlight: null, // {key, msgid, where: 'main'|'thread', seq}
    uploads: [], // {id, key, name, size, status: 'uploading'|'error', error}
    blobRev: 0,
    triageRev: 0, // core/triage.js store revision (Unreads and Threads views)
    sectionsRev: 0, // core/sections.js store revision (custom sidebar sections)
    bookmarksRev: 0, // core/bookmarks.js revision (the open conversation's bookmark bar)
    moderationRev: 0, // core/moderation.js revision (channel details, offline members)
    profilesRev: 0, // core/profiles.js revision (display names, avatars, statuses)
    previewsRev: 0, // link previews: the "show link previews" setting and preview images
    // Change feed (core/changes.js): 'off' | 'live' | 'paused' (page hidden).
    changeFeed: 'off',
    // Mutes (GET /v1/mutes and the `muted` flags of GET /v1/unread):
    // conversation key -> {muteMentions}. See core/notify-prefs.js.
    mutes: new Map(),
    // GET /v1/preferences/notifications; `dndActive` is from GET /v1/people.
    notify: { prefs: null, dndActive: false, loaded: false },
    // GET /v1/notify-levels: conversation key -> {conv, level} (`all` | `mentions`).
    notifyLevels: new Map(),
    notifyLevelsRev: 0,
    // Thread follow state (GET /v1/threads/following, the thread route's
    // `following`, and your own replies); see core/notify-prefs.js followsThread.
    follow: emptyFollow(),
    // GET /v1/people `paused`: casefolded names in do-not-disturb or quiet hours.
    paused: new Set(),
    // The Android app's notification delivery choice ({mode, standard,
    // private, error}), or null outside the app (core/features.js).
    pushDelivery: null,
    // A DM or mention arrived while the tab was hidden (and passed mute and
    // do-not-disturb): the tab title shows a dot until the tab is seen.
    tabAlert: false,
    // Browser notification permission after the last explicit request.
    notifyPerm: null,
  };
}

function newConversation(name, type) {
  return {
    key: casefold(name),
    name,
    type, // 'channel' | 'dm'
    joined: false,
    topic: '',
    modes: new Set(['n', 't']), // ircd default for new channels until 324 says otherwise
    modesLoaded: false, // a 324 has arrived: `modes` (and the archived flag `A`) is the server's
    // Ban masks (MODE #c b): null until asked; {loading, masks} after.
    // Live +b / -b keep a loaded list current (core/moderation.js).
    bans: null,
    members: new Map(), // key -> {nick, op}
    namesBuffer: null,
    log: createLog(),
    unread: 0,
    mentions: 0,
    lastRead: null,
    divider: null, // {lastRead, count} captured when opened unread
    manualUnread: false, // "Mark unread": do not auto-mark read until reopened
    contextView: null, // {anchor, msgids} when showing a jump that is not contiguous
    ghost: false, // DM to a name the sidecar does not know
  };
}

export function ensureConversation(state, name, type = isChannelName(name) ? 'channel' : 'dm') {
  const key = casefold(name);
  let c = state.conversations.get(key);
  if (!c) {
    c = newConversation(name, type);
    state.conversations.set(key, c);
  }
  return c;
}

export function getConversation(state, name) {
  return name ? state.conversations.get(casefold(name)) || null : null;
}

export function ensureUser(state, nick) {
  const key = casefold(nick);
  let u = state.users.get(key);
  if (!u) {
    u = { nick, away: false, awayMessage: null, account: null, offline: true };
    state.users.set(key, u);
  } else if (u.nick !== nick) {
    u.nick = nick; // case change
  }
  return u;
}

export function isSelf(state, nick) {
  return Boolean(nick && state.self.nick && casefold(nick) === casefold(state.self.nick));
}

/**
 * Parse a MODE change string with its arguments, using CHANMODES/PREFIX from ISUPPORT.
 * Returns [{add, mode, param}].
 */
export function parseModeChanges(modeStr, args, isupport = {}) {
  const chanmodes = String(isupport.CHANMODES || 'b,,,nti').split(',');
  const [typeA = '', typeB = '', typeC = ''] = chanmodes;
  const prefixMatch = /^\(([^)]*)\)/.exec(String(isupport.PREFIX || '(o)@'));
  const prefixModes = prefixMatch ? prefixMatch[1] : 'o';
  const out = [];
  let add = true;
  let argi = 0;
  for (const ch of String(modeStr || '')) {
    if (ch === '+') add = true;
    else if (ch === '-') add = false;
    else {
      let param = null;
      const takes =
        typeA.includes(ch) || typeB.includes(ch) || prefixModes.includes(ch) || (add && typeC.includes(ch));
      if (takes && argi < args.length) param = args[argi++];
      out.push({ add, mode: ch, param });
    }
  }
  return out;
}

function toast(state, text, level = 'error') {
  state.seq += 1;
  state.toasts.push({ id: state.seq, text, level });
  if (state.toasts.length > 5) state.toasts.shift();
}

function pickActive(state) {
  if (state.activeKey && state.conversations.has(state.activeKey)) return;
  const chans = channelList(state);
  state.activeKey = chans.length ? chans[0].key : dmList(state)[0]?.key || null;
}

function removeMember(conv, nick) {
  conv.members.delete(casefold(nick));
}

function forEachChannelWith(state, nick, fn) {
  const key = casefold(nick);
  for (const c of state.conversations.values()) {
    if (c.type === 'channel' && c.members.has(key)) fn(c);
  }
}

/** Apply one action. Returns the state. */
export function reduce(state, action) {
  const a = action;
  switch (a.type) {
    case 'connection':
      state.connection = { status: a.status, error: a.error || null, retryInMs: a.retryInMs ?? null };
      if (a.status === 'failed' || a.status === 'idle') state.registeredOnce = false;
      if (a.status !== 'ready') state.typing.clear();
      if (a.status === 'disconnected' || a.status === 'reconnecting') {
        for (const c of state.conversations.values()) {
          c.joined = false;
          c.namesBuffer = null;
          failPending(c.log);
        }
      }
      break;

    case 'signedIn':
      state.self = { nick: a.nick, account: a.account, away: false, awayMessage: null };
      break;

    case 'registered':
      state.registeredOnce = true;
      state.self.nick = a.nick;
      state.caps = [...(a.caps || [])];
      state.isupport = { ...(a.isupport || {}) };
      state.self.away = false;
      state.self.awayMessage = null;
      break;

    case 'isupport':
      state.isupport = { ...state.isupport, ...a.tokens };
      break;

    case 'reset': {
      const fresh = createState();
      Object.assign(state, fresh, { rev: state.rev });
      break;
    }

    case 'join': {
      const conv = ensureConversation(state, a.channel, 'channel');
      if (conv.name !== a.channel && isSelf(state, a.nick)) conv.name = a.channel;
      const u = ensureUser(state, a.nick);
      u.offline = false;
      if (a.account) u.account = a.account;
      if (isSelf(state, a.nick)) {
        conv.joined = true;
        conv.members.clear();
        state.invites = state.invites.filter((i) => casefold(i.channel) !== conv.key);
        if (a.focus || !state.activeKey) state.activeKey = conv.key;
      }
      conv.members.set(casefold(a.nick), { nick: a.nick, op: conv.members.get(casefold(a.nick))?.op || false });
      break;
    }

    case 'rename': {
      // A channel renamed (RENAME, or a FAIL JOIN CHANNEL_RENAMED / 470
      // redirect for a remembered one): rekey everything in place.
      a.result = renameState(state, a.from, a.to);
      if (a.result.conv && a.text) addSystem(a.result.conv.log, a.text, a.time);
      break;
    }

    case 'part': {
      const conv = getConversation(state, a.channel);
      if (!conv) break;
      if (isSelf(state, a.nick)) {
        state.conversations.delete(conv.key);
        if (state.activeKey === conv.key) {
          state.activeKey = null;
          pickActive(state);
        }
      } else {
        removeMember(conv, a.nick);
      }
      break;
    }

    case 'kick': {
      const conv = getConversation(state, a.channel);
      if (!conv) break;
      removeMember(conv, a.nick);
      const why = a.reason && a.reason !== a.by ? ` (${a.reason})` : '';
      if (isSelf(state, a.nick)) {
        conv.joined = false;
        conv.members.clear();
        addSystem(conv.log, `You were removed from ${isGroupDmName(conv.name) ? 'this group message' : conv.name} by ${a.by}${why}`, a.time);
      } else {
        addSystem(conv.log, `${a.nick} was removed by ${a.by}${why}`, a.time);
      }
      break;
    }

    case 'quit': {
      clearTyper(state.typing, a.nick);
      forEachChannelWith(state, a.nick, (c) => removeMember(c, a.nick));
      const u = state.users.get(casefold(a.nick));
      if (u) {
        u.away = false;
        u.awayMessage = null;
        u.offline = true;
      }
      break;
    }

    case 'nick': {
      const fromKey = casefold(a.from);
      const toKey = casefold(a.to);
      const u = state.users.get(fromKey) || { nick: a.to, away: false, awayMessage: null, account: null };
      state.users.delete(fromKey);
      u.nick = a.to;
      u.offline = false;
      state.users.set(toKey, u);
      for (const c of state.conversations.values()) {
        const m = c.members.get(fromKey);
        if (m) {
          c.members.delete(fromKey);
          c.members.set(toKey, { ...m, nick: a.to });
        }
      }
      if (isSelf(state, a.from)) state.self.nick = a.to;
      const dm = state.conversations.get(fromKey);
      if (dm && dm.type === 'dm' && !state.conversations.has(toKey)) {
        state.conversations.delete(fromKey);
        dm.key = toKey;
        dm.name = a.to;
        state.conversations.set(toKey, dm);
        if (state.activeKey === fromKey) state.activeKey = toKey;
      }
      break;
    }

    case 'names': {
      const conv = ensureConversation(state, a.channel, 'channel');
      if (!conv.namesBuffer) conv.namesBuffer = new Map();
      for (const n of a.names) {
        ensureUser(state, n.nick).offline = false;
        conv.namesBuffer.set(casefold(n.nick), { nick: n.nick, op: n.op });
      }
      break;
    }

    case 'namesEnd': {
      const conv = getConversation(state, a.channel);
      if (!conv || !conv.namesBuffer) break;
      conv.members = conv.namesBuffer;
      conv.namesBuffer = null;
      break;
    }

    case 'who': {
      const u = ensureUser(state, a.nick);
      u.away = Boolean(a.away);
      if (!a.away) u.awayMessage = null;
      u.offline = false;
      if (a.channel) {
        const conv = getConversation(state, a.channel);
        if (conv && conv.type === 'channel') {
          const key = casefold(a.nick);
          conv.members.set(key, { nick: a.nick, op: Boolean(a.op) });
        }
      }
      if (isSelf(state, a.nick)) state.self.away = Boolean(a.away);
      break;
    }

    case 'topic': {
      const conv = ensureConversation(state, a.channel, 'channel');
      conv.topic = a.topic || '';
      if (a.by) {
        addSystem(
          conv.log,
          a.topic ? `${a.by} set the topic: ${a.topic}` : `${a.by} cleared the topic`,
          a.time,
        );
      }
      break;
    }

    case 'modeIs': {
      const conv = getConversation(state, a.channel);
      if (!conv) break;
      conv.modes = new Set(String(a.modes || '').replace(/^\+/, '').split('').filter(Boolean));
      conv.modesLoaded = true;
      break;
    }

    case 'bansStart': {
      // MODE #c b sent: 367 lines follow, then 368.
      const conv = getConversation(state, a.channel);
      if (conv) conv.bans = { loading: true, masks: [], buffer: [] };
      break;
    }

    case 'banItem': {
      const conv = getConversation(state, a.channel);
      if (!conv || !a.mask) break;
      if (!conv.bans || !conv.bans.loading) conv.bans = { loading: true, masks: conv.bans ? conv.bans.masks : [], buffer: [] };
      if (!conv.bans.buffer.some((m) => casefold(m) === casefold(a.mask))) conv.bans.buffer.push(a.mask);
      break;
    }

    case 'bansEnd': {
      const conv = getConversation(state, a.channel);
      if (!conv) break;
      conv.bans = { loading: false, masks: conv.bans && conv.bans.buffer ? conv.bans.buffer : [] };
      break;
    }

    case 'mode': {
      const conv = getConversation(state, a.channel);
      if (!conv) break;
      const prefixMatch = /^\(([^)]*)\)/.exec(String(state.isupport.PREFIX || '(o)@'));
      const prefixModes = prefixMatch ? prefixMatch[1] : 'o';
      const typeA = String(state.isupport.CHANMODES || 'b,,,nti').split(',')[0] || '';
      for (const ch of a.changes) {
        if (prefixModes.includes(ch.mode)) {
          if (!ch.param) continue;
          const key = casefold(ch.param);
          const m = conv.members.get(key);
          if (m && ch.mode === 'o') m.op = ch.add;
        } else if (ch.mode === 'b' && typeA.includes('b')) {
          // A loaded ban list follows live changes.
          if (!ch.param || !conv.bans || conv.bans.loading) continue;
          const k = casefold(ch.param);
          const masks = conv.bans.masks.filter((m) => casefold(m) !== k);
          if (ch.add) masks.push(ch.param);
          conv.bans = { loading: false, masks };
        } else if (!typeA.includes(ch.mode)) {
          if (ch.add) conv.modes.add(ch.mode);
          else conv.modes.delete(ch.mode);
        }
      }
      break;
    }

    case 'whoEnd': {
      // Everyone the WHO sweep did not list is offline.
      const seen = new Set((a.seen || []).map(casefold));
      for (const [key, u] of state.users) {
        if (a.mask !== '*' && key !== casefold(a.mask)) continue;
        if (!seen.has(key) && !isSelf(state, u.nick)) {
          u.offline = true;
          u.away = false;
          u.awayMessage = null;
        }
      }
      break;
    }

    case 'away': {
      const u = ensureUser(state, a.nick);
      u.offline = false;
      u.away = a.message != null;
      u.awayMessage = a.message ?? null;
      if (isSelf(state, a.nick)) {
        state.self.away = u.away;
        state.self.awayMessage = u.awayMessage;
      }
      break;
    }

    case 'selfAway':
      state.self.away = Boolean(a.away);
      state.self.awayMessage = a.away ? a.message ?? state.self.awayMessage : null;
      if (state.self.nick) {
        const u = ensureUser(state, state.self.nick);
        u.away = state.self.away;
        u.awayMessage = state.self.awayMessage;
      }
      break;

    case 'message': {
      const conv = ensureConversation(state, a.target, a.convType);
      if (a.author && !isChannelName(a.author)) {
        const u = ensureUser(state, a.author);
        u.offline = false;
        if (a.account) u.account = a.account;
        clearTyper(state.typing, a.author, conv.key);
      }
      a.result = addThreadAware(conv, {
        msgid: a.msgid,
        author: a.author,
        account: a.account,
        text: a.text,
        time: a.time,
        tags: a.tags,
        kind: a.kind || 'privmsg',
        replyTo: a.replyTo,
        fileId: a.fileId,
        e2e: a.e2e,
        e2eReason: a.e2eReason,
      });
      break;
    }

    case 'localEcho': {
      const conv = ensureConversation(state, a.target);
      // Replying follows the thread (and undoes an unfollow), as the sidecar does.
      if (a.replyTo && state.side?.follow) noteFollow(state.side.follow, a.replyTo, 'reply');
      a.result = addThreadAware(conv, {
        id: a.id,
        author: state.self.nick,
        account: state.self.account,
        text: a.text,
        time: a.time,
        pending: a.pending,
        replyTo: a.replyTo,
        broadcast: a.broadcast,
        file: a.file,
        fileId: a.fileId,
        quoteId: a.quoteId,
        e2e: a.e2e,
      });
      break;
    }

    case 'echo': {
      const conv = ensureConversation(state, a.target);
      // Our reply from another session follows the thread here too.
      if (a.replyTo && state.side?.follow) noteFollow(state.side.follow, a.replyTo, 'reply');
      const hit = reconcileEcho(conv.log, {
        text: a.text,
        msgid: a.msgid,
        time: a.time,
        tags: a.tags,
        account: a.account,
        fileId: a.fileId,
        e2e: a.e2e,
      });
      if (!hit) {
        a.result = addThreadAware(conv, {
          msgid: a.msgid,
          author: state.self.nick,
          account: a.account,
          text: a.text,
          time: a.time,
          tags: a.tags,
          kind: a.kind || 'privmsg',
          replyTo: a.replyTo,
          fileId: a.fileId,
          e2e: a.e2e,
          e2eReason: a.e2eReason,
        });
      } else {
        a.result = { msg: hit, added: false };
      }
      break;
    }

    case 'reaction': {
      const conv = getConversation(state, a.target);
      const msg = conv && conv.log.byMsgid.get(a.msgid);
      if (!msg) break;
      const changed = a.remove ? removeReaction(msg, a.reaction, a.account) : addReaction(msg, a.reaction, a.account);
      if (changed) conv.log.rev++;
      a.result = { msg, changed };
      break;
    }

    case 'edit': {
      const conv = getConversation(state, a.target);
      if (conv) a.result = applyEdit(conv.log, a.msgid, a.text, { account: a.account, nick: a.nick }, 'e2e' in a ? { e2e: a.e2e } : {});
      break;
    }

    case 'delete': {
      const conv = getConversation(state, a.target);
      if (conv) a.result = applyDelete(conv.log, a.msgid, { account: a.account, nick: a.nick });
      break;
    }

    case 'tagInfo': {
      // Sidecar state for loaded messages (channel tags, or full messages).
      const conv = getConversation(state, a.target);
      if (!conv) break;
      for (const info of a.items || []) {
        const msg = conv.log.byMsgid.get(info.msgid);
        if (msg) applyInfo(msg, info, { fullText: Boolean(a.fullText) });
      }
      conv.log.rev++;
      break;
    }

    case 'apiPage': {
      // A page of sidecar messages. `kind`: 'latest' | 'before' set the paging
      // state; 'detached' adds out-of-band messages (threads, contexts).
      const conv = a.create
        ? ensureConversation(state, a.target, a.convType)
        : getConversation(state, a.target);
      if (!conv) break;
      a.result = mergeApiMessages(conv.log, a.messages, { detached: a.kind === 'detached' });
      if (a.kind === 'latest' || a.kind === 'before') {
        if (a.kind === 'before' || !conv.log.apiLoaded) conv.log.reachedStart = !a.hasMore;
        conv.log.apiLoaded = true;
        conv.log.loadingOlder = false;
      }
      break;
    }

    case 'pinned': {
      const conv = getConversation(state, a.target);
      const msg = conv && conv.log.byMsgid.get(a.msgid);
      if (!msg) break;
      msg.pinned = Boolean(a.pinned) && !msg.deleted;
      conv.log.rev++;
      break;
    }

    case 'fileInfo': {
      const conv = getConversation(state, a.target);
      if (!conv) break;
      for (const msg of conv.log.items) {
        if (a.msgid ? msg.msgid === a.msgid : msg.fileId === a.fileId) {
          msg.file = a.file || null;
          if (!a.file && !a.msgid) msg.fileId = null; // the file was deleted
          if (a.file) msg.fileId = a.file.id;
        }
      }
      conv.log.rev++;
      break;
    }

    case 'unread': {
      // Entries in the GET /v1/unread shape. `replace` zeroes conversations
      // the list does not mention.
      const seen = new Set();
      for (const e of a.entries || []) {
        const p = parseConvLabel(e.conv);
        if (!p) continue;
        let conv = state.conversations.get(p.key);
        if (typeof e.muted === 'boolean' && state.side?.mutes) {
          if (e.muted) state.side.mutes.set(p.key, { muteMentions: Boolean(e.mute_mentions) });
          else state.side.mutes.delete(p.key);
        }
        if (!conv && p.type === 'dm' && e.unread > 0 && a.createDms) {
          conv = ensureConversation(state, p.name, 'dm');
          ensureUser(state, p.name);
        }
        if (!conv) continue;
        seen.add(conv.key);
        conv.unread = Number(e.unread) || 0;
        conv.mentions = Number(e.mentions) || 0;
        conv.lastRead = e.last_read || null;
      }
      if (a.replace) {
        for (const c of state.conversations.values()) {
          if (!seen.has(c.key)) {
            c.unread = 0;
            c.mentions = 0;
          }
        }
      }
      break;
    }

    case 'bumpUnread': {
      const conv = getConversation(state, a.target);
      if (!conv) break;
      if (a.top !== false) conv.unread += 1; // thread replies count only as mentions
      if (a.mention) conv.mentions += 1;
      break;
    }

    case 'clearUnread': {
      const conv = getConversation(state, a.target);
      if (!conv) break;
      conv.unread = 0;
      conv.mentions = 0;
      break;
    }

    case 'mutate':
      // Sidecar bookkeeping owned by features.js (lists, statuses).
      a.fn(state);
      break;

    case 'sendFailed': {
      const conv = getConversation(state, a.target);
      if (!conv) break;
      if (!failPending(conv.log, { oldestOnly: true }) && state.self.nick) {
        failLatestOwn(conv.log, state.self.nick, (a.time || 0) - 60_000);
      }
      if (a.reason) addSystem(conv.log, a.reason, a.time);
      break;
    }

    case 'history': {
      const conv = getConversation(state, a.target);
      if (!conv) break;
      if (a.ok) {
        addHistory(conv.log, a.messages);
        // A short page means the server has nothing older.
        if (a.messages.length < a.limit) conv.log.reachedStart = true;
      } else if (a.kind === 'before') {
        conv.log.reachedStart = true; // do not retry a failing page forever
      }
      conv.log.loadingOlder = false;
      conv.log.rev++;
      break;
    }

    case 'historyLoading': {
      const conv = getConversation(state, a.target);
      if (conv) {
        conv.log.loadingOlder = true;
        conv.log.rev++;
      }
      break;
    }

    case 'system': {
      const conv = getConversation(state, a.target);
      if (conv) addSystem(conv.log, a.text, a.time);
      else toast(state, a.text, a.level || 'info');
      break;
    }

    case 'openDm': {
      const conv = ensureConversation(state, a.nick, 'dm');
      ensureUser(state, a.nick);
      if (a.focus !== false) state.activeKey = conv.key;
      break;
    }

    case 'closeConversation': {
      state.conversations.delete(casefold(a.name));
      if (state.activeKey === casefold(a.name)) {
        state.activeKey = null;
        pickActive(state);
      }
      break;
    }

    case 'setActive':
      if (state.conversations.has(casefold(a.name))) state.activeKey = casefold(a.name);
      break;

    case 'invite': {
      const exists = state.invites.some((i) => casefold(i.channel) === casefold(a.channel));
      if (!exists) {
        state.seq += 1;
        state.invites.push({ id: state.seq, channel: a.channel, from: a.from });
      }
      break;
    }

    case 'dismissInvite':
      state.invites = state.invites.filter((i) => i.id !== a.id);
      break;

    case 'listStart':
      state.directory = { loading: true, items: [], rev: state.directory.rev + 1 };
      break;

    case 'listItem':
      state.directory.items.push({ channel: a.channel, users: a.users, topic: a.topic });
      break;

    case 'listEnd':
      state.directory.loading = false;
      state.directory.items.sort((x, y) => casefold(x.channel).localeCompare(casefold(y.channel)));
      state.directory.rev += 1;
      break;

    case 'toast':
      toast(state, a.text, a.level || 'error');
      break;

    case 'typing': {
      // Inbound `+typing`; our own (from another session) is ignored.
      if (isSelf(state, a.nick)) break;
      const conv = getConversation(state, a.target);
      const key = conv ? conv.key : casefold(a.target);
      const root = a.root && conv ? resolveRoot(conv.log, a.root) : a.root || null;
      a.result = applyTyping(state.typing, { convKey: key, root, nick: a.nick, status: a.status, now: a.now });
      break;
    }

    case 'typingPrune':
      a.result = pruneTypers(state.typing, a.now);
      break;

    case 'dismissToast':
      state.toasts = state.toasts.filter((t) => t.id !== a.id);
      break;

    default:
      throw new Error(`unknown action ${a.type}`);
  }
  state.rev += 1;
  return state;
}

/** Add a message, resolving a reply to its thread root and counting it. */
function addThreadAware(conv, fields) {
  const f = fields;
  if (f.replyTo) f.replyTo = resolveRoot(conv.log, f.replyTo);
  const r = addMessage(conv.log, f);
  if (r.added && r.msg.replyTo) {
    const root = conv.log.byMsgid.get(r.msg.replyTo);
    if (root) root.replyCount += 1;
  }
  return r;
}

// ---------------------------------------------------------------- selectors

export function channelList(state) {
  return [...state.conversations.values()]
    .filter((c) => c.type === 'channel')
    .sort((a, b) => a.key.localeCompare(b.key));
}

export function dmList(state) {
  return [...state.conversations.values()]
    .filter((c) => c.type === 'dm')
    .sort((a, b) => a.key.localeCompare(b.key));
}

export function activeConversation(state) {
  return state.activeKey ? state.conversations.get(state.activeKey) || null : null;
}

/** Members sorted: ops first, then by nick. Each entry carries the user's away state. */
export function memberList(state, conv) {
  if (!conv) return [];
  if (conv.type === 'dm') {
    const self = state.self.nick ? [state.self.nick] : [];
    return [...self, conv.name].map((nick) => {
      const u = state.users.get(casefold(nick));
      return { nick, op: false, away: Boolean(u?.away), awayMessage: u?.awayMessage || null };
    });
  }
  return [...conv.members.values()]
    .map((m) => {
      const u = state.users.get(casefold(m.nick));
      return { nick: m.nick, op: m.op, away: Boolean(u?.away), awayMessage: u?.awayMessage || null };
    })
    .sort((x, y) => (x.op === y.op ? casefold(x.nick).localeCompare(casefold(y.nick)) : x.op ? -1 : 1));
}

export function userOffline(state, nick) {
  const u = state.users.get(casefold(nick));
  return !u || Boolean(u.offline);
}

export function userAway(state, nick) {
  return Boolean(state.users.get(casefold(nick))?.away);
}

export function isOp(state, conv) {
  if (!conv || conv.type !== 'channel' || !state.self.nick) return false;
  return Boolean(conv.members.get(casefold(state.self.nick))?.op);
}

/** True when the signed-in user may change the topic (op, or channel is -t). */
export function canEditTopic(state, conv) {
  if (!conv || conv.type !== 'channel' || !conv.joined) return false;
  return isOp(state, conv) || !conv.modes.has('t');
}
