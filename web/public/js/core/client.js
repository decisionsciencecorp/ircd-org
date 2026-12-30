// Chat controller: owns the WebSocket, speaks IRC, and feeds the reducer.
//
// Everything with side effects is injected so the controller runs under
// node:test with a fake socket and fake timers:
//   createSocket(url, protocols) -> WebSocket-like {send, close, onopen, onmessage, onclose, onerror}
//   timers: {setTimeout, clearTimeout}, now(), random(), storage (localStorage-like)
//
// Credentials live only in this closure. They are never put in `state`,
// never written to storage, and are dropped on sign-out or auth failure.
// With IRC session tickets (useTickets, or signIn with `refresh`) the SASL
// secret is a short-lived ticket: it is dropped once sent, and every
// reconnect asks `refresh()` for a fresh one, so no password is kept.
//
// End-to-end encrypted DMs (core/e2ee-session.js, injected as `e2ee`): a
// send to a DM with encryption on is sealed before it is queued, or refused
// with the reason (never sent plain). Incoming envelopes are decrypted in
// order: later lines wait while one is opened.

import { applyAck, chooseCaps, createCapLsCollector, saslSupportsPlain, WANTED_CAPS } from './caps.js';
import { credentialsAllowed, normalizeConfig, resolveIrcUrl } from './config.js';
import { createHistoryQueue, HISTORY_PAGE } from './history.js';
import { E2E_TAG, isEnvelopeText, STATE_TAG } from './e2ee.js';
import { TEXT as E2EE_TEXT } from './e2ee-session.js';
import {
  byteLength,
  casefold,
  isChannelName,
  parseIsupport,
  parseLine,
  parseServerTime,
  serializeLine,
  splitFrame,
} from './irc.js';
import { BROADCAST_TAG, isQuoteId, oldestSelector, QUOTE_TAG } from './messages.js';
import { FORWARD_PLACEHOLDER, forwardBody } from './forward.js';
import { isGroupDmName, reactTag, replyTag, TAGS, unreactTag } from './meta.js';
import {
  batchLines,
  createMultilineAssembler,
  MULTILINE_CAP,
  multilineFailText,
  multilinePlan,
  needsBatch,
  normalizeMultiline,
  overLimitMessage,
  parseMultilineCap,
} from './multiline.js';
import { createPacer } from './pacer.js';
import { RENAME_CAP, rekeyMap, rekeySet, renamedText, renameFailText } from './rename.js';
import { authenticateChunks, plainPayload, SASL_FAILURE_NUMERICS } from './sasl.js';
import {
  createState,
  getConversation,
  isSelf,
  parseModeChanges,
  reduce,
} from './state.js';
import { createChannelMemory } from './storage.js';
import {
  composerLines,
  isCtcp,
  isValidNick,
  maxMessageBytes,
  mentionsViewer,
  normalizeChannelName,
  outgoingMessages,
  parseAction,
  sanitizeNick,
  splitByBytes,
  stripControls,
} from './text.js';
import { nextTypingExpiry, TYPING_TAG, typingTag } from './typing.js';

export const REGISTRATION_TIMEOUT_MS = 30_000;
/** Longest reaction value the sidecar keeps, in bytes. */
export const MAX_REACTION_BYTES = 32;
export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;
const JOIN_LINE_BYTES = 400;

export const MESSAGES = {
  insecure:
    'This page is not using an encrypted connection, so sign-in was blocked to keep your password private.',
  authFailed: 'Sign-in failed. Check your account name and password.',
  sessionEnded: 'Your saved sign-in has ended. Sign in again.',
  tlsRequired: 'Sign-in failed. The server requires an encrypted connection.',
  noSasl: 'Sign-in failed. The server does not offer password sign-in.',
  unreachable: 'Could not reach the chat server. Try again in a moment.',
  timeout: 'Sign-in timed out. Try again in a moment.',
  notConnected: 'Not connected. Your message was not sent.',
  noTags: 'This server does not support message tags, so that action is not available.',
};

/** Reconnect delay for attempt n (0-based), with jitter in [50%, 100%]. */
export function backoffDelay(attempt, random = Math.random) {
  const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(attempt, 10));
  return Math.round(base * (0.5 + random() * 0.5));
}

/** Pack channel names into comma-separated JOIN lines that stay short. */
export function joinLines(channels) {
  const lines = [];
  let cur = [];
  let bytes = 0;
  for (const c of channels) {
    const b = byteLength(c) + 1;
    if (cur.length && bytes + b > JOIN_LINE_BYTES) {
      lines.push(serializeLine('JOIN', [cur.join(',')]));
      cur = [];
      bytes = 0;
    }
    cur.push(c);
    bytes += b;
  }
  if (cur.length) lines.push(serializeLine('JOIN', [cur.join(',')]));
  return lines;
}

