// Message permalinks: hash routes, building and copying links, and opening a
// link once the app is ready. No DOM here except the clipboard fallback,
// which takes the document as a parameter.
//
// Routes (the conversation is the URL-encoded sidecar conv label):
//
//   #/c/<conv>                       a conversation
//   #/c/<conv>/m/<msgid>             a top-level message
//   #/c/<conv>/t/<root>              a thread
//   #/c/<conv>/t/<root>/m/<reply>    a reply in a thread
//
// DM labels are viewer-relative (`@bob` for alice is `@alice` for bob), so a
// link to a message is resolved through the sidecar's context route, whose
// `conv` is relative to whoever opens the link. The label in the hash is only
// used for conversation links and when the sidecar is away.

import { casefold } from './irc.js';
import { isValidNick } from './text.js';
import { parseConvLabel } from './meta.js';

/**
 * The one error for a link that cannot be opened: missing, deleted, not
 * visible, or malformed. It never says which, so a link does not reveal
 * whether a conversation or message exists.
 */
export const PERMALINK_ERROR = 'That link could not be opened. It may point to something that was deleted or that you do not have access to.';

/** Toasts after Copy link. */
export const COPY_DONE = 'Link copied.';
export const COPY_FAILED = 'Could not copy the link.';

/** How long a channel link waits for the channel's JOIN after sign-in. */
export const JOIN_WAIT_MS = 10000;

const MSGID_RE = /^[A-Za-z0-9._~:+=@-]{1,128}$/;
const MAX_LABEL = 256;

function decode(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return null;
  }
}

function validMsgid(id) {
  return typeof id === 'string' && MSGID_RE.test(id);
}

/**
 * Parse a location hash.
 * - null: not a permalink (empty, `#`, or a hash outside `#/`).
 * - {malformed: true}: under `#/` but not a valid route.
 * - {conv, msgid, root}: msgid and root are null when absent. For a thread
 *   reply both are set; for a thread link only root is.
 */
export function parsePermalink(hash) {
  const raw = String(hash || '');
  const s = raw.startsWith('#') ? raw.slice(1) : raw;
  if (!s.startsWith('/')) return null;
  const bad = { malformed: true };
  let parts = s.split('/').slice(1);
  if (parts.length > 1 && parts[parts.length - 1] === '') parts = parts.slice(0, -1); // one trailing slash
  if (parts.length < 2 || parts[0] !== 'c') return bad;
  const conv = decode(parts[1]);
  if (!conv || conv.length > MAX_LABEL || /[\s,\u0000-\u001f\u007f]/.test(conv)) return bad;
  const p = parseConvLabel(conv);
  if (!p) return bad;
  if (p.type === 'dm' && !isValidNick(p.name, 64)) return bad;
  const rest = parts.slice(2).map(decode);
  if (rest.some((x) => x === null)) return bad;
  let msgid = null;
  let root = null;
  if (rest.length === 0) {
    // conversation only
  } else if (rest.length === 2 && rest[0] === 'm') {
    msgid = rest[1];
  } else if (rest.length === 2 && rest[0] === 't') {
    root = rest[1];
  } else if (rest.length === 4 && rest[0] === 't' && rest[2] === 'm') {
    root = rest[1];
    msgid = rest[3];
  } else {
    return bad;
  }
  if (msgid !== null && !validMsgid(msgid)) return bad;
  if (root !== null && !validMsgid(root)) return bad;
  if (msgid !== null && msgid === root) msgid = null; // the root itself: a thread link
  return { conv, msgid, root };
}

/** The hash for a link ({conv, msgid?, root?}), starting with `#/c/`. */
export function permalinkHash({ conv, msgid = null, root = null }) {
  let out = `#/c/${encodeURIComponent(conv)}`;
  if (root) out += `/t/${encodeURIComponent(root)}`;
  if (msgid && msgid !== root) out += `/m/${encodeURIComponent(msgid)}`;
  return out;
}

/**
 * The full URL for a message: origin + path + hash (the query string is
 * dropped). A thread reply links as /t/<root>/m/<reply>.
 * `loc` is window.location (or {origin, pathname}).
 */
export function messagePermalink(loc, conv, msg) {
  if (!msg || !validMsgid(msg.msgid) || !conv) return null;
  const root = msg.replyTo && validMsgid(msg.replyTo) ? msg.replyTo : null;
  return `${loc.origin}${loc.pathname || '/'}${permalinkHash({ conv, msgid: msg.msgid, root })}`;
}

