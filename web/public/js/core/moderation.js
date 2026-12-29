// Channel moderation (kick, ban, operator status), channel settings (topic
// and the sidecar description), and archived channels. No DOM: app.js
// renders what these return.
//
// Authority:
// - Live IRC state decides op status and the archived flag of joined
//   channels (NAMES / WHO `@`, MODE +o/-o, 324 and MODE +A/-A).
// - The sidecar (GET /v1/channels/details) gives descriptions, and the
//   archived flag of channels whose modes are not known yet (not joined, or
//   joined before 324 arrived). Its ingest lags the IRC server, so details
//   are re-read shortly after a relevant MODE change and on the reconcile
//   poll.
// - GET /v1/channels/{channel}/members lists member accounts online or not;
//   the member panel shows the ones not connected after the connected ones.
//   A live PART or KICK drops a member at once, and a stale list from the
//   sidecar cannot bring them back until it no longer lists them (or they
//   join again).
//
// Daemon rules (ircd docs/protocol.md): `KICK #c <account>` works for an
// offline member; `MODE #c +o/-o <nick>` needs the target connected (441);
// ban masks are `<nick>!*@*`; `MODE #c b` lists bans (367 ... 368); `A` is
// a type D mode only when the server advertises it in CHANMODES (org mode).
//
// Never offered for group DMs (`#gdm-…`) or on yourself.

import { errorText } from './api.js';
import { casefold, isChannelName } from './irc.js';
import { isGroupDmName } from './meta.js';
import { rekeyMap } from './rename.js';
import { canEditTopic, getConversation, isOp, isSelf, memberList } from './state.js';

/** Longest description the sidecar keeps, in characters. */
export const DESCRIPTION_MAX = 500;
/** Re-read channel details after a MODE change: ingest lags the IRC server. */
export const DETAILS_REFRESH_MS = Object.freeze([1500, 5000]);

/** Message actions the server refuses in an archived channel. */
export const ARCHIVED_BLOCKED = Object.freeze(['react', 'edit', 'pin', 'delete']);

export const MODERATION_TEXT = Object.freeze({
  archivedBanner: 'This channel is archived. It is read-only: history and search still work.',
  archivedRefused: (c) => `${c} is archived, so that is not possible there.`,
  needsApi: 'That needs the history service, which is not available right now.',
  descriptionForbidden: 'Only channel operators can change the description.',
  notMember: (c) => `You are not a member of ${c}.`,
  noArchive: 'This server cannot archive channels.',
  notOp: (c) => `You need to be a channel operator in ${c} to do that.`,
});

/** The ban mask for a nick or account: `nick!*@*` (a mask is kept as it is). */
export function banMask(nick) {
  const n = String(nick || '').trim().replace(/^@/, '');
  if (!n) return '';
  return n.includes('!') || n.includes('@') ? n : `${n}!*@*`;
}

/** What to show for a ban mask: the nick of `nick!*@*`, else the mask. */
export function maskLabel(mask) {
  const m = String(mask || '');
  return m.endsWith('!*@*') && m.length > 4 ? m.slice(0, -4) : m;
}

/** The server knows the archived mode `A` (org mode advertises it in CHANMODES). */
export function supportsArchive(isupport) {
  const tokens = String((isupport && isupport.CHANMODES) || '').split(',');
  return tokens.length >= 4 && tokens[3].includes('A');
}

/** A channel that moderation and settings apply to (not a DM, not a group DM). */
export function isModeratable(conv) {
  return Boolean(conv && conv.type === 'channel' && isChannelName(conv.name) && !isGroupDmName(conv.name));
}

/** The signed-in user is an operator of this joined channel (live IRC state). */
export function canModerate(state, conv) {
  return isModeratable(conv) && conv.joined && isOp(state, conv);
}

/** canModerate, and `nick` is someone else. */
export function canModerateTarget(state, conv, nick) {
  return Boolean(nick) && canModerate(state, conv) && !isSelf(state, nick) && casefold(nick) !== casefold(state.self.account || '');
}

/**
 * The moderation menu for one member: {id, testid, label, danger}.
 * Operator changes need the member connected (the server answers 441).
 */
export function moderationItems({ nick, connected = true, op = false } = {}) {
  const out = [];
  if (connected) {
    out.push({ id: 'op', testid: 'member-op', icon: 'members', label: op ? 'Remove operator' : 'Make operator' });
  }
  out.push({ id: 'kick', testid: 'member-kick', icon: 'close', label: `Remove ${nick} from channel`, danger: true });
  out.push({ id: 'ban', testid: 'member-ban', icon: 'lock', label: `Ban ${nick}`, danger: true });
  return out;
}

