// Mobile shell decisions with no DOM: which bottom-nav tab is active, which
// full-screen sheets are stacked, which actions a message offers, how tall
// the visible viewport is above the soft keyboard, and what the connection
// banner says. app.js renders whatever these return.

/** Bottom navigation tabs, in order. Activity, Later, and Search need the sidecar. */
const NAV = Object.freeze([
  Object.freeze({ id: 'home', label: 'Home', icon: 'home', sidecar: false }),
  Object.freeze({ id: 'dms', label: 'DMs', icon: 'dms', sidecar: false }),
  Object.freeze({ id: 'activity', label: 'Activity', icon: 'bell', sidecar: true }),
  Object.freeze({ id: 'later', label: 'Later', icon: 'bookmark', sidecar: true }),
  Object.freeze({ id: 'search', label: 'Search', icon: 'search', sidecar: true }),
]);

export function bottomNavItems({ featuresOn = false } = {}) {
  return NAV.filter((t) => featuresOn || !t.sidecar);
}

/**
 * The highlighted bottom-nav tab for a view ('conversation' | 'activity' |
 * 'later' | 'search'). Home's own views (Drafts & sent, Unreads, Threads)
 * light Home.
 */
export function navTab({ view, mode = 'home' }) {
  if (view === 'activity' || view === 'later' || view === 'search') return view;
  return mode === 'dms' ? 'dms' : 'home';
}

/** Views a conversation sheet can be opened from; back returns to them. */
const SHEET_ORIGINS = new Set(['activity', 'later', 'drafts', 'unreads', 'threads', 'search']);

/**
 * Full-screen sheets open on a narrow screen, bottom first. Empty on wide
 * screens and on the top-level tabs (where the bottom nav shows).
 *
 * - `convOpen`: the conversation sheet covers the Home / DMs list.
 * - `convFrom`: the view the conversation was opened from (a search result
 *   keeps the search sheet underneath).
 * - `searchFrom`: the view search was opened from ('conversation' keeps the
 *   open conversation underneath).
 */
export function sheetStack({
  narrow,
  signedIn = true,
  view,
  convOpen = false,
  convFrom = null,
  searchFrom = null,
  threadOpen = false,
  membersOpen = false,
}) {
  if (!narrow || !signedIn) return [];
  const stack = [];
  if (view === 'search') {
    if (searchFrom === 'conversation' && convOpen) stack.push('conversation');
    stack.push('search');
    return stack;
  }
  if (view !== 'conversation' || !convOpen) return stack;
  if (convFrom === 'search') stack.push('search');
  stack.push('conversation');
  if (threadOpen) stack.push('thread');
  else if (membersOpen) stack.push('members');
  return stack;
}

/** Where back from a conversation sheet lands: the view it came from, or the list. */
export function conversationBackView(convFrom) {
  return SHEET_ORIGINS.has(convFrom) ? convFrom : 'conversation';
}

/**
 * History entries to add or remove so the browser back button matches the
 * sheet stack. `have` is the depth recorded in history.state.
 * Returns {push: n} (pushState n times), {back: n} (history.go(-n)), or null.
 */
export function historyPlan(have, want) {
  const h = Number.isInteger(have) && have > 0 ? have : 0;
  const w = Number.isInteger(want) && want > 0 ? want : 0;
  if (w > h) return { push: w - h };
  if (w < h) return { back: h - w };
  return null;
}

/**
 * Actions for a message, shared by the desktop "More" menu and the touch
 * action sheet.
 *
 * `where`: 'main' | 'thread'. `own`: the signed-in user wrote it.
 * `sheet`: include the actions the desktop toolbar shows as buttons (react).
 * `link`: offer Copy link (a permalink to the message).
 * `forward`: offer Forward (features.canForward: the sidecar is up and the
 * message was sent). `remind`: offer "Remind me about this" (the sidecar
 * has reminders and the message was sent). `removePreviews`: offer "Remove
 * link previews" (the author's message has some).
 */