/**
 * The link a clicked push notification opens: the message, marked
 * `notification` so a message that is gone falls back to its conversation.
 * null when there is no usable message (the caller opens the conversation).
 */
export function notificationLink(conv, msgid, root = null) {
  if (typeof conv !== 'string' || !conv) return null;
  const r = validMsgid(root) ? root : null;
  if (!validMsgid(msgid) && !r) return null;
  // A thread reply's push names its root: the link opens the thread.
  const link = parsePermalink(permalinkHash({ conv, msgid: validMsgid(msgid) ? msgid : null, root: r }));
  return link.malformed ? null : { ...link, notification: true };
}

/** The current URL without its hash (to clear a handled permalink). */
export function withoutHash(loc) {
  return `${loc.pathname || '/'}${loc.search || ''}`;
}

/**
 * Copy text: the async clipboard API, else a hidden textarea and
 * execCommand('copy'). Resolves true when one of them worked.
 */
export async function copyText(text, { clipboard = null, doc = null } = {}) {
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Not allowed here (no focus, insecure context): try the fallback.
    }
  }
  if (!doc || !doc.body || typeof doc.execCommand !== 'function') return false;
  const ta = doc.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.setAttribute('aria-hidden', 'true');
  ta.style.position = 'fixed';
  ta.style.top = '0';
  ta.style.left = '-9999px';
  ta.style.opacity = '0';
  doc.body.appendChild(ta);
  try {
    ta.select();
    return Boolean(doc.execCommand('copy'));
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

/**
 * Open a parsed link. `deps`:
 * - hasApi(): the sidecar session is up.
 * - fetchContext(msgid): the context response ({conv, messages}); throws on error.
 * - conversation(label): the client conversation for a label, or null.
 * - isMember(label): true / false from the sidecar, null when unknown.
 * - waitJoined(name, ms): resolves true once the channel is joined.
 * - knownPerson(nick): true / false, null when unknown.
 * - openConversation(label): make it active; false when it cannot be.
 * - jumpTo(label, msgid, {quiet, context}): select, load, highlight; resolves boolean.
 * - openThread(label, root): open the thread pane.
 *
 * Resolves {ok: true, conv, thread} or {ok: false, reason: 'error' | 'needs-api'}.
 * A notification link (notificationLink) whose message cannot be shown opens
 * its conversation instead: that label is the recipient's own.
 */
export async function openPermalink(link, deps) {
  const res = await openTarget(link, deps);
  if (res.ok || !link || !link.notification) return res;
  return openTarget({ conv: link.conv, msgid: null, root: null }, deps);
}

async function openTarget(link, deps) {
  const fail = (reason = 'error') => ({ ok: false, reason });
  if (!link || link.malformed) return fail();
  // A link to a channel's earlier name opens the channel as it is called now.
  if (deps.resolveAlias && link.conv) link = { ...link, conv: deps.resolveAlias(link.conv) || link.conv };
  const target = link.msgid || link.root;

  if (!target) {
    if (!(await ensureConversation(link.conv, deps, { conversationOnly: true }))) return fail();
    if (!deps.openConversation(link.conv)) return fail();
    return { ok: true, conv: link.conv, thread: false };
  }

  let label = link.conv;
  let context = null;
  if (deps.hasApi()) {
    try {
      context = await deps.fetchContext(target);
    } catch {
      return fail();
    }
    const list = (context && Array.isArray(context.messages) && context.messages) || [];
    if (!context || !parseConvLabel(context.conv) || !list.some((m) => m && m.msgid === target)) return fail();
    label = context.conv;
  } else {
    // No sidecar: only a message already on screen can be shown. The hash's
    // label is the sharer's view, so nothing is opened unless it is loaded.
    const known = deps.conversation(label)?.log?.byMsgid?.get(target);
    if (!known || known.detached) return fail('needs-api');
  }
  if (!(await ensureConversation(label, deps))) return fail();
  const jumped = await deps.jumpTo(label, target, { quiet: true, context });
  if (!jumped) return fail();
  if (link.msgid) {
    const anchor = context ? context.messages.find((m) => m.msgid === target) : null;
    const known = deps.conversation(label)?.log?.byMsgid?.get(target);
    return { ok: true, conv: label, thread: Boolean((anchor && anchor.reply_to) || (known && known.replyTo)) };
  }
  // A thread link: the root stays highlighted in the timeline, the pane opens.
  await deps.openThread(label, link.root);
  return { ok: true, conv: label, thread: true };
}

/**
 * The openPermalink() deps for the real features + client. `openThread(conv,
 * root)` is the UI's thread opener (it also sizes the panes); `timers` is
 * for the JOIN wait.
 */
export function permalinkDeps({ features, client, openThread, timers = globalThis }) {
  const state = client.state;
  const convOf = (label) => {
    const p = parseConvLabel(label);
    return p ? state.conversations.get(p.key) || null : null;
  };
  return {
    hasApi: () => features.isOk(),
    fetchContext: (msgid) => features.messageContext(msgid),
    conversation: convOf,
    isMember(label) {
      const p = parseConvLabel(label);
      return p && features.isOk() ? state.side.members.has(p.key) : null;
    },
    waitJoined: (name, ms) =>
      waitFor({
        subscribe: (fn) => client.subscribe(fn),
        test: () => Boolean(convOf(name)?.joined),
        abort: () => !state.registeredOnce,
        ms,
        timers,
      }),
    knownPerson(nick) {
      const people = state.side.people;
      if (!features.isOk() || !people || !people.length) return null;
      const want = casefold(nick);
      return people.some((p) => casefold(p) === want);
    },
    resolveAlias: (label) => (typeof features.resolveChannel === 'function' ? features.resolveChannel(label) : label),
    openConversation: (label) => features.openConversation(label),
    jumpTo: (label, msgid, opts) => features.jumpTo(label, msgid, opts),
    openThread(label, root) {
      const conv = convOf(label);
      if (conv) openThread(conv, root);
    },
  };
}

/** Is the conversation one the caller can open now? Waits a while for a channel's JOIN. */
async function ensureConversation(label, deps, { conversationOnly = false } = {}) {
  const p = parseConvLabel(label);
  if (!p) return false;
  if (p.type === 'dm') {
    if (!isValidNick(p.name, 64)) return false;
    // A conversation link names the other person: they must exist.
    return !(conversationOnly && deps.knownPerson(p.name) === false);
  }
  const conv = deps.conversation(label);
  if (conv && conv.joined) return true;
  if (deps.isMember(label) === false) return false;
  return Boolean(await deps.waitJoined(p.name, JOIN_WAIT_MS));
}

/**
 * Resolve true once `test()` holds (checked now and on every `subscribe`
 * callback), false when `abort()` holds or after `ms`. `subscribe(fn)`
 * returns an unsubscribe function (client.subscribe).
 */
export function waitFor({ subscribe, test, abort = () => false, ms, timers = globalThis }) {
  if (test()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    let unsub = null;
    let timer = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      if (timer !== null) timers.clearTimeout(timer);
      if (unsub) unsub();
      resolve(v);
    };
    timer = timers.setTimeout(() => finish(false), ms);
    unsub = subscribe(() => {
      if (test()) finish(true);
      else if (abort()) finish(false);
    });
  });
}