/** Confirm-dialog wording for kick / ban. */
export function confirmText(kind, nick, channel) {
  if (kind === 'ban') {
    return {
      title: `Ban ${nick}?`,
      body: `${nick} will not be able to join ${channel} again until the ban is lifted.`,
      ok: 'Ban',
    };
  }
  return {
    title: `Remove ${nick}?`,
    body: `${nick} will be removed from ${channel}. They can join again unless they are banned.`,
    ok: 'Remove',
  };
}

/**
 * Menu / action-sheet items for a message (core/mobile.js messageActions),
 * adjusted for an archived channel (no react, edit, pin, delete) and with
 * "Moderate…" for an operator looking at someone else's message.
 */
export function messageMenuActions(items, { archived = false, moderate = false } = {}) {
  const out = (items || []).filter((it) => !(archived && ARCHIVED_BLOCKED.includes(it.id)));
  if (moderate) {
    const item = { id: 'moderate', label: 'Moderate…', icon: 'members' };
    const at = out.findIndex((it) => it.id === 'delete');
    if (at >= 0) out.splice(at, 0, item);
    else out.push(item);
  }
  return out;
}

/** The description as the sidecar would store it: newlines kept, trimmed. */
export function cleanDescription(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').trim();
}

/** Why a description would be refused, or null. */
export function descriptionError(text) {
  const t = cleanDescription(text);
  if ([...t].length > DESCRIPTION_MAX) return `A description can be at most ${DESCRIPTION_MAX} characters.`;
  // Control characters other than newline are refused.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(t)) return 'A description cannot contain control characters.';
  return null;
}

/**
 * Member panel rows: the connected members (state.js memberList: ops first,
 * then by nick), then members who are not connected (from the sidecar),
 * by name. Each row: {nick, op, away, awayMessage, offline}.
 * `gone`: casefolded names that left or were kicked live.
 */
export function memberRows(state, conv, { offline = [], gone = null } = {}) {
  const live = memberList(state, conv).map((m) => ({ ...m, offline: false }));
  if (!isModeratable(conv)) return live;
  const have = new Set(live.map((m) => casefold(m.nick)));
  const extra = [];
  for (const m of offline || []) {
    const name = String((m && m.account) || '');
    const k = casefold(name);
    if (!k || have.has(k) || (gone && gone.has(k)) || isSelf(state, name)) continue;
    have.add(k);
    extra.push({ nick: name, op: Boolean(m.is_op), away: false, awayMessage: null, offline: true });
  }
  extra.sort((x, y) => casefold(x.nick).localeCompare(casefold(y.nick)));
  return [...live, ...extra];
}

/**
 * The Browse dialog: LIST items that are not archived, and the archived
 * channels ({name, joined}) apart. `archived` is the store's list.
 */
export function browseSections(items, archived) {
  const set = new Set((archived || []).map((a) => casefold(a.name)));
  return {
    active: (items || []).filter((i) => !set.has(casefold(i.channel))),
    archived: [...(archived || [])],
  };
}

/**
 * Moderation and channel-metadata store.
 *
 * - `client`: the IRC controller (state, kick, setMode, listBans, setTopic,
 *   subscribe, toast).
 * - `api`: the sidecar client, or null (details, description, and offline
 *   members are then unavailable; IRC moderation still works).
 * - `isOk()`: the sidecar session is up.
 * - `ready(name)`: resolves true once the sidecar has our JOIN of `name`.
 * - `onChange()`: something shown changed (bump a render revision).
 * - `onError(e, what)`: a request failed (network / 5xx handling).
 */