export function messageActions({ own = false, where = 'main', pinned = false, threads = true, sheet = false, link = true, forward = false, following = null, remind = false, removePreviews = false } = {}) {
  const out = [];
  if (sheet) out.push({ id: 'react', label: 'Add reaction', icon: 'smile' });
  if (where === 'main' && threads) out.push({ id: 'reply', label: 'Reply in thread', icon: 'thread' });
  // A top-level message's thread (`following` is null when it does not apply).
  if (threads && following !== null) out.push({ id: 'follow', label: following ? 'Unfollow thread' : 'Follow thread', icon: following ? 'bellOff' : 'bell' });
  if (own) out.push({ id: 'edit', label: 'Edit message', icon: 'edit' });
  out.push({ id: 'pin', label: pinned ? 'Unpin from conversation' : 'Pin to conversation', icon: 'pin' });
  out.push({ id: 'save', label: 'Save for later', icon: 'bookmark' });
  if (remind) out.push({ id: 'remind', label: 'Remind me about this', icon: 'clock' });
  if (where === 'main') out.push({ id: 'unread', label: 'Mark unread', icon: 'unread' });
  if (link) out.push({ id: 'copy-link', label: 'Copy link', icon: 'link' });
  if (forward) out.push({ id: 'forward', label: 'Forward', icon: 'forward' });
  if (own && removePreviews) out.push({ id: 'remove-previews', label: 'Remove link previews', icon: 'close' });
  if (own) out.push({ id: 'delete', label: 'Delete message', icon: 'trash', danger: true });
  return out;
}

/**
 * Run a message action from the menu or the action sheet. Sidecar actions go
 * to `features`; the ones that need the screen (reply opens a thread, edit
 * opens the inline editor, delete asks first, copy link needs the clipboard,
 * forward opens its dialog) go to `ui`.
 * Returns what the handler returns, or false for an unknown id.
 */
export function runMessageAction(id, { features, conv, msg, ui = {} }) {
  switch (id) {
    case 'pin':
      return features.setPinned(conv, msg, !msg.pinned);
    case 'save':
      return features.saveForLater(msg);
    case 'unread':
      return features.markUnread(conv, msg);
    case 'reply':
      return ui.reply ? ui.reply() : false;
    case 'edit':
      return ui.edit ? ui.edit() : false;
    case 'delete':
      return ui.remove ? ui.remove() : false;
    case 'copy-link':
      return ui.copyLink ? ui.copyLink() : false;
    case 'forward':
      return ui.forward ? ui.forward() : false;
    case 'follow':
      return ui.follow ? ui.follow() : false;
    case 'remind':
      return ui.remind ? ui.remind() : false;
    case 'remove-previews':
      return ui.removePreviews ? ui.removePreviews() : false;
    default:
      return false;
  }
}

/**
 * Is the conversation actually on screen (so arriving messages are read)?
 * On a phone the Home / DMs list covers it until its sheet is open.
 */
export function conversationOnScreen({ hidden = false, view, narrow = false, convOpen = false }) {
  return !hidden && view === 'conversation' && (!narrow || convOpen);
}

/** Height difference (px) between the layout and visual viewports that means a soft keyboard. */
export const KEYBOARD_MIN_PX = 150;

/**
 * The box the app should fill so the composer sits above the soft keyboard.
 * `vv` is window.visualViewport (or a plain {height, offsetTop, scale}).
 * Returns {height, top, keyboard}; height null means "use 100%".
 * While pinch-zoomed the browser is left alone.
 */
export function viewportBox({ innerHeight, vv }) {
  const none = { height: null, top: 0, keyboard: false };
  if (!vv || !(vv.height > 0) || !(innerHeight > 0)) return none;
  if (vv.scale && vv.scale > 1.01) return none;
  const height = Math.round(Math.min(vv.height, innerHeight));
  const top = Math.max(0, Math.round(vv.offsetTop || 0));
  return { height, top, keyboard: innerHeight - vv.height >= KEYBOARD_MIN_PX };
}

export const BANNER_TEXT = Object.freeze({
  offline: 'You are offline. Chat reconnects when your connection is back.',
  reconnecting: 'Connection lost. Reconnecting…',
  connecting: 'Reconnecting…',
});

/**
 * The connection banner for the shell: {kind, text} or null when connected.
 * `online` is navigator.onLine; `status` is state.connection.status.
 */
export function connectionBanner({ online = true, status, retryInMs = null }) {
  if (!online) return { kind: 'offline', text: BANNER_TEXT.offline };
  if (status === 'reconnecting') {
    const secs = retryInMs ? Math.ceil(retryInMs / 1000) : null;
    return { kind: 'reconnecting', text: secs ? `Connection lost. Reconnecting in about ${secs}s…` : BANNER_TEXT.reconnecting };
  }
  if (status === 'authenticating' || status === 'registering' || status === 'connecting') {
    return { kind: 'connecting', text: BANNER_TEXT.connecting };
  }
  return null;
}