/**
 * Hash routing: remember the permalink in the URL until the app is ready,
 * then clear the hash (so a reload does not repeat the jump or the error)
 * and open it. One link at a time; a newer hash replaces a waiting one.
 *
 * - readHash(): location.hash.
 * - clearHash(): replaceState to the URL without the hash (keeps history.state).
 * - isReady(): signed in, and the sidecar session settled.
 * - open(link): resolves when done.
 * - defer(fn): run fn later (default: a microtask), so opening never runs
 *   inside a state-change callback.
 */
export function createPermalinkRouter({ readHash, clearHash, isReady, open, defer = (fn) => Promise.resolve().then(fn) }) {
  let pending = null;
  let busy = false;

  function tick() {
    if (!pending || busy || !isReady()) return false;
    const link = pending;
    pending = null;
    busy = true;
    clearHash();
    return defer(async () => {
      try {
        await open(link);
      } catch {
        // open() reports its own errors.
      } finally {
        busy = false;
      }
      tick();
    });
  }

  return {
    /** Read the hash (at start and on hashchange). Returns the parsed link or null. */
    capture() {
      const link = parsePermalink(readHash());
      if (link) pending = link;
      tick();
      return link;
    },
    /** Queue a link that did not come from the hash (a clicked notification). */
    queue(link) {
      pending = link;
      tick();
    },
    /** Something changed: open the waiting link if the app is now ready. */
    tick,
    /** Forget a waiting link (signed out before it could open). */
    drop() {
      pending = null;
    },
    get pending() {
      return pending;
    },
    get busy() {
      return busy;
    },
  };
}