export function createModeration({
  client,
  api = null,
  timers = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) },
  isOk = () => true,
  ready = async () => true,
  onChange = () => {},
  onError = () => {},
} = {}) {
  const state = client.state;
  let gen = 0;
  let rev = 0;
  let details = new Map(); // channel key -> detail object
  let available = null; // null: unknown; true: the sidecar has /v1/channels/details; false: it does not
  let members = new Map(); // channel key -> [{account, is_op}]
  let gone = new Map(); // channel key -> Set(casefolded names) dropped live
  let watched = null; // channel key whose members the panel shows
  let detailTimers = [];
  let detailsLoading = null;
  const membersLoading = new Map();

  function changed() {
    rev += 1;
    onChange();
  }

  const api_ = () => (api && isOk() ? api : null);

  function convOf(convOrName) {
    if (!convOrName) return null;
    return typeof convOrName === 'string' ? getConversation(state, convOrName) : convOrName;
  }

  function keyOf(convOrName) {
    const c = convOf(convOrName);
    return c ? c.key : casefold(String(convOrName || ''));
  }

  function clearDetailTimers() {
    for (const t of detailTimers) timers.clearTimeout(t);
    detailTimers = [];
  }

  /** GET /v1/channels/details into the cache. Best effort; 404 = older sidecar. */
  function loadDetails() {
    const a = api_();
    if (!a || available === false) return Promise.resolve(false);
    if (detailsLoading) return detailsLoading;
    const mine = gen;
    const p = (async () => {
      try {
        const data = await a.channelDetails();
        if (mine !== gen) return false;
        const next = new Map();
        for (const d of data?.channels || []) {
          if (d && isChannelName(d.name || '')) next.set(casefold(d.name), d);
        }
        available = true;
        details = next;
        changed();
        return true;
      } catch (e) {
        if (mine !== gen) return false;
        if (e && e.status === 404) {
          available = false;
          changed();
        } else {
          onError(e, 'channel details');
        }
        return false;
      }
    })().finally(() => {
      if (detailsLoading === p) detailsLoading = null;
    });
    detailsLoading = p;
    return p;
  }

  /** Re-read details a little later (and once more), after ingest catches up. */
  function scheduleDetails() {
    clearDetailTimers();
    const mine = gen;
    for (const ms of DETAILS_REFRESH_MS) {
      detailTimers.push(
        timers.setTimeout(() => {
          if (mine === gen) loadDetails();
        }, ms),
      );
    }
  }

  /** GET /v1/channels/{channel}/members for the panel. Best effort. */
  function loadMembers(name) {
    const conv = getConversation(state, name);
    const a = api_();
    if (!a || !isModeratable(conv) || !conv.joined) return Promise.resolve(false);
    const key = conv.key;
    if (membersLoading.has(key)) return membersLoading.get(key);
    const mine = gen;
    const p = (async () => {
      try {
        if (!(await ready(conv.name))) return false;
        if (mine !== gen) return false;
        const data = await a.channelMembers(conv.name);
        if (mine !== gen) return false;
        const list = (data?.members || []).filter((m) => m && typeof m.account === 'string' && m.account);
        members.set(key, list);
        // The sidecar caught up with a live PART / KICK: forget it.
        const g = gone.get(key);
        if (g) {
          const listed = new Set(list.map((m) => casefold(m.account)));
          for (const k of [...g]) if (!listed.has(k)) g.delete(k);
          if (!g.size) gone.delete(key);
        }
        changed();
        return true;
      } catch (e) {
        if (mine !== gen) return false;
        if (e && (e.status === 404 || e.status === 403 || e.status === 400)) {
          // An older sidecar, or not a member there (yet): connected members only.
          if (members.has(key)) {
            members.delete(key);
            changed();
          }
        } else {
          onError(e, 'channel members');
        }
        return false;
      }
    })().finally(() => {
      if (membersLoading.get(key) === p) membersLoading.delete(key);
    });
    membersLoading.set(key, p);
    return p;
  }

  function dropMember(channel, nick) {
    const key = casefold(channel);
    const k = casefold(nick);
    if (!gone.has(key)) gone.set(key, new Set());
    gone.get(key).add(k);
    const list = members.get(key);
    if (list) members.set(key, list.filter((m) => casefold(m.account) !== k));
    changed();
  }

  function onEvent(ev) {
    switch (ev.type) {
      case 'memberLeft':
        dropMember(ev.channel, ev.nick);
        break;
      case 'memberJoined': {
        const key = casefold(ev.channel);
        const g = gone.get(key);
        if (g && g.delete(casefold(ev.nick))) changed();
        // Remember them, so a later QUIT shows them as not connected at once.
        const list = members.get(key);
        const account = ev.account || ev.nick;
        if (list && !list.some((m) => casefold(m.account) === casefold(account))) {
          members.set(key, [...list, { account, is_op: false }]);
        }
        break;
      }
      case 'modeChange':
        // Archive and operator changes show in the sidecar's details after ingest.
        if ((ev.changes || []).some((c) => c.mode === 'A' || c.mode === 'o')) scheduleDetails();
        break;
      case 'selfPart': {
        const key = casefold(ev.channel);
        members.delete(key);
        gone.delete(key);
        break;
      }
      default:
        break;
    }
  }

  client.subscribe((_s, ev) => {
    try {
      onEvent(ev);
    } catch {
      // never break the client's listeners
    }
  });

  /** Archived? Live MODE state for a joined channel, else the sidecar's details. */
  function isArchived(convOrName) {
    const conv = convOf(convOrName);
    if (conv && conv.type !== 'channel') return false;
    if (conv && conv.joined && conv.modesLoaded) return conv.modes.has('A');
    const d = details.get(keyOf(convOrName));
    if (d) return Boolean(d.archived);
    return Boolean(conv && conv.modes.has('A'));
  }

  function refused(conv) {
    client.toast(MODERATION_TEXT.archivedRefused(conv.name));
    return false;
  }

  const store = {
    get rev() {
      return rev;
    },
    /** null: unknown; false: the sidecar has no channel details (older, or off). */
    get available() {
      return available;
    },

    reset() {
      gen += 1;
      clearDetailTimers();
      details = new Map();
      members = new Map();
      gone = new Map();
      available = null;
      watched = null;
      detailsLoading = null;
      membersLoading.clear();
      rev += 1; // no onChange: reset runs while the caller is tearing down
    },

    loadDetails,
    loadMembers,
    scheduleDetails,

    /** A channel was renamed: its cached details and members move to the new key. */
    rekey(fromKey, toKey, toName) {
      if (!fromKey || !toKey || fromKey === toKey) return;
      if (rekeyMap(details, fromKey, toKey)) {
        const d = details.get(toKey);
        if (d && typeof d === 'object') details.set(toKey, { ...d, name: toName });
      }
      rekeyMap(members, fromKey, toKey);
      rekeyMap(gone, fromKey, toKey);
      if (watched === fromKey) watched = toKey;
      changed();
    },

    /** Reconcile poll: details, and the members the panel shows. */
    refresh() {
      const jobs = [loadDetails()];
      if (watched) {
        const conv = state.conversations.get(watched);
        if (conv) jobs.push(loadMembers(conv.name));
      }
      return Promise.all(jobs);
    },

    /** The member panel shows `name` (or nothing): load its offline members. */
    watch(name) {
      const conv = name ? getConversation(state, name) : null;
      // Not joined or no session yet: the next render tries again.
      const key = isModeratable(conv) && conv.joined && api_() ? conv.key : null;
      if (key === watched) return;
      watched = key;
      if (key) loadMembers(conv.name);
    },

    /** The sidecar's detail object for a channel, or null. */
    detail: (convOrName) => details.get(keyOf(convOrName)) || null,

    /** The channel description ('' when unset or unknown). */
    description(convOrName) {
      const d = details.get(keyOf(convOrName));
      return d && typeof d.description === 'string' ? d.description : '';
    },

    isArchived,

    /** Operator: live state for a joined channel, else the sidecar's `is_op`. */
    isOp(convOrName) {
      const conv = convOf(convOrName);
      if (conv && conv.joined) return isOp(state, conv);
      return Boolean(details.get(keyOf(convOrName))?.is_op);
    },

    /** The server can archive channels (org mode). */
    canArchive: () => supportsArchive(state.isupport),

    /** Archived channels we know of (joined or from the sidecar): [{name, joined}], sorted. */
    archivedChannels() {
      const out = new Map();
      for (const c of state.conversations.values()) {
        if (isModeratable(c) && isArchived(c)) out.set(c.key, { name: c.name, joined: c.joined });
      }
      for (const [k, d] of details) {
        if (out.has(k) || isGroupDmName(d.name)) continue;
        const conv = state.conversations.get(k);
        if (conv ? isArchived(conv) : d.archived) out.set(k, { name: conv ? conv.name : d.name, joined: Boolean(conv && conv.joined) });
      }
      return [...out.values()].sort((a, b) => casefold(a.name).localeCompare(casefold(b.name)));
    },

    /** Members not connected, from the sidecar (minus the ones that left live). */
    offlineMembers(conv) {
      if (!isModeratable(conv)) return [];
      return memberRows(state, conv, { offline: members.get(conv.key) || [], gone: gone.get(conv.key) }).filter((r) => r.offline);
    },

    /** Member panel rows: connected, then offline (see memberRows). */
    rows(conv) {
      return memberRows(state, conv, { offline: conv ? members.get(conv.key) || [] : [], gone: conv ? gone.get(conv.key) : null });
    },

    /** {nick, connected, op} for a moderation target in `conv`. */
    target(conv, nick, account = null) {
      const live = conv ? conv.members.get(casefold(nick || '')) : null;
      if (live) return { nick: live.nick, connected: true, op: Boolean(live.op) };
      // Offline: KICK and bans use the account name.
      const name = account || nick;
      const listed = conv ? (members.get(conv.key) || []).find((m) => casefold(m.account) === casefold(name || '')) : null;
      return { nick: listed ? listed.account : name, connected: false, op: Boolean(listed && listed.is_op) };
    },

    canModerate: (conv) => canModerate(state, conv),
    canModerateTarget: (conv, nick) => canModerateTarget(state, conv, nick),

    // ---- actions (IRC; errors come back as toasts from the client)
    kick(conv, nick, reason = '') {
      if (!canModerateTarget(state, conv, nick)) return false;
      return client.kick(conv.name, nick, reason);
    },

    /** +b nick!*@* and, with `alsoKick`, KICK. */
    ban(conv, nick, { reason = '', alsoKick = true } = {}) {
      if (!canModerateTarget(state, conv, nick)) return false;
      const mask = banMask(nick);
      if (!mask || !client.setMode(conv.name, '+b', [mask], { action: 'ban' })) return false;
      if (alsoKick) client.kick(conv.name, nick, reason);
      return true;
    },

    setOp(conv, nick, on) {
      if (!canModerateTarget(state, conv, nick)) return false;
      return client.setMode(conv.name, on ? '+o' : '-o', [nick], { action: 'op' });
    },

    unban(conv, mask) {
      if (!canModerate(state, conv) || !mask) return false;
      return client.setMode(conv.name, '-b', [mask], { action: 'ban' });
    },

    /** Ask the server for the ban list (fills conv.bans). */
    listBans(conv) {
      if (!isModeratable(conv)) return false;
      return client.listBans(conv.name);
    },

    setArchived(conv, on) {
      if (!canModerate(state, conv)) {
        if (conv) client.toast(MODERATION_TEXT.notOp(conv.name));
        return false;
      }
      if (!supportsArchive(state.isupport)) {
        client.toast(MODERATION_TEXT.noArchive);
        return false;
      }
      return client.setMode(conv.name, on ? '+A' : '-A', [], { action: 'archive' });
    },

    /** PUT the description. Resolves {ok: true} or {ok: false, error}. */
    async saveDescription(conv, text) {
      if (!isModeratable(conv)) return { ok: false, error: 'That is not a channel.' };
      const bad = descriptionError(text);
      if (bad) return { ok: false, error: bad };
      const a = api_();
      if (!a) return { ok: false, error: MODERATION_TEXT.needsApi };
      const mine = gen;
      try {
        const d = await a.putChannelMeta(conv.name, cleanDescription(text));
        if (mine === gen && d && isChannelName(d.name || '')) {
          details.set(casefold(d.name), d);
          changed();
        }
        return { ok: true };
      } catch (e) {
        if (e && e.status === 403) return { ok: false, error: MODERATION_TEXT.descriptionForbidden };
        if (e && e.status === 404) return { ok: false, error: MODERATION_TEXT.notMember(conv.name) };
        if (!(e && e.status === 400)) onError(e, 'channel description');
        return { ok: false, error: errorText(e) };
      }
    },

    /**
     * The settings dialog's Save: the topic over IRC (when it changed and
     * may be changed), the description to the sidecar (when it changed).
     */
    async saveSettings(conv, { topic = null, description = null } = {}) {
      if (!isModeratable(conv) || !conv.joined) return { ok: false, error: 'Join the channel first.' };
      if (description !== null) {
        const bad = descriptionError(description);
        if (bad) return { ok: false, error: bad };
      }
      const newTopic = topic === null ? null : String(topic).replace(/[\r\n]+/g, ' ').trim();
      if (newTopic !== null && newTopic !== (conv.topic || '')) {
        if (!canEditTopic(state, conv)) return { ok: false, error: 'Only channel operators can change the topic here.' };
        client.setTopic(conv.name, newTopic);
      }
      if (description !== null && cleanDescription(description) !== store.description(conv)) {
        return store.saveDescription(conv, description);
      }
      return { ok: true };
    },

    /** Refuse an action in an archived channel with a toast. True when allowed. */
    allowed(conv) {
      if (conv && conv.type === 'channel' && isArchived(conv)) return refused(conv);
      return true;
    },
  };

  return store;
}