export function createClient({
  config: rawConfig,
  location,
  createSocket,
  storage = null,
  timers = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) },
  now = () => Date.now(),
  random = Math.random,
  pacing = {},
  logger = null,
  e2ee: e2eeIn = null,
}) {
  const config = normalizeConfig(rawConfig);
  const state = createState();
  const listeners = new Set();
  const memory = createChannelMemory(storage);

  // Session (closure-only) data.
  // {account, password, refresh, ticket}: `password` is the SASL secret (the
  // password, or a ticket when `ticket`); `refresh` mints the next ticket.
  let creds = null;
  let usedTicket = false; // the SASL attempt in flight sent a ticket
  let socket = null;
  let open = false;
  let phase = 'idle'; // idle | refreshing | connecting | cap | capreq | sasl | registering | ready
  let enabled = new Set();
  let capValues = new Map(); // lowercased advertised cap -> value
  const multiline = createMultilineAssembler();
  let batchSeq = 0;
  let lastBatch = null; // {target, kind}: the batch a FAIL BATCH answers
  let capCollector = createCapLsCollector();
  let capRetry = 0;
  let isupport = {};
  let intentionalClose = false;
  let fatalMessage = null;
  let retryNick = false; // 433 while reconnecting: try again later
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let regTimer = null;
  let lastError = null;
  let rejoin = [];
  let awayIntent = null; // message while away, else null
  let localSeq = 0;
  const pendingFocus = new Set();
  let whoSeen = []; // nicks listed by the WHO reply in progress
  const pendingPrivate = new Set();
  const opAction = new Map(); // channel key -> 'topic' | 'mode' | 'invite' | 'kick' | 'op' | 'ban' | 'archive'
  let e2ee = e2eeIn; // core/e2ee-session.js controller, or null
  // Incoming lines wait here, in order, while an encrypted one is opened.
  let inQueue = [];
  let inBusy = false;
  let inEpoch = 0;
  let sealChain = Promise.resolve(); // encrypted sends leave in composer order

  // Recent DM sends per nick, in wire order, so a 401 answering a typing
  // TAGMSG is not reported as a failed message.
  const dmSends = new Map(); // nick key -> [{ typing, at }]
  const DM_SEND_TTL_MS = 15_000;

  function recentDmSends(key) {
    const list = (dmSends.get(key) || []).filter((e) => now() - e.at < DM_SEND_TTL_MS);
    if (list.length) dmSends.set(key, list);
    else dmSends.delete(key);
    return list;
  }

  function trackDmSend(line) {
    // A multiline batch counts once, by its opening line.
    const m = /^(?:@(\S+) )?(?:PRIVMSG|TAGMSG|BATCH \+\S+ draft\/multiline) ([^\s#&]+)/.exec(line);
    if (!m || (m[1] && /(?:^|;)batch=/.test(m[1]))) return;
    const key = casefold(m[2]);
    const list = recentDmSends(key);
    list.push({ typing: Boolean(m[1] && m[1].startsWith(`${TYPING_TAG}=`)), at: now() });
    dmSends.set(key, list);
  }

  /** An echo proves this send and everything before it reached the peer. */
  function settleDmSend(target, typing) {
    const key = casefold(target);
    const list = recentDmSends(key);
    const i = list.findIndex((e) => e.typing === typing);
    if (i !== -1) list.splice(0, i + 1);
  }

  function takeDmSend(nick) {
    return recentDmSends(casefold(nick)).shift();
  }

  const pacer = createPacer({
    send: (line) => {
      if (socket && open) {
        try {
          socket.send(line);
          trackDmSend(line);
        } catch (e) {
          log('send failed', e);
        }
      }
    },
    now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    limit: config.sendLimit,
    ...pacing,
  });

  const history = createHistoryQueue({
    send: (line) => pacer.enqueueBackground(line),
    onResult: onHistoryResult,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  function log(...args) {
    if (logger) logger(...args);
  }

  function emit(event = { type: 'change' }) {
    for (const fn of listeners) {
      try {
        fn(state, event);
      } catch (e) {
        log('listener error', e);
      }
    }
  }

  function dispatch(action) {
    reduce(state, action);
    emit();
  }

  function sendLine(line) {
    pacer.enqueue(line);
  }

  function sendBackground(line) {
    pacer.enqueueBackground(line);
  }

  function hasCap(name) {
    return enabled.has(name);
  }

  function canHistory() {
    return hasCap('batch') && (hasCap('draft/chathistory') || Boolean(isupport.CHATHISTORY));
  }

  function selfNick() {
    return state.self.nick;
  }

  // ------------------------------------------------------------ connection

  function clearTimers() {
    if (regTimer !== null) timers.clearTimeout(regTimer);
    regTimer = null;
    if (reconnectTimer !== null) timers.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  function dropSocket() {
    const s = socket;
    socket = null;
    open = false;
    clearTypingTimer();
    dmSends.clear();
    pacer.reset();
    history.reset();
    multiline.reset();
    lastBatch = null;
    inEpoch += 1;
    inQueue = [];
    inBusy = false;
    if (s) {
      s.onopen = s.onmessage = s.onclose = s.onerror = null;
      try {
        s.close();
      } catch {
        // already closed
      }
    }
  }

  function connect() {
    reconnectTimer = null;
    if (creds && creds.refresh && !creds.password) {
      refreshThenConnect(creds);
      return;
    }
    dropSocket();
    phase = 'connecting';
    enabled = new Set();
    capValues = new Map();
    capCollector = createCapLsCollector();
    capRetry = 0;
    isupport = {};
    fatalMessage = null;
    retryNick = false;
    lastError = null;
    let url;
    try {
      url = resolveIrcUrl(config.ircUrl, location);
    } catch (e) {
      fail(String(e.message || e));
      return;
    }
    if (!credentialsAllowed(url, config.allowInsecure)) {
      fail(MESSAGES.insecure);
      return;
    }
    let s;
    try {
      s = createSocket(url, ['irc']);
    } catch (e) {
      log('socket create failed', e);
      onClosed();
      return;
    }
    socket = s;
    s.onopen = () => {
      if (socket !== s) return;
      open = true;
      phase = 'cap';
      sendLine('CAP LS 302');
    };
    s.onmessage = (ev) => {
      if (socket !== s) return;
      for (const line of splitFrame(ev.data)) {
        if (socket !== s) break; // dropped while handling an earlier line
        try {
          feedLine(line);
        } catch (e) {
          log('line handler error', e, line);
        }
      }
    };
    s.onerror = () => {};
    s.onclose = () => {
      if (socket !== s) return;
      onClosed();
    };
    regTimer = timers.setTimeout(() => {
      regTimer = null;
      if (phase !== 'ready') {
        lastError = MESSAGES.timeout;
        dropSocket();
        onClosed();
      }
    }, REGISTRATION_TIMEOUT_MS);
  }

  function fail(message) {
    creds = null;
    dropSocket();
    clearTimers();
    phase = 'idle';
    dispatch({ type: 'connection', status: 'failed', error: message });
  }

  /** Stop this connection with a message the user sees; no reconnect. */
  function fatal(message) {
    fatalMessage = message;
    const s = socket;
    if (s) {
      try {
        s.close();
      } catch {
        // ignore
      }
    }
    // Do not wait for the close event: the outcome is already known.
    dropSocket();
    onClosed();
  }

  function onClosed() {
    const wasReady = phase === 'ready';
    clearTypingTimer();
    socket = null;
    open = false;
    pacer.reset();
    history.reset();
    multiline.reset();
    if (regTimer !== null) timers.clearTimeout(regTimer);
    regTimer = null;
    phase = 'idle';
    if (intentionalClose || !creds) return;
    if (fatalMessage) {
      fail(fatalMessage);
      return;
    }
    if (!state.registeredOnce) {
      // The first sign-in never completed: show the error on the login screen.
      fail(lastError || MESSAGES.unreachable);
      return;
    }
    if (wasReady) {
      rejoin = [...state.conversations.values()]
        .filter((c) => c.type === 'channel' && c.joined)
        .map((c) => c.name);
    }
    scheduleReconnect();
  }

  function scheduleReconnect() {
    const delay = backoffDelay(reconnectAttempt, random);
    reconnectAttempt += 1;
    dispatch({ type: 'connection', status: 'reconnecting', error: lastError, retryInMs: delay });
    reconnectTimer = timers.setTimeout(connect, delay);
  }

  /** Ticket mode: get a fresh ticket, then connect. */
  function refreshThenConnect(c) {
    dropSocket();
    phase = 'refreshing';
    Promise.resolve()
      .then(() => c.refresh())
      .then(
        (ticket) => {
          if (creds !== c || intentionalClose || phase !== 'refreshing') return;
          phase = 'idle';
          if (typeof ticket !== 'string' || !ticket) {
            lastError = MESSAGES.unreachable;
            scheduleReconnect();
            return;
          }
          c.password = ticket;
          c.ticket = true;
          connect();
        },
        (e) => {
          if (creds !== c || intentionalClose || phase !== 'refreshing') return;
          phase = 'idle';
          const status = e && e.status;
          if (status === 401 || status === 404 || status === 409) {
            // The sidecar session is gone: no way to sign in without the password.
            emit({ type: 'ticketRejected' });
            fail(MESSAGES.sessionEnded);
            return;
          }
          lastError = MESSAGES.unreachable;
          scheduleReconnect();
        },
      );
  }

  // ------------------------------------------------------------ registration

  function handleCap(msg) {
    const sub = (msg.params[1] || '').toUpperCase();
    if (sub === 'LS') {
      const full = capCollector.feed(msg.params);
      if (!full || phase !== 'cap') return;
      capValues = new Map([...full].map(([k, v]) => [k.toLowerCase(), v]));
      if (!saslSupportsPlain(full)) {
        fatal(MESSAGES.noSasl);
        return;
      }
      phase = 'capreq';
      requestCaps(chooseCaps(full));
      return;
    }
    if (sub === 'ACK') {
      applyAck(enabled, msg.params[msg.params.length - 1]);
      if (phase === 'capreq') {
        if (!enabled.has('sasl')) {
          fatal(MESSAGES.noSasl);
          return;
        }
        phase = 'sasl';
        dispatch({ type: 'connection', status: 'authenticating' });
        sendLine('AUTHENTICATE PLAIN');
      }
      return;
    }
    if (sub === 'NAK') {
      if (phase !== 'capreq') return;
      // CAP REQ is atomic. Retry without optional caps, then with sasl alone.
      capRetry += 1;
      if (capRetry === 1) {
        requestCaps(lastCapRequest.filter((c) => c !== 'echo-message' && c !== MULTILINE_CAP));
      } else if (capRetry === 2) {
        requestCaps(['sasl']);
      } else {
        fatal(MESSAGES.noSasl);
      }
      return;
    }
    if (sub === 'DEL') {
      for (const c of String(msg.params[msg.params.length - 1]).split(' ')) enabled.delete(c.toLowerCase());
    }
  }

  let lastCapRequest = [];
  function requestCaps(list) {
    lastCapRequest = list.length ? list : ['sasl'];
    sendLine(serializeLine('CAP', ['REQ', lastCapRequest.join(' ')], null, { trailing: true }));
  }

  function onAuthenticate(msg) {
    if (phase !== 'sasl' || msg.params[0] !== '+' || !creds || !creds.password) return;
    for (const chunk of authenticateChunks(plainPayload(creds.account, creds.password))) {
      sendLine(`AUTHENTICATE ${chunk}`);
    }
    usedTicket = Boolean(creds.ticket);
    // With tickets, nothing is reused: the next connect asks for a fresh one.
    if (creds.refresh) {
      creds.password = null;
      creds.ticket = false;
    }
  }

  function onSaslSuccess() {
    if (phase !== 'sasl') return;
    phase = 'registering';
    dispatch({ type: 'connection', status: 'registering' });
    const nick = state.self.nick || sanitizeNick(creds.account);
    sendLine('CAP END');
    sendLine(serializeLine('NICK', [nick]));
    sendLine(serializeLine('USER', [nick, '0', '*', creds.account], null, { trailing: true }));
  }

  function onWelcome(msg) {
    phase = 'ready';
    if (regTimer !== null) timers.clearTimeout(regTimer);
    regTimer = null;
    reconnectAttempt = 0;
    dispatch({ type: 'registered', nick: msg.params[0], caps: [...enabled], isupport });
    dispatch({ type: 'connection', status: 'ready' });
    const seen = new Set();
    const channels = [];
    for (const c of [...config.defaultChannels, ...memory.load(state.self.account), ...rejoin]) {
      const name = normalizeChannelName(c);
      if (name && !seen.has(casefold(name))) {
        seen.add(casefold(name));
        channels.push(name);
      }
    }
    rejoin = [];
    for (const line of joinLines(channels)) sendLine(line);
    for (const c of state.conversations.values()) {
      if (c.type === 'dm') sendBackground(serializeLine('WHO', [c.name]));
    }
    if (awayIntent) sendLine(serializeLine('AWAY', [awayIntent], null, { trailing: true }));
    emit({ type: 'ready' });
  }

  // ------------------------------------------------------------ incoming

  function messageFromLine(msg) {
    const text = msg.params[1] ?? '';
    let kind = msg.command === 'NOTICE' ? 'notice' : 'privmsg';
    let body = text;
    const action = parseAction(text);
    if (action !== null) {
      kind = 'action';
      body = action;
    } else if (isCtcp(text)) {
      return null;
    }
    const priv = msg.command === 'PRIVMSG';
    return {
      msgid: msg.tags.msgid || null,
      author: msg.nick,
      account: msg.tags.account || null,
      text: body,
      time: parseServerTime(msg.tags.time) ?? now(),
      tags: msg.tags,
      kind,
      replyTo: priv ? replyTag(msg.tags) : null,
      fileId: priv ? msg.tags[TAGS.file] || null : null,
      e2e: msg.e2e ? (msg.e2e.ok ? 'ok' : 'fail') : null,
      e2eReason: msg.e2e && !msg.e2e.ok ? msg.e2e.reason : null,
    };
  }

  function onHistoryResult(res) {
    const messages = [];
    for (const line of res.lines) {
      if ((line.command === 'PRIVMSG' || line.command === 'NOTICE') && line.nick) {
        const m = messageFromLine(line);
        if (m) messages.push(m);
      }
    }
    dispatch({
      type: 'history',
      target: res.target,
      kind: res.kind,
      limit: res.limit,
      ok: res.ok,
      messages,
    });
    if (res.ok) {
      emit({ type: 'history', target: res.target, msgids: messages.map((m) => m.msgid).filter(Boolean) });
    }
  }

  function onPrivmsg(msg) {
    const target = msg.params[0];
    if (!target || !msg.nick) return;
    // A NOTICE from a bare prefix (no user@host) is a server notice, not a DM.
    if (msg.command === 'NOTICE' && !msg.user && !msg.host) return;
    const self = isSelf(state, msg.nick);
    const channel = isChannelName(target);
    const convName = channel || self ? target : msg.nick;
    if (self && !channel && msg.command === 'PRIVMSG') settleDmSend(target, false);
    const stateTag = msg.command === 'PRIVMSG' && !channel && !msg.e2e ? msg.tags[STATE_TAG] : undefined;
    if (e2ee && (stateTag === 'on' || stateTag === 'off')) {
      // A person turned encryption on or off for this DM. The line itself
      // is shown as it is (plain words).
      Promise.resolve(e2ee.noteDmState(convName, stateTag === 'on', { by: msg.tags.account || msg.nick, ts: msg.tags.time || null }))
        .catch((e) => log('e2ee state', e))
        .then(() => emit({ type: 'e2eeState', target: convName }));
    }
    const editOf = msg.command === 'PRIVMSG' ? msg.tags[TAGS.edit] : null;
    if (editOf) {
      // An edit replaces the target's text; it is never a message of its own.
      // An encrypted edit must name the message it replaces inside the
      // encryption (its root id); anything else is dropped.
      if (msg.e2e && msg.e2e.ok && !(e2ee && e2ee.innerOf(editOf) && e2ee.innerOf(editOf) === msg.e2e.payload?.e)) return;
      const action = {
        type: 'edit',
        target: convName,
        msgid: editOf,
        text: msg.params[1] ?? '',
        account: msg.tags.account || null,
        nick: msg.nick,
        e2e: msg.e2e ? (msg.e2e.ok ? 'ok' : 'fail') : null,
      };
      dispatch(action);
      return;
    }
    const m = messageFromLine(msg);
    if (!m) return;
    if (self) {
      // echo-message copy of our own line (or our message from another session).
      const echo = { type: 'echo', target, ...m };
      dispatch(echo);
      emitQuoted(target, echo.result);
      return;
    }
    const action = { type: 'message', target: convName, convType: channel ? 'channel' : 'dm', ...m };
    dispatch(action);
    // A mention of us: our nick, or (channel PRIVMSG) @channel / @everyone /
    // @here, or a user group we are in (sidecar docs/API.md, "Activity").
    const mention =
      m.kind !== 'notice' &&
      mentionsViewer(m.text, {
        nick: selfNick(),
        account: state.self.account,
        channel,
        groups: state.side?.groups?.index || null,
      });
    if (m.kind !== 'notice' && (!channel || mention)) {
      emit({ type: 'mention', target: convName, message: m, direct: !channel });
    }
    if (action.result && action.result.added) {
      emit({ type: 'incoming', target: convName, msg: action.result.msg, channel, mention });
    }
    emitQuoted(convName, action.result);
  }

  /** A forward arrived live: its quote card needs the sidecar (features.js). */
  function emitQuoted(target, result) {
    const m = result && result.msg;
    if (m && m.msgid && m.quoteId && !m.quoted) emit({ type: 'quoted', target, msg: m });
  }

  function onTagmsg(msg) {
    const target = msg.params[0];
    if (!target || !msg.nick) return;
    const self = isSelf(state, msg.nick);
    const convName = isChannelName(target) || self ? target : msg.nick;
    if (self && !isChannelName(target)) settleDmSend(target, Boolean(msg.tags[TYPING_TAG]));
    const sender = { account: msg.tags.account || null, nick: msg.nick };
    const del = msg.tags[TAGS.del];
    if (del) {
      dispatch({ type: 'delete', target: convName, msgid: del, ...sender });
      return;
    }
    const parent = replyTag(msg.tags);
    const typing = typingTag(msg.tags);
    if (typing) {
      const action = { type: 'typing', target: convName, root: parent, nick: msg.nick, status: typing, now: now() };
      dispatch(action);
      if (action.result) scheduleTypingPrune();
    }
    if (!parent) return; // other tag-only events
    const who = sender.account || msg.nick;
    const un = unreactTag(msg.tags);
    if (un) dispatch({ type: 'reaction', target: convName, msgid: parent, reaction: un, account: who, remove: true });
    const r = reactTag(msg.tags);
    if (r && byteLength(r) <= MAX_REACTION_BYTES) {
      const action = { type: 'reaction', target: convName, msgid: parent, reaction: r, account: who, remove: false };
      dispatch(action);
      if (!self && action.result && action.result.changed) {
        emit({ type: 'reacted', target: convName, msg: action.result.msg, actor: msg.nick, reaction: r });
      }
    }
  }

  // One timer for the soonest typing expiry, so the status line clears itself.
  let typingTimer = null;
  function clearTypingTimer() {
    if (typingTimer !== null) timers.clearTimeout(typingTimer);
    typingTimer = null;
  }
  function scheduleTypingPrune() {
    clearTypingTimer();
    const at = nextTypingExpiry(state.typing);
    if (at === null) return;
    typingTimer = timers.setTimeout(() => {
      typingTimer = null;
      const action = { type: 'typingPrune', now: now() };
      dispatch(action);
      scheduleTypingPrune();
    }, Math.max(0, at - now()));
  }

  function onJoin(msg) {
    const channel = msg.params[0];
    if (!channel || !msg.nick) return;
    const key = casefold(channel);
    const self = isSelf(state, msg.nick);
    const focus = self && pendingFocus.delete(key);
    dispatch({ type: 'join', channel, nick: msg.nick, account: msg.tags.account || null, focus });
    if (!self) {
      emit({ type: 'memberJoined', channel, nick: msg.nick, account: msg.tags.account || null });
      return;
    }
    emit({ type: 'selfJoin', channel });
    memory.add(state.self.account, channel);
    sendBackground(serializeLine('MODE', [channel]));
    sendBackground(serializeLine('WHO', [channel]));
    if (pendingPrivate.delete(key)) {
      opAction.set(key, 'mode');
      sendLine(serializeLine('MODE', [channel, '+i']));
    }
    if (canHistory() && hasCap('draft/chathistory')) {
      history.request({ target: channel, kind: 'latest', limit: HISTORY_PAGE });
    }
  }

  const CHANNEL_ERRORS = {
    403: (c) => `No such channel: ${c}`,
    405: (c) => `You have joined too many channels to join ${c}.`,
    471: (c) => `${c} is full.`,
    473: (c) => `${c} is private. Ask a member to invite you.`,
    474: (c) => `You are banned from ${c}, so you cannot join it. Ask one of its operators to lift the ban.`,
    475: (c) => `${c} needs a key to join.`,
  };

  /** A channel as named in toasts: group DMs never show their `#gdm-…` name. */
  const shownName = (c) => (isGroupDmName(c) ? 'this group message' : c);

  function onOpError(raw) {
    const channel = shownName(raw);
    const key = casefold(raw);
    const what = opAction.get(key);
    opAction.delete(key);
    const text =
      what === 'topic'
        ? `Only channel operators can change the topic in ${channel}.`
        : what === 'invite'
          ? `Only channel operators can invite people to ${channel}.`
          : what === 'mode'
            ? `Only channel operators can change the settings of ${channel}.`
            : what === 'kick'
              ? `Only channel operators can remove people from ${channel}.`
              : what === 'op'
                ? `Only channel operators can make others operators in ${channel}.`
                : what === 'ban'
                  ? `Only channel operators can ban people from ${channel}.`
                  : what === 'archive'
                    ? `Only channel operators can archive or unarchive ${channel}.`
                    : what === 'rename'
                      ? `Only channel operators can rename ${channel}.`
                      : `You need to be a channel operator in ${channel} to do that.`;
    dispatch({ type: 'toast', text });
  }

  /**
   * A channel we know of is now called `to`: rekey the state and every
   * per-channel record here, remember the new name, and tell listeners
   * (features rekeys drafts and the sidecar caches). `text` is the line
   * shown in the channel (none for a JOIN redirect).
   */
  function onRenamed({ from, to, by = null, reason = '', time = now(), redirect = false }) {
    const self = !!by && isSelf(state, by);
    const text = redirect ? '' : renamedText({ by: by || '', from, to, self, reason });
    const a = { type: 'rename', from, to, text, time };
    reduce(state, a);
    const f = casefold(from);
    const t = casefold(to);
    if (f !== t) {
      rekeyMap(opAction, f, t);
      rekeySet(pendingFocus, f, t);
      rekeySet(pendingPrivate, f, t);
    }
    if (opAction.get(t) === 'rename') opAction.delete(t);
    if (lastBatch && casefold(lastBatch.target) === f) lastBatch = { ...lastBatch, target: to };
    rejoin = rejoin.map((c) => (casefold(c) === f ? to : c));
    if (state.self.account && !memory.rename(state.self.account, from, to) && a.result.conv?.joined) {
      memory.add(state.self.account, to);
    }
    // 'renamed' first: features rekeys its own per-conversation state before
    // the change below looks at the (new) active key.
    emit({ type: 'renamed', from, to, by, self, redirect });
    emit();
  }

  /** `FAIL JOIN CHANNEL_RENAMED <old> <new>` or `470 <me> <old> <new>`. */
  function onJoinRedirect(from, to, { join }) {
    if (!isChannelName(from || '') || !isChannelName(to || '') || /[\s,]/.test(to)) return;
    const f = casefold(from);
    const focus = pendingFocus.has(f);
    onRenamed({ from, to, redirect: true });
    // With the cap the server leaves the JOIN to us; without it (470) it
    // has already joined us to the new name.
    if (join) {
      if (focus) pendingFocus.add(casefold(to));
      sendLine(serializeLine('JOIN', [to]));
    }
    dispatch({ type: 'toast', text: `${from} is now called ${to}.`, level: 'info' });
  }

  /** Whether `msg` carries an encrypted DM that must be opened first. */
  function needsOpen(msg) {
    if (!e2ee || (msg.command !== 'PRIVMSG' && msg.command !== 'NOTICE')) return false;
    const target = msg.params[0] || '';
    if (!target || isChannelName(target)) return false;
    return msg.tags[E2E_TAG] !== undefined || isEnvelopeText(msg.params[1]);
  }

  /**
   * Open an encrypted line in place: its text becomes the plain text ('' when
   * it cannot be read) and `msg.e2e` holds {ok, reason, payload}.
   */
  async function openLine(msg) {
    const text = msg.params[1] ?? '';
    const sender = msg.tags.account || msg.nick || '';
    const recipient = msg.params[0] || '';
    let r;
    if (!isEnvelopeText(text)) {
      // Tagged encrypted but not an envelope: never shown as if it were.
      r = { ok: false, reason: 'damaged' };
    } else {
      try {
        r = await e2ee.openFor({ text, sender, recipient, msgid: msg.tags[TAGS.edit] ? null : msg.tags.msgid || null });
      } catch (e) {
        log('e2ee open', e);
        r = { ok: false, reason: 'damaged' };
      }
    }
    msg.e2e = r.ok ? { ok: true, payload: r.payload } : { ok: false, reason: r.reason || 'damaged' };
    msg.params[1] = r.ok ? r.text : '';
  }

  /** Take a raw line in order; encrypted ones are opened before anything after them. */
  function feedLine(raw) {
    if (inBusy || inQueue.length) {
      inQueue.push(raw);
      return;
    }
    processLine(raw);
  }

  function processLine(raw) {
    const msg = parseLine(raw);
    if (!msg) return;
    if (!needsOpen(msg)) {
      handleMsg(msg);
      return;
    }
    inBusy = true;
    const epoch = inEpoch;
    openLine(msg).then(
      () => {
        if (epoch !== inEpoch) return;
        inBusy = false;
        try {
          handleMsg(msg);
        } catch (e) {
          log('line handler error', e);
        }
        drainLines();
      },
      (e) => {
        log('e2ee open failed', e);
        if (epoch !== inEpoch) return;
        inBusy = false;
        drainLines();
      },
    );
  }

  function drainLines() {
    while (!inBusy && inQueue.length) {
      const raw = inQueue.shift();
      try {
        processLine(raw);
      } catch (e) {
        log('line handler error', e, raw);
      }
    }
  }

  function handleMsg(parsed) {
    let msg = parsed;
    // A draft/multiline batch (live, or nested in CHATHISTORY) becomes one
    // PRIVMSG/NOTICE once it closes; its lines are never messages of their own.
    const ml = multiline.feed(msg);
    if (ml) {
      if (!ml.message) return;
      msg = ml.message;
    }
    if (history.capture(msg)) return;
    const p = msg.params;
    const time = parseServerTime(msg.tags.time) ?? now();

    if (SASL_FAILURE_NUMERICS.has(msg.command) && phase === 'sasl') {
      const detail = (p[p.length - 1] || '').toLowerCase();
      if (detail.includes('tls')) {
        fatal(MESSAGES.tlsRequired);
      } else if (usedTicket) {
        // A ticket was refused (expired, or the daemon's secret differs).
        emit({ type: 'ticketRejected' });
        fatal(MESSAGES.sessionEnded);
      } else {
        fatal(MESSAGES.authFailed);
      }
      return;
    }

    switch (msg.command) {
      case 'PING':
        pacer.enqueueUrgent(serializeLine('PONG', [p[p.length - 1] ?? ''], null, { trailing: true }));
        return;
      case 'CAP':
        handleCap(msg);
        return;
      case 'AUTHENTICATE':
        onAuthenticate(msg);
        return;
      case '903':
        onSaslSuccess();
        return;
      case '001':
        onWelcome(msg);
        return;
      case '005':
        parseIsupport(p, isupport);
        if (phase === 'ready') dispatch({ type: 'isupport', tokens: { ...isupport } });
        return;
      case '433':
        if (phase !== 'ready') {
          if (state.registeredOnce) {
            // Our previous session may still hold the nick: retry with backoff.
            lastError = `The nickname ${p[1]} is still in use; retrying.`;
            retryNick = true;
            dropSocket();
            onClosed();
          } else {
            fatal(`The nickname ${p[1]} is already in use. Sign out other sessions and try again.`);
          }
        } else {
          dispatch({ type: 'toast', text: `The nickname ${p[1]} is already in use.` });
        }
        return;
      case '432':
        if (phase !== 'ready') fatal(`The account name cannot be used as a nickname.`);
        return;
      case 'ERROR':
        lastError = p[0] || null;
        return;
      case 'BATCH': {
        const ref = p[0] || '';
        if (ref.startsWith('+')) history.batchStart(ref.slice(1), p[1] || '');
        else if (ref.startsWith('-')) history.batchEnd(ref.slice(1));
        return;
      }
      case 'PRIVMSG':
      case 'NOTICE':
        onPrivmsg(msg);
        return;
      case 'TAGMSG':
        onTagmsg(msg);
        return;
      case 'JOIN':
        onJoin(msg);
        return;
      case 'PART':
        if (!p[0] || !msg.nick) return;
        dispatch({ type: 'part', channel: p[0], nick: msg.nick });
        if (isSelf(state, msg.nick)) {
          memory.remove(state.self.account, p[0]);
          emit({ type: 'selfPart', channel: p[0] });
        } else {
          emit({ type: 'memberLeft', channel: p[0], nick: msg.nick });
        }
        return;
      case 'KICK':
        if (!p[0] || !p[1]) return;
        if (isSelf(state, p[1])) memory.remove(state.self.account, p[0]);
        dispatch({ type: 'kick', channel: p[0], nick: p[1], by: msg.nick || msg.server, reason: p[2] || '', time });
        if (!isSelf(state, p[1])) emit({ type: 'memberLeft', channel: p[0], nick: p[1], kicked: true });
        return;
      case 'QUIT':
        if (msg.nick) dispatch({ type: 'quit', nick: msg.nick });
        return;
      case 'NICK':
        if (msg.nick && p[0]) dispatch({ type: 'nick', from: msg.nick, to: p[0] });
        return;
      case 'MODE':
        if (isChannelName(p[0]) && p[1]) {
          opAction.delete(casefold(p[0]));
          const changes = parseModeChanges(p[1], p.slice(2), isupport);
          dispatch({ type: 'mode', channel: p[0], changes });
          emit({ type: 'modeChange', channel: p[0], changes, by: msg.nick || msg.server || null });
        }
        return;
      case 'TOPIC':
        if (!p[0]) return;
        opAction.delete(casefold(p[0]));
        dispatch({ type: 'topic', channel: p[0], topic: p[1] || '', by: msg.nick, time });
        return;
      case 'AWAY':
        if (msg.nick) dispatch({ type: 'away', nick: msg.nick, message: p.length ? p[0] : null });
        return;
      case 'INVITE':
        if (p[1] && isSelf(state, p[0])) dispatch({ type: 'invite', channel: p[1], from: msg.nick });
        return;
      case 'RENAME':
        // :op RENAME <old> <new> [:reason] (draft/channel-rename)
        if (!isChannelName(p[0] || '') || !isChannelName(p[1] || '')) return;
        onRenamed({ from: p[0], to: p[1], by: msg.nick || msg.server || null, reason: p[2] || '', time });
        return;
      case 'FAIL': {
        const cmd = (p[0] || '').toUpperCase();
        if (cmd === 'RENAME') {
          if (p[2]) opAction.delete(casefold(p[2]));
          dispatch({ type: 'toast', text: renameFailText(p) });
          return;
        }
        if (cmd === 'JOIN' && (p[1] || '').toUpperCase() === 'CHANNEL_RENAMED') {
          onJoinRedirect(p[2], p[3], { join: true });
          return;
        }
        const batchFail = cmd === 'BATCH' ? multilineFailText(p) : null;
        if (cmd === 'CHATHISTORY') history.error(null, p[p.length - 1]);
        else if (batchFail) onBatchFail(batchFail, time);
        else dispatch({ type: 'toast', text: p[p.length - 1] || 'The server rejected a request.' });
        return;
      }
      default:
        break;
    }
    handleNumeric(msg, time);
  }

  function handleNumeric(msg, time) {
    const p = msg.params;
    switch (msg.command) {
      case '331':
        dispatch({ type: 'topic', channel: p[1], topic: '' });
        return;
      case '332':
        dispatch({ type: 'topic', channel: p[1], topic: p[2] || '' });
        return;
      case '353': {
        const symbols = (/\)(.*)$/.exec(String(isupport.PREFIX || '(o)@')) || [])[1] || '@';
        const names = String(p[3] || '')
          .split(' ')
          .filter(Boolean)
          .map((n) => {
            let i = 0;
            while (i < n.length && symbols.includes(n[i])) i++;
            return { nick: n.slice(i), op: n.slice(0, i).includes('@') };
          })
          .filter((n) => n.nick);
        dispatch({ type: 'names', channel: p[2], names });
        return;
      }
      case '366':
        dispatch({ type: 'namesEnd', channel: p[1] });
        return;
      case '324':
        dispatch({ type: 'modeIs', channel: p[1], modes: p[2] || '' });
        emit({ type: 'modeIs', channel: p[1] });
        return;
      case '367':
        // 367 <me> <#c> <mask> [setter time]: one ban (MODE #c b).
        if (p[1] && p[2]) dispatch({ type: 'banItem', channel: p[1], mask: p[2] });
        return;
      case '368':
        if (p[1]) dispatch({ type: 'bansEnd', channel: p[1] });
        return;
      case '441': {
        // 441 <me> <nick> <#c>: the target is not in the channel (or, for +o, not connected).
        const key = casefold(p[2] || '');
        const what = opAction.get(key);
        opAction.delete(key);
        const where = shownName(p[2] || 'that channel');
        const text =
          what === 'op'
            ? `${p[1]} is not online right now. Only people who are connected can be made operators or have it removed.`
            : what === 'kick'
              ? `${p[1]} is not a member of ${where}.`
              : `${p[1]} is not in ${where}.`;
        dispatch({ type: 'toast', text });
        return;
      }
      case '315': {
        const mask = p[1] || '';
        if (mask && !isChannelName(mask)) dispatch({ type: 'whoEnd', mask: mask === '0' ? '*' : mask, seen: whoSeen });
        whoSeen = [];
        return;
      }
      case '352': {
        const flags = p[6] || '';
        if (p[5]) whoSeen.push(p[5]);
        dispatch({
          type: 'who',
          channel: isChannelName(p[1]) ? p[1] : null,
          nick: p[5],
          away: flags.startsWith('G'),
          op: flags.includes('@'),
        });
        return;
      }
      case '321':
        dispatch({ type: 'listStart' });
        return;
      case '322':
        dispatch({ type: 'listItem', channel: p[1], users: Number(p[2]) || 0, topic: p[3] || '' });
        return;
      case '323':
        dispatch({ type: 'listEnd' });
        return;
      case '341':
        dispatch({ type: 'system', target: p[2], text: `Invited ${p[1]} to ${shownName(p[2])}.`, time, level: 'info' });
        return;
      case '301':
        dispatch({ type: 'away', nick: p[1], message: p[2] || 'Away' });
        return;
      case '305':
        dispatch({ type: 'selfAway', away: false });
        return;
      case '306':
        dispatch({ type: 'selfAway', away: true, message: awayIntent || 'Away' });
        return;
      case '401': {
        const nick = p[1];
        if (nick) dispatch({ type: 'whoEnd', mask: nick, seen: [] });
        if (nick && takeDmSend(nick)?.typing) return; // typing is best effort
        const conv = getConversation(state, nick);
        const text = `${nick} is not online.`;
        if (conv && conv.type === 'dm') dispatch({ type: 'sendFailed', target: nick, reason: text, time });
        else dispatch({ type: 'toast', text });
        return;
      }
      case '404': {
        // An archived channel refuses everything sent to it (protocol.md "Archived channels").
        const c = getConversation(state, p[1]);
        const why = c && c.modes.has('A')
          ? `${shownName(p[1])} is archived, so nothing can be sent to it.`
          : `Your message could not be sent to ${shownName(p[1])}.`;
        dispatch({ type: 'sendFailed', target: p[1], reason: why, time });
        return;
      }
      case '442':
        if (history.error(p[1], 'not on channel')) return;
        dispatch({ type: 'toast', text: `You are not in ${shownName(p[1])}.` });
        return;
      case '443':
        dispatch({ type: 'toast', text: `${p[1]} is already in ${shownName(p[2])}.`, level: 'info' });
        return;
      case '482':
        onOpError(p[1]);
        return;
      case '470':
        // 470 <me> <old> <new>: forwarded (a renamed channel, no cap).
        onJoinRedirect(p[1], p[2], { join: false });
        return;
      case '400':
      case '421':
        if ((p[1] || '').toUpperCase() === 'CHATHISTORY') history.error(null, p[p.length - 1]);
        return;
      case '417':
        dispatch({ type: 'toast', text: 'That message was too long for the server.' });
        return;
      default:
        if (CHANNEL_ERRORS[msg.command]) {
          if (msg.command === '403' && history.error(p[1], 'no such channel')) return;
          pendingFocus.delete(casefold(p[1] || ''));
          pendingPrivate.delete(casefold(p[1] || ''));
          const text = CHANNEL_ERRORS[msg.command](shownName(p[1]));
          dispatch({ type: 'toast', text: text.charAt(0).toUpperCase() + text.slice(1) });
        }
    }
  }

  /** FAIL BATCH MULTILINE_*: the last batch we sent was refused, nothing was delivered. */
  function onBatchFail(text, time) {
    const b = lastBatch;
    lastBatch = null;
    if (b && b.kind === 'message' && getConversation(state, b.target)) {
      dispatch({ type: 'sendFailed', target: b.target, reason: text, time });
    } else {
      dispatch({ type: 'toast', text });
    }
  }

  // ------------------------------------------------------------ outgoing text

  /** {maxBytes, maxLines} when this connection sends multiline batches, else null. */
  function multilineLimits() {
    if (!hasCap('batch') || !hasCap(MULTILINE_CAP)) return null;
    return parseMultilineCap(capValues.get(MULTILINE_CAP));
  }

  /**
   * How `text` goes to `target`. With draft/multiline: one PRIVMSG when it
   * is a single short line, else one batch ({plan}), or {error} when it is
   * over the server's limits (nothing is ever split silently). Without it:
   * `legacy(singleLineBytes)` gives the payloads, as before.
   * Returns {parts: [...]} | {plan} | {error}; `parts` is empty for blank text.
   */
  function outgoing(target, text, legacy) {
    const nick = selfNick() || '';
    const single = maxMessageBytes({ nick, user: nick, target });
    const limits = multilineLimits();
    if (!limits) return { parts: legacy(single) };
    const value = normalizeMultiline(text);
    if (!value) return { parts: [] };
    if (!needsBatch(value, single)) return { parts: [value] };
    const plan = multilinePlan(value, limits);
    if (!plan.ok) return { error: overLimitMessage(plan, limits) };
    return { plan };
  }

  /** Queue one multiline batch as a single paced unit. */
  function sendBatch(target, plan, tags, kind) {
    batchSeq += 1;
    const ref = `ml${batchSeq}`;
    lastBatch = { target, kind };
    pacer.enqueueGroup(batchLines(ref, 'PRIVMSG', target, plan, tags));
  }

  // ------------------------------------------------------------ public API

  function ready() {
    return phase === 'ready';
  }

  function requireReady() {
    if (ready()) return true;
    dispatch({ type: 'toast', text: MESSAGES.notConnected });
    return false;
  }

  /** Tags of a thread reply (null for a top-level message); `wide` adds `+dsc/broadcast`. */
  function replyTagsFor(replyTo, wide) {
    if (!replyTo) return null;
    return wide ? { [TAGS.reply]: replyTo, [BROADCAST_TAG]: '' } : { [TAGS.reply]: replyTo };
  }

  function requireTags() {
    if (hasCap('message-tags')) return true;
    dispatch({ type: 'toast', text: MESSAGES.noTags });
    return false;
  }

  function selfSender() {
    return { account: state.self.account, nick: state.self.nick };
  }

  // ------------------------------------------------------------ encrypted DMs

  /** 'plain' | 'encrypt' | {blocked: words}: how a new message to `target` goes. */
  function e2eeMode(target) {
    if (!e2ee || !target || isChannelName(target) || isGroupDmName(target)) return 'plain';
    return e2ee.modeFor(target);
  }

  /** A local copy that never left: mark it failed, with the reason. */
  function failLocal(target, id, reason) {
    dispatch({
      type: 'mutate',
      fn: (st) => {
        const conv = getConversation(st, target);
        const m = conv && conv.log.items.find((x) => x.id === id);
        if (m && !m.msgid) {
          m.pending = false;
          m.failed = true;
          conv.log.rev++;
        }
      },
    });
    if (reason) dispatch({ type: 'toast', text: reason });
  }

  /**
   * Seal `body` for the DM with `target` and queue one tagged PRIVMSG. Sends
   * leave in the order they were made; a failure marks `localId` failed and
   * says why. Nothing is ever sent plain instead.
   */
  function queueSealed(target, body, tags, { localId = null, replaces = null, onFail = null } = {}) {
    const epochAt = inEpoch;
    sealChain = sealChain
      .then(async () => {
        const sealed = await e2ee.sealFor(target, body, { replaces });
        if (!ready() || epochAt !== inEpoch) throw new Error(MESSAGES.notConnected);
        sendLine(serializeLine('PRIVMSG', [target, sealed.text], { [E2E_TAG]: '1', ...(tags || {}) }, { trailing: true }));
      })
      .catch((e) => {
        log('encrypted send failed', e);
        const why = (e && e.message) || E2EE_TEXT.tryLater;
        if (localId) failLocal(target, localId, why);
        else dispatch({ type: 'toast', text: why });
        if (onFail) onFail(e);
      });
    return sealChain;
  }

  function blockedText(mode) {
    return mode && typeof mode === 'object' ? mode.blocked : null;
  }

  /** Send composer text (or a /me action) encrypted. Returns 1 when queued, else 0. */
  function sendEncrypted(target, text, { replyTo = null, broadcast = false, action = false } = {}) {
    const mode = e2eeMode(target);
    if (blockedText(mode)) {
      dispatch({ type: 'toast', text: blockedText(mode) });
      return 0;
    }
    if (!requireReady() || !requireTags()) return 0;
    // One envelope holds the whole text, line breaks included.
    const value = action ? composerLines(text).join(' ').trim() : normalizeMultiline(text);
    if (!value) return 0;
    const body = action ? `\u0001ACTION ${value}\u0001` : value;
    if (!e2ee.checkLength(body)) {
      dispatch({ type: 'toast', text: E2EE_TEXT.tooLong });
      return 0;
    }
    const wide = Boolean(replyTo && broadcast);
    localSeq += 1;
    const id = `local-${localSeq}`;
    const local = { type: 'localEcho', id, target, text: value, time: now(), pending: hasCap('echo-message'), replyTo, broadcast: wide, e2e: 'ok' };
    reduce(state, local);
    if (action && local.result && local.result.msg) local.result.msg.kind = 'action';
    emit();
    queueSealed(target, body, replyTagsFor(replyTo, wide), { localId: id });
    return 1;
  }

  const api = {
    state,
    config,

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    /**
     * Start a sign-in. Returns false (and sets an error) when blocked up front.
     * With `refresh` (an async function returning a fresh IRC ticket),
     * `password` is a session ticket and every reconnect gets a new one.
     */
    signIn(account, password, { refresh = null } = {}) {
      const acct = String(account || '').trim();
      if (!acct || !password) {
        dispatch({ type: 'connection', status: 'failed', error: 'Enter your account name and password.' });
        return false;
      }
      let url;
      try {
        url = resolveIrcUrl(config.ircUrl, location);
      } catch (e) {
        dispatch({ type: 'connection', status: 'failed', error: String(e.message || e) });
        return false;
      }
      if (!credentialsAllowed(url, config.allowInsecure)) {
        dispatch({ type: 'connection', status: 'failed', error: MESSAGES.insecure });
        return false;
      }
      clearTimers();
      dropSocket();
      dispatch({ type: 'reset' });
      creds = {
        account: acct,
        password: String(password),
        refresh: typeof refresh === 'function' ? refresh : null,
        ticket: typeof refresh === 'function',
      };
      usedTicket = false;
      intentionalClose = false;
      reconnectAttempt = 0;
      awayIntent = null;
      rejoin = [];
      dispatch({ type: 'signedIn', nick: sanitizeNick(acct), account: acct });
      dispatch({ type: 'connection', status: 'connecting' });
      connect();
      return true;
    },

    signOut() {
      intentionalClose = true;
      creds = null;
      clearTimers();
      if (socket && open) {
        try {
          socket.send('QUIT :Signed out');
        } catch {
          // ignore
        }
      }
      dropSocket();
      phase = 'idle';
      dispatch({ type: 'reset' });
      dispatch({ type: 'connection', status: 'idle' });
    },

    /** True while credentials are held in memory (for tests and diagnostics). */
    hasCredentials() {
      return creds !== null;
    },

    /** True while the account password itself is held (not a ticket). */
    hasPassword() {
      return Boolean(creds && creds.password && !creds.ticket);
    },

    /**
     * Switch to IRC session tickets: drop the password and use `refresh()`
     * (an async function returning a fresh ticket) before every reconnect.
     * If SASL is still under way, the password goes once it has been sent.
     */
    useTickets(refresh) {
      if (!creds || typeof refresh !== 'function') return false;
      creds.refresh = refresh;
      if (!['connecting', 'cap', 'capreq', 'sasl'].includes(phase)) {
        creds.password = null;
        creds.ticket = false;
      }
      return true;
    },

    /** True when reconnects sign in with IRC session tickets. */
    usesTickets() {
      return Boolean(creds && creds.refresh);
    },

    caps() {
      return [...enabled];
    },

    isReady: ready,

    setActive(name) {
      dispatch({ type: 'setActive', name });
    },

    /**
     * Send composer text to a conversation. Returns the number of messages
     * queued (0 when nothing was sent). With draft/multiline, text with a
     * line break or longer than one line is one batch (1); without it, one
     * PRIVMSG per line as before. With `replyTo` (a msgid) it is a thread reply;
     * `broadcast` also sends that reply to the conversation (`+dsc/broadcast`).
     */
    sendMessage(target, text, { replyTo = null, broadcast = false } = {}) {
      if (!target) return 0;
      if (e2eeMode(target) !== 'plain') return sendEncrypted(target, text, { replyTo, broadcast });
      if (!requireReady()) return 0;
      if (replyTo && !requireTags()) return 0;
      const out = outgoing(target, text, (single) => outgoingMessages(text, single));
      if (out.error) {
        dispatch({ type: 'toast', text: out.error });
        return 0;
      }
      const echo = hasCap('echo-message');
      const wide = Boolean(replyTo && broadcast);
      const tags = replyTagsFor(replyTo, wide);
      if (out.plan) {
        // One message: the local copy holds exactly the value the echo carries.
        localSeq += 1;
        dispatch({ type: 'localEcho', id: `local-${localSeq}`, target, text: out.plan.text, time: now(), pending: echo, replyTo, broadcast: wide });
        sendBatch(target, out.plan, tags, 'message');
        return 1;
      }
      const parts = out.parts;
      for (const part of parts) {
        localSeq += 1;
        dispatch({ type: 'localEcho', id: `local-${localSeq}`, target, text: part, time: now(), pending: echo, replyTo, broadcast: wide });
        sendLine(serializeLine('PRIVMSG', [target, part], tags, { trailing: true }));
      }
      return parts.length;
    },

    /**
     * Send `/me` text as a CTCP ACTION. The local copy is an action line (its
     * text is the unwrapped action), so it renders like an incoming one and the
     * echo-message copy reconciles with it. Returns the number of lines queued.
     */
    sendAction(target, text, { replyTo = null, broadcast = false } = {}) {
      if (!target) return 0;
      if (e2eeMode(target) !== 'plain') return sendEncrypted(target, text, { replyTo, broadcast, action: true });
      const body = composerLines(text).join(' ').trim();
      if (!body) return 0;
      if (!requireReady()) return 0;
      if (replyTo && !requireTags()) return 0;
      const nick = selfNick();
      // "\x01ACTION " + "\x01" wraps every line.
      const room = Math.max(1, maxMessageBytes({ nick, user: nick, target }) - 9);
      const echo = hasCap('echo-message');
      const wide = Boolean(replyTo && broadcast);
      const tags = replyTagsFor(replyTo, wide);
      const parts = splitByBytes(body, room);
      for (const part of parts) {
        localSeq += 1;
        const action = { type: 'localEcho', id: `local-${localSeq}`, target, text: part, time: now(), pending: echo, replyTo, broadcast: wide };
        reduce(state, action);
        if (action.result && action.result.msg) action.result.msg.kind = 'action';
        emit();
        sendLine(serializeLine('PRIVMSG', [target, `\u0001ACTION ${part}\u0001`], tags, { trailing: true }));
      }
      return parts.length;
    },

    /** Remove `nick` from `channel` (KICK), with an optional reason. */
    kick(channel, nick, reason = '') {
      const n = String(nick || '').trim().replace(/^@/, '');
      if (!channel || !isValidNick(n, Number(isupport.NICKLEN) || 50)) {
        dispatch({ type: 'toast', text: 'Enter a valid nickname to remove.' });
        return false;
      }
      if (!requireReady()) return false;
      const why = stripControls(String(reason || '').replace(/[\r\n]+/g, ' ')).trim();
      opAction.set(casefold(channel), 'kick');
      sendLine(why ? serializeLine('KICK', [channel, n, why], null, { trailing: true }) : serializeLine('KICK', [channel, n]));
      return true;
    },

    /**
     * Change channel modes: `MODE <channel> <modes> [args...]`, e.g.
     * setMode('#c', '+o', ['bob']), setMode('#c', '+b', ['bob!*@*']),
     * setMode('#c', '+A'). `action` names it for a 482 toast:
     * 'mode' | 'op' | 'ban' | 'archive'.
     */
    setMode(channel, modes, args = [], { action = 'mode' } = {}) {
      const m = String(modes || '');
      if (!isChannelName(channel || '') || !/^[+-][A-Za-z]+$/.test(m)) return false;
      const params = (args || []).map((x) => String(x || '').trim());
      if (params.some((x) => !x || /[\s\x00-\x1f]/.test(x) || x.startsWith(':'))) return false;
      if (!requireReady()) return false;
      opAction.set(casefold(channel), action);
      sendLine(serializeLine('MODE', [channel, m, ...params]));
      return true;
    },

    /** Ask for the ban list (MODE #c b): 367 lines, then 368, fill conv.bans. */
    listBans(channel) {
      const conv = getConversation(state, channel);
      if (!conv || conv.type !== 'channel' || !conv.joined || !ready()) return false;
      dispatch({ type: 'bansStart', channel: conv.name });
      sendLine(serializeLine('MODE', [conv.name, 'b']));
      return true;
    },

    /**
     * Send a `+typing` notification (active | paused | done). Silent no-op when
     * not connected or the server lacks message-tags: typing is best effort.
     */
    sendTyping(target, status, { replyTo = null } = {}) {
      if (!target || !['active', 'paused', 'done'].includes(status)) return false;
      if (!ready() || !hasCap('message-tags')) return false;
      if (isSelf(state, target)) return false;
      // An archived channel answers every TAGMSG with 404: never send typing there.
      if (getConversation(state, target)?.modes.has('A')) return false;
      const tags = { [TYPING_TAG]: status };
      if (replyTo) tags[TAGS.reply] = replyTo;
      sendBackground(serializeLine('TAGMSG', [target], tags));
      return true;
    },

    /** Post an uploaded file: a PRIVMSG whose text is `url`, tagged with the file id. */
    sendFile(target, file, url, { replyTo = null, broadcast = false } = {}) {
      if (!target || !file || !file.id) return false;
      if (e2eeMode(target) !== 'plain') {
        dispatch({ type: 'toast', text: E2EE_TEXT.noFiles });
        return false;
      }
      if (!requireReady() || !requireTags()) return false;
      const wide = Boolean(replyTo && broadcast);
      const tags = { [TAGS.file]: file.id, ...replyTagsFor(replyTo, wide) };
      localSeq += 1;
      dispatch({
        type: 'localEcho',
        id: `local-${localSeq}`,
        target,
        text: url,
        time: now(),
        pending: hasCap('echo-message'),
        replyTo,
        broadcast: wide,
        file,
        fileId: file.id,
      });
      sendLine(serializeLine('PRIVMSG', [target, url], tags, { trailing: true }));
      return true;
    },

    /**
     * Forward message `quoteId` to `target`: one message tagged
     * `+dsc/quote=<quoteId>` whose text is the note (or the placeholder).
     * With draft/multiline the note keeps its line breaks (one batch);
     * without it, the note is one line. Only the msgid goes on the wire,
     * never the quoted text.
     */
    sendForward(target, quoteId, note = '') {
      if (!target || !isQuoteId(quoteId)) return false;
      if (e2eeMode(target) !== 'plain') {
        dispatch({ type: 'toast', text: E2EE_TEXT.noForwardInto });
        return false;
      }
      if (!requireReady() || !requireTags()) return false;
      const text = normalizeMultiline(note) ? String(note) : FORWARD_PLACEHOLDER;
      const out = outgoing(target, text, (single) => [splitByBytes(forwardBody(note), single)[0]]);
      if (out.error) {
        dispatch({ type: 'toast', text: out.error });
        return false;
      }
      const body = out.plan ? out.plan.text : out.parts[0];
      const tags = { [QUOTE_TAG]: quoteId };
      localSeq += 1;
      dispatch({ type: 'localEcho', id: `local-${localSeq}`, target, text: body, time: now(), pending: hasCap('echo-message'), quoteId });
      if (out.plan) sendBatch(target, out.plan, tags, 'message');
      else sendLine(serializeLine('PRIVMSG', [target, body], tags, { trailing: true }));
      return true;
    },

    /** Add (or with `remove`, take back) a reaction to `msgid`. */
    react(target, msgid, reaction, { remove = false } = {}) {
      if (!target || !msgid || !reaction) return false;
      if (byteLength(reaction) > MAX_REACTION_BYTES) return false;
      if (!requireReady() || !requireTags()) return false;
      const tags = remove ? { [TAGS.unreact]: reaction, [TAGS.reply]: msgid } : { [TAGS.react]: reaction, [TAGS.reply]: msgid };
      dispatch({ type: 'reaction', target, msgid, reaction, account: state.self.account || state.self.nick, remove });
      sendLine(serializeLine('TAGMSG', [target], tags));
      return true;
    },

    /**
     * Replace the text of our own message. With draft/multiline the new text
     * keeps its line breaks (a batch with `+dsc/edit` on the opening line);
     * without it, multi-line text is joined into one line as before.
     */
    editMessage(target, msgid, text) {
      if (!target || !msgid) return false;
      const conv = getConversation(state, target);
      const old = conv && conv.log.byMsgid.get(msgid);
      if (old && old.e2e) return api.editEncrypted(target, msgid, text);
      if (e2eeMode(target) !== 'plain') {
        // Encryption is on: a plain edit would let the server read the new text.
        dispatch({ type: 'toast', text: E2EE_TEXT.plainEdit });
        return false;
      }
      const out = outgoing(target, text, (single) => {
        const lines = composerLines(text);
        return lines.length ? [splitByBytes(lines.join(' '), single)[0]] : [];
      });
      if (!out.error && !out.plan && !out.parts.length) return false;
      if (!requireReady() || !requireTags()) return false;
      if (out.error) {
        dispatch({ type: 'toast', text: out.error });
        return false;
      }
      const body = out.plan ? out.plan.text : out.parts[0];
      const action = { type: 'edit', target, msgid, text: body, ...selfSender(), e2e: null };
      dispatch(action);
      if (!action.result) return false;
      if (out.plan) sendBatch(target, out.plan, { [TAGS.edit]: msgid }, 'edit');
      else sendLine(serializeLine('PRIVMSG', [target, body], { [TAGS.edit]: msgid }, { trailing: true }));
      return true;
    },

    /**
     * Edit an encrypted message: the new text is sealed with the original's
     * root id inside, so only a real edit of that message is accepted.
     */
    editEncrypted(target, msgid, text) {
      const conv = getConversation(state, target);
      const old = conv && conv.log.byMsgid.get(msgid);
      if (!old || old.e2e !== 'ok' || !e2ee) return false;
      const root = e2ee.innerOf(msgid);
      if (!root) {
        dispatch({ type: 'toast', text: E2EE_TEXT.tryLater });
        return false;
      }
      const value = old.kind === 'action' ? composerLines(text).join(' ').trim() : normalizeMultiline(text);
      if (!value) return false;
      if (!requireReady() || !requireTags()) return false;
      const body = old.kind === 'action' ? `\u0001ACTION ${value}\u0001` : value;
      if (!e2ee.checkLength(body, { replaces: root })) {
        dispatch({ type: 'toast', text: E2EE_TEXT.tooLong });
        return false;
      }
      const before = old.text;
      const action = { type: 'edit', target, msgid, text: body, ...selfSender(), e2e: 'ok' };
      dispatch(action);
      if (!action.result) return false;
      queueSealed(target, body, { [TAGS.edit]: msgid }, {
        replaces: root,
        onFail: () => {
          // Not sent: put the old text back.
          dispatch({ type: 'edit', target, msgid, text: old.kind === 'action' ? `\u0001ACTION ${before}\u0001` : before, ...selfSender(), e2e: 'ok' });
        },
      });
      return true;
    },

    /** The end-to-end encryption controller (core/e2ee-session.js), or null. */
    setE2ee(controller) {
      e2ee = controller || null;
    },

    /** How a new message to `target` goes: 'plain' | 'encrypt' | {blocked}. */
    e2eeMode,

    /**
     * Turn encryption on or off for the DM with `peer`: one plain PRIVMSG
     * tagged `+dsc/e2e-state` that both sides (and the sidecar) record.
     * Resolves {ok} or {ok: false, error}.
     */
    async setDmEncryption(peer, on) {
      if (!e2ee || !peer || isChannelName(peer) || isGroupDmName(peer)) return { ok: false, error: 'Encryption is only for direct messages.' };
      if (!ready() || !hasCap('message-tags')) return { ok: false, error: MESSAGES.notConnected };
      const check = await e2ee.canSet(peer, on);
      if (!check.ok) return check;
      const me = state.self.account || state.self.nick;
      const words = on
        ? `${me} turned on end-to-end encryption. New messages here can be read only on ${me}'s and ${peer}'s devices.`
        : `${me} turned off end-to-end encryption. New messages here can be read by the server.`;
      await e2ee.noteDmState(peer, on, { by: me });
      localSeq += 1;
      dispatch({ type: 'localEcho', id: `local-${localSeq}`, target: peer, text: words, time: now(), pending: hasCap('echo-message') });
      sendLine(serializeLine('PRIVMSG', [peer, words], { [STATE_TAG]: on ? 'on' : 'off' }, { trailing: true }));
      emit({ type: 'e2eeState', target: peer });
      return { ok: true };
    },

    /**
     * Would `text` go to `target` as it stands? {ok: true}, or {ok: false,
     * error} when it is over the server's multiline limits (the composer
     * keeps the text and shows `error`). Never sends anything.
     */
    checkMessage(target, text) {
      if (e2eeMode(target) !== 'plain') {
        // One encrypted envelope, line breaks included.
        return e2ee.checkLength(normalizeMultiline(text)) ? { ok: true } : { ok: false, error: E2EE_TEXT.tooLong };
      }
      const out = outgoing(target || '*', text, () => []);
      return out.error ? { ok: false, error: out.error } : { ok: true };
    },

    /** {maxBytes, maxLines} when multi-line messages are available, else null. */
    multilineLimits,

    /** Delete our own message. */
    deleteMessage(target, msgid) {
      if (!target || !msgid) return false;
      if (!requireReady() || !requireTags()) return false;
      const action = { type: 'delete', target, msgid, ...selfSender() };
      dispatch(action);
      if (!action.result) return false;
      sendLine(serializeLine('TAGMSG', [target], { [TAGS.del]: msgid }));
      return true;
    },

    /** Apply a reducer action (used by features.js for sidecar data). */
    apply(action) {
      dispatch(action);
      return action.result;
    },

    hasCap,

    join(input, { focus = true, isPrivate = false } = {}) {
      const name = normalizeChannelName(input, Number(isupport.CHANNELLEN) || 50);
      if (!name) {
        dispatch({ type: 'toast', text: 'Enter a channel name.' });
        return null;
      }
      if (!requireReady()) return null;
      const key = casefold(name);
      const conv = getConversation(state, name);
      if (conv && conv.joined) {
        if (focus) dispatch({ type: 'setActive', name });
        if (isPrivate) {
          opAction.set(key, 'mode');
          sendLine(serializeLine('MODE', [conv.name, '+i']));
        }
        return name;
      }
      if (focus) pendingFocus.add(key);
      if (isPrivate) pendingPrivate.add(key);
      sendLine(serializeLine('JOIN', [name]));
      return name;
    },

    createChannel(input, { isPrivate = false } = {}) {
      return api.join(input, { focus: true, isPrivate });
    },

    leave(name) {
      const conv = getConversation(state, name);
      if (!conv) return;
      if (conv.type === 'channel' && conv.joined && ready()) {
        sendLine(serializeLine('PART', [conv.name]));
      } else {
        if (conv.type === 'channel') memory.remove(state.self.account, conv.name);
        dispatch({ type: 'closeConversation', name: conv.name });
      }
    },

    /**
     * Rename a channel (operators): `RENAME <old> <new> [:reason]`. The
     * caller checks the name (rename.js checkNewName); refusals come back
     * as FAIL RENAME or 482 and are toasted in plain words.
     */
    rename(channel, newName, reason = '') {
      const to = String(newName || '').trim();
      if (!isChannelName(channel || '') || !isChannelName(to) || /[\s,\x00-\x1f]/.test(to)) return false;
      if (!hasCap(RENAME_CAP)) {
        dispatch({ type: 'toast', text: 'This server cannot rename channels.' });
        return false;
      }
      if (!requireReady()) return false;
      const why = stripControls(String(reason || '').replace(/[\r\n]+/g, ' ')).trim();
      opAction.set(casefold(channel), 'rename');
      sendLine(why ? serializeLine('RENAME', [channel, to, why], null, { trailing: true }) : serializeLine('RENAME', [channel, to]));
      return true;
    },

    setTopic(channel, topic) {
      if (!requireReady()) return;
      const clean = stripControls(String(topic || '').replace(/[\r\n]+/g, ' ')).trim();
      opAction.set(casefold(channel), 'topic');
      sendLine(serializeLine('TOPIC', [channel, clean], null, { trailing: true }));
    },

    invite(nick, channel) {
      const n = String(nick || '').trim().replace(/^@/, '');
      if (!isValidNick(n, Number(isupport.NICKLEN) || 50)) {
        dispatch({ type: 'toast', text: 'Enter a valid nickname to invite.' });
        return false;
      }
      if (!requireReady()) return false;
      opAction.set(casefold(channel), 'invite');
      sendLine(serializeLine('INVITE', [n, channel]));
      return true;
    },

    acceptInvite(id) {
      const inv = state.invites.find((i) => i.id === id);
      if (!inv) return;
      dispatch({ type: 'dismissInvite', id });
      api.join(inv.channel, { focus: true });
    },

    dismissInvite(id) {
      dispatch({ type: 'dismissInvite', id });
    },

    openDm(nick, { focus = true } = {}) {
      const n = String(nick || '').trim().replace(/^@/, '');
      if (!isValidNick(n, Number(isupport.NICKLEN) || 50)) {
        dispatch({ type: 'toast', text: 'Enter a valid nickname.' });
        return null;
      }
      dispatch({ type: 'openDm', nick: n, focus });
      if (ready()) sendBackground(serializeLine('WHO', [n]));
      return n;
    },

    /** Ask who is online, so DM presence is right without a shared channel. */
    refreshPresence() {
      if (ready()) sendBackground(serializeLine('WHO', ['*']));
    },

    /** True while something the user sent is still waiting to go out. */
    hasUnsent() {
      return pacer.pendingForeground() > 0;
    },

    listChannels() {
      if (!requireReady()) return;
      dispatch({ type: 'listStart' });
      sendLine('LIST');
    },

    /** Request the page before the oldest loaded message. Returns true when a request was queued. */
    loadOlder(name) {
      const conv = getConversation(state, name);
      if (!conv || conv.type !== 'channel' || !conv.joined || !ready()) return false;
      if (conv.log.reachedStart || !canHistory() || history.isLoading(conv.name)) return false;
      const selector = oldestSelector(conv.log);
      const queued = selector
        ? history.request({ target: conv.name, kind: 'before', selector, limit: HISTORY_PAGE })
        : history.request({ target: conv.name, kind: 'latest', limit: HISTORY_PAGE });
      if (queued && selector) dispatch({ type: 'historyLoading', target: conv.name });
      return queued;
    },

    canLoadOlder(name) {
      const conv = getConversation(state, name);
      return Boolean(conv && conv.type === 'channel' && conv.joined && !conv.log.reachedStart && canHistory());
    },

    /** setAway("lunch") marks away; setAway(null) returns. */
    setAway(message) {
      if (!requireReady()) return;
      if (message == null || message === false) {
        awayIntent = null;
        sendLine('AWAY');
        return;
      }
      const text = stripControls(String(message)).trim() || 'Away';
      awayIntent = text;
      sendLine(serializeLine('AWAY', [text], null, { trailing: true }));
    },

    dismissToast(id) {
      dispatch({ type: 'dismissToast', id });
    },

    toast(text, level = 'error') {
      dispatch({ type: 'toast', text, level });
    },

    /** Reconnect now instead of waiting for the backoff timer. */
    reconnectNow() {
      if (!creds || phase !== 'idle' || reconnectTimer === null) return;
      timers.clearTimeout(reconnectTimer);
      connect();
    },
  };

  // Not part of the public surface, but handy in tests.
  Object.defineProperty(api, '_debug', {
    value: { pacer, history, get phase() { return phase; }, get retryNick() { return retryNick; }, WANTED_CAPS },
  });

  return api;
}
