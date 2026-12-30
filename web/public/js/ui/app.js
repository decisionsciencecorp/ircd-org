// Browser entry point. Wires the core controller and the sidecar features to
// the DOM. Keep logic in core/; this file only renders state and forwards
// user intent.

import { createApi } from '../core/api.js';
import { bookmarkHost } from '../core/bookmarks.js';
import { createClient } from '../core/client.js';
import { isBrandName, normalizeConfig, pageTitle } from '../core/config.js';
import { createCustomEmoji, createRecents, searchEmoji } from '../core/emoji.js';
import { createFeatures, NOTICES } from '../core/features.js';
import { formatTime } from '../core/format.js';
import { chosenTarget } from '../core/forward.js';
import { casefold } from '../core/irc.js';
import { broadcastLabel, COMMON_REACTIONS, convLabel, dividerBefore, GROUP_DM_MAX_OTHERS, isGroupDmName, parseConvLabel, threadItems } from '../core/meta.js';
import {
  bottomNavItems,
  connectionBanner,
  conversationBackView,
  conversationOnScreen,
  messageActions,
  navTab,
  runMessageAction as runAction,
  sheetStack,
} from '../core/mobile.js';
import { CONV_LEVEL_LABELS, DND_PRESETS, dndPresetLabel, dndStatusText, LEVEL_LABELS, sidebarFlags, sideItemClass } from '../core/notify-prefs.js';
import { displayOrder, layoutSidebar, MAX_SECTION_NAME } from '../core/sections.js';
import {
  COPY_DONE,
  COPY_FAILED,
  copyText,
  createPermalinkRouter,
  messagePermalink,
  parsePermalink,
  notificationLink,
  openPermalink,
  PERMALINK_ERROR,
  permalinkDeps,
  withoutHash,
} from '../core/permalink.js';
import { browseSections, confirmText, isModeratable, maskLabel, messageMenuActions, moderationItems, MODERATION_TEXT } from '../core/moderation.js';
import { presenceOf, shownName } from '../core/profiles.js';
import { createPush } from '../core/push.js';
import { createScheduled, describeSendAt } from '../core/scheduled.js';
import { createReminders, noticeText, reminderLabel, reminderNotification } from '../core/reminders.js';
import { createRerunner } from '../core/changes.js';
import { createCalls } from '../core/calls.js';
import { highlightTerms, SEARCH_HINTS } from '../core/search.js';
import { runSlash } from '../core/slash.js';
import {
  createVisits,
  isApple,
  nextUnread,
  rankCandidates,
  shortcutAllowed,
  shortcutFor,
  shortcutList,
  switcherCandidates,
} from '../core/switcher.js';
import { broadcastConfirmText, isValidNick, mentionOptions, needsBroadcastConfirm } from '../core/text.js';
import { createTypingNotifier, typersFor, typingText } from '../core/typing.js';
import {
  activeConversation,
  canEditTopic,
  channelList,
  dmList,
  memberList,
  userAway,
  userOffline,
} from '../core/state.js';
import { callAreaSig, callLineNode, createRinger, renderCallArea } from './calls-ui.js';
import { createComposer } from './composer.js';
import { $, clear, h, setText } from './dom.js';
import { createEmojiPicker } from './emoji-picker.js';
import { hydrateIcons, icon } from './icons.js';
import { renderMessages } from './messages-view.js';
import { avatarNode, createProfileEditor, createStatusEditor, profileCard, statusBadge } from './profile-ui.js';
import { createNotifySettings } from './notify-settings.js';
import { createScheduleDialog } from './schedule-dialog.js';
import { createRemindDialog } from './remind-dialog.js';
import { createShortcutsDialog, createSwitcher } from './switcher.js';
import {
  createHistorySync,
  openActionSheet,
  registerServiceWorker,
  renderBottomNav,
  trackViewport,
  wireActionSheet,
} from './mobile-shell.js';
import {
  draftPencil,
  mutedGlyph,
  renderActivity,
  renderDraftsSent,
  renderFiles,
  renderPins,
  renderReminderNotices,
  renderReminders,
  renderSaves,
  renderSearch,
  renderThreads,
  renderUnreads,
  unreadBadge,
} from './panels.js';

const NARROW = window.matchMedia('(max-width: 768px)');
// Touch screens without hover get the action sheet instead of the toolbar.
const TOUCH = window.matchMedia('(hover: none)');

function safeStorage() {
  try {
    const k = '__toight_probe__';
    window.localStorage.setItem(k, '1');
    window.localStorage.removeItem(k);
    return window.localStorage;
  } catch {
    return null;
  }
}

/** sessionStorage, or null where it is blocked. */
function safeSessionStorage() {
  try {
    const k = '__toight_probe__';
    window.sessionStorage.setItem(k, '1');
    window.sessionStorage.removeItem(k);
    return window.sessionStorage;
  } catch {
    return null;
  }
}

async function loadConfig() {
  try {
    const res = await fetch('/config.json', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return normalizeConfig(await res.json());
  } catch (e) {
    console.warn('config.json unavailable, using defaults:', e.message);
    return normalizeConfig({});
  }
}

async function main() {
  hydrateIcons();
  const config = await loadConfig();
  const client = createClient({
    config,
    location: window.location,
    createSocket: (url, protocols) => new WebSocket(url, protocols),
    storage: safeStorage(),
  });
  // Only the revocable bearer token is ever stored (ticket mode), never the
  // password: sessionStorage, or localStorage with "Stay signed in".
  const api = config.apiEnabled
    ? createApi({ baseUrl: config.apiUrl, sessionStorage: safeSessionStorage(), localStorage: safeStorage() })
    : null;
  // Web Push needs the sidecar and a secure context; createPush checks the rest.
  const push = api && window.isSecureContext ? createPush({ api }) : null;
  const features = createFeatures({
    client,
    api,
    push,
    location: window.location,
    isVisible: () => !document.hidden, // the conversation view is the first view
    // Composer drafts (text only, per account; never credentials).
    storage: safeStorage(),
    // Desktop notifications: permission is only asked from "Enable notifications".
    Notification: typeof window.Notification === 'function' ? window.Notification : null,
    isHidden: () => document.hidden,
    focusWindow: () => window.focus(),
    onNotificationOpen: (target, opened) => {
      if (opened) {
        ui.tab = 'messages';
        showConversation('list');
      } else {
        pendingOpen = target.conv; // not joined yet: open it once it is
      }
    },
  });
  const { state } = client;
  const side = () => state.side;
  // Scheduled send (sidecar /v1/scheduled; the sidecar posts due rows itself).
  const scheduled = api ? createScheduled({ api, onChange: () => schedule() }) : null;
  // Reminders (sidecar /v1/reminders; the sidecar fires them, this lists
  // again on its `reminders` change and shortly after the soonest due time).
  const reminders = api ? createReminders({ api, onChange: () => schedule(), onDue: (items) => remindersDue(items) }) : null;
  // 1:1 audio calls (sidecar /v1/calls; core/calls.js). Off (no Call
  // button) when the sidecar has no [calls], or the browser has no WebRTC.
  let callsRev = 0;
  const mediaDevices = navigator.mediaDevices;
  const calls = api
    ? createCalls({
        api,
        getUserMedia: mediaDevices && typeof mediaDevices.getUserMedia === 'function' ? (c) => mediaDevices.getUserMedia(c) : null,
        RTCPeerConnection: typeof window.RTCPeerConnection === 'function' ? window.RTCPeerConnection : null,
        sendLine: (peer, id) => client.sendCallLine(peer, id),
        onChange: () => {
          callsRev += 1;
          schedule();
        },
        onRemoteStream: (stream) => {
          const audio = $('call-audio');
          audio.srcObject = stream || null;
          if (stream) audio.play?.()?.catch?.(() => {});
        },
      })
    : null;
  const ringer = createRinger();

  // ---------------------------------------------------------------- emoji
  // Recently used emoji (values only) in localStorage; custom emoji images
  // as bearer-fetched blob: URLs, revoked on sign-out.
  const emojiRecents = createRecents({ storage: safeStorage() });
  let openPicker = null;
  const customEmoji = api
    ? createCustomEmoji({
        api,
        createObjectURL: (blob) => URL.createObjectURL(blob),
        revokeObjectURL: (u) => URL.revokeObjectURL(u),
        onChange: () => {
          openPicker?.refresh();
          composer?.refresh();
          threadComposer?.refresh();
          schedule();
        },
      })
    : null;
  const emojiOn = () => Boolean(customEmoji && features.enabled && side().status === 'ok');
  /** Schedule for later is offered: the sidecar is up and has scheduled send. */
  const scheduleOn = () => Boolean(scheduled && features.enabled && side().status === 'ok' && scheduled.available === true);
  /** Reminders are offered: the sidecar is up and has them. */
  const remindersOn = () => Boolean(reminders && features.enabled && side().status === 'ok' && reminders.available === true);
  /** The registry for rendering, once its list is known. */
  const emojiView = () => (customEmoji && customEmoji.loaded ? customEmoji : null);
  // Instant updates (core/changes.js via features): reload custom emoji and
  // scheduled messages when another tab or person changed them, if loaded.
  const emojiRefresh = createRerunner(() => (emojiOn() && customEmoji.loaded ? customEmoji.refresh() : null));
  const scheduledRefresh = createRerunner(() => (scheduled && scheduled.loaded ? scheduled.refresh() : null));
  const remindersRefresh = createRerunner(() => (reminders && reminders.loaded ? reminders.refresh() : null));
  features.onChanges((groups) => {
    if (groups.has('emoji')) emojiRefresh.run();
    if (groups.has('scheduled')) scheduledRefresh.run();
    if (groups.has('reminders')) remindersRefresh.run();
    if (groups.has('calls') && calls && calls.available) calls.onHint();
  });
  const composerEmoji = {
    search: (q) => searchEmoji(q, { custom: emojiView() ? customEmoji.names() : [], limit: 8 }),
    imageFor: (name) => (emojiView() ? customEmoji.url(name) : null),
    used: (value) => emojiRecents.add(value),
  };

  // ---------------------------------------------------------------- view state
  const ui = {
    sidebarMode: 'home', // 'home' | 'dms'
    view: 'conversation', // 'conversation' | 'activity' | 'later' | 'drafts' | 'unreads' | 'threads' | 'search'
    draftsTab: 'drafts', // Drafts & sent: 'drafts' | 'scheduled' | 'sent'
    draftKey: null, // conversation key whose draft the main composer holds
    threadDraftKey: null, // `${key}\u001f${root}` whose draft the thread composer holds
    draftsRev: -1, // side.draftsRev last reconciled with the composers
    focusComposer: false,
    tab: 'messages', // 'messages' | 'files' | 'pins'
    tabKey: null,
    membersOpen: !NARROW.matches,
    // Narrow screens: the conversation is a sheet over the Home / DMs list.
    convOpen: false,
    convFrom: null, // 'list' | 'activity' | 'later' | 'drafts' | 'unreads' | 'threads' | 'search'
    searchFrom: null, // view search was opened from
    stack: [],
    renderedSig: null,
    renderedKey: null,
    threadSig: null,
    viewSig: null,
    paneSig: null,
    scrolledHighlight: 0,
    scrolledThreadHighlight: 0,
    toastTimers: new Map(),
    editing: null, // {key, id, where}
    editor: null,
    editorInput: null,
    focusEditor: false,
    focusThread: false,
    toolsFor: null,
    resuming: false, // signing back in with a stored session after a reload
  };

  document.title = pageTitle(config.workspace);
  $('brand-name').hidden = isBrandName(config.workspace);
  setText($('login-workspace'), config.workspace);
  setText($('workspace-name'), config.workspace);

  // ---------------------------------------------------------------- login
  const loginForm = $('login-form');
  const accountInput = $('login-account');
  const passwordInput = $('login-password');
  const rememberInput = $('login-remember');
  loginForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const password = passwordInput.value;
    // Do not leave the password sitting in the DOM.
    passwordInput.value = '';
    ui.resuming = false;
    features.signIn(accountInput.value, password, { remember: Boolean(rememberInput?.checked) });
  });

  // ---------------------------------------------------------------- shell controls
  const app = $('app');
  NARROW.addEventListener('change', () => {
    ui.membersOpen = !NARROW.matches;
    app.classList.remove('search-open');
    if (ui.view === 'search' && NARROW.matches) app.classList.add('search-open');
    // Keep showing the conversation that was on screen.
    ui.convOpen = ui.view === 'conversation' && Boolean(state.activeKey);
    ui.convFrom = 'list';
    features.setVisible(conversationSeen());
    schedule();
  });

  /** Close the top sheet (narrow screens): thread / members, conversation, search. */
  function closeTopSheet() {
    const top = ui.stack[ui.stack.length - 1];
    if (top === 'thread') features.closeThread();
    else if (top === 'members') ui.membersOpen = false;
    else if (top === 'conversation') {
      const back = conversationBackView(ui.convFrom);
      ui.convOpen = false;
      ui.convFrom = null;
      if (back === 'search') {
        ui.view = 'search';
        searchInput.value = side().search.query || '';
        app.classList.add('search-open');
        features.setVisible(conversationSeen());
      } else {
        // Back to Unreads keeps the Catch Up pass where it was.
        setView(back, { fresh: false });
      }
    } else if (top === 'search') {
      setView(ui.searchFrom || 'conversation');
    }
    stopEdit();
    features.setVisible(conversationSeen());
    ui.stack = currentStack();
    schedule();
  }

  const historySync = createHistorySync({
    onBack(depth) {
      if (!NARROW.matches) return;
      // Close sheets until no more than `depth` are open (bounded: each step closes one).
      for (let i = 0; i < 4 && ui.stack.length > depth; i++) closeTopSheet();
    },
  });
  const goBack = () => historySync.back(closeTopSheet);
  $('conv-back').addEventListener('click', goBack);
  $('thread-back').addEventListener('click', goBack);
  $('members-back').addEventListener('click', goBack);

  function setMode(mode) {
    ui.sidebarMode = mode;
    app.classList.toggle('mode-dms', mode === 'dms');
  }

  function setView(view, { fresh = true } = {}) {
    if (ui.view === 'activity' && view !== 'activity') features.closeActivity();
    if (ui.view === 'unreads' && view !== 'unreads') features.closeUnreads();
    if (ui.view === 'threads' && view !== 'threads') features.closeThreads();
    const changed = ui.view !== view;
    if (changed && view === 'search') ui.searchFrom = ui.view;
    ui.view = view;
    if (changed && view === 'activity') features.openActivity();
    // Unreads and Threads cover the conversation: its new messages stay
    // unread (setVisible below), and they load their own lists.
    if (changed && view === 'unreads') features.openUnreads({ restart: fresh });
    if (changed && view === 'threads') features.openThreads();
    if (changed && view === 'later') {
      features.loadSaves();
      if (reminders && reminders.loaded) reminders.refresh().catch(() => {});
    }
    if (changed && view === 'drafts' && ui.draftsTab === 'sent') features.loadSent();
    if (changed && view === 'drafts' && ui.draftsTab === 'scheduled') scheduled?.refresh().catch(() => {});
    if (view !== 'search') {
      app.classList.remove('search-open');
      if (changed) $('search-input').value = '';
    }
    // Messages arriving while Activity, Later, or Search covers the
    // conversation are not read yet.
    if (changed) features.setVisible(conversationSeen());
    closePopover();
    schedule();
  }

  $('rail-home').addEventListener('click', () => {
    setMode('home');
    setView('conversation');
  });
  $('rail-dms').addEventListener('click', () => {
    setMode('dms');
    setView('conversation');
  });
  $('rail-activity').addEventListener('click', () => setView('activity'));
  $('rail-later').addEventListener('click', () => setView('later'));
  /** A Home item (Drafts & sent, Unreads, Threads): a view over the conversation. */
  function openHomeView(view) {
    stopEdit();
    ui.convOpen = false;
    ui.convFrom = null;
    setView(view);
    schedule();
  }
  $('drafts-sent').addEventListener('click', () => openHomeView('drafts'));
  $('nav-unreads').addEventListener('click', () => openHomeView('unreads'));
  $('nav-threads').addEventListener('click', () => openHomeView('threads'));

  /** Bottom nav (narrow screens): each tab is a top level; sheets close. */
  function selectTab(id) {
    stopEdit();
    ui.convOpen = false;
    ui.convFrom = null;
    if (id === 'search') {
      openSearch();
      return;
    }
    if (id === 'home' || id === 'dms') {
      setMode(id);
      setView('conversation');
    } else {
      setView(id);
    }
    features.setVisible(conversationSeen());
  }

  /** After a conversation becomes active: on narrow screens, show its sheet. */
  function showConversation(from = 'list') {
    ui.convOpen = true;
    ui.convFrom = from;
    setView('conversation');
    features.setVisible(conversationSeen());
  }

  function selectConversation(name) {
    client.setActive(name);
    showConversation('list');
    // A tap on a phone should not pop the keyboard over the messages.
    if (!NARROW.matches && !TOUCH.matches) composer.focus();
  }

  // ---------------------------------------------------------------- notifications
  // A notification click opens its message through the permalink router
  // below: in this window (message from the service worker), or in a new one
  // at /?conv=<label>#/c/<label>/m/<msgid>. Without a message it opens the
  // conversation, waiting until that can be opened (signing in, not joined).
  let pendingOpen = null;
  let startLink = null;
  // ?view=later (a reminder notification opened a new window): Later once signed in.
  let startView = null;
  const startUrl = new URL(window.location.href);
  if (startUrl.searchParams.get('view') === 'later') {
    startView = 'later';
    startUrl.searchParams.delete('view');
    window.history.replaceState(window.history.state, '', `${startUrl.pathname}${startUrl.search}${startUrl.hash}`);
  }
  if (startUrl.searchParams.has('conv')) {
    pendingOpen = startUrl.searchParams.get('conv') || null;
    const linked = parsePermalink(startUrl.hash);
    if (linked && linked.conv === pendingOpen) startLink = notificationLink(pendingOpen, linked.msgid);
    if (startLink) pendingOpen = null;
    startUrl.searchParams.delete('conv');
    window.history.replaceState(window.history.state, '', `${startUrl.pathname}${startUrl.search}${startUrl.hash}`);
  }
  function openFromNotification(label) {
    if (!features.isOk() || !features.openConversation(label)) return false;
    ui.tab = 'messages';
    showConversation('list');
    return true;
  }
  function tryPendingOpen() {
    if (pendingOpen && openFromNotification(pendingOpen)) pendingOpen = null;
  }
  client.subscribe((_s, ev) => {
    if (ev.type === 'change' && pendingOpen) Promise.resolve().then(tryPendingOpen);
  });
  if (push && 'serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      const msg = e.data || {};
      if (msg.type === 'push-open' && typeof msg.conv === 'string') {
        const link = notificationLink(msg.conv, msg.msgid, typeof msg.root === 'string' ? msg.root : null);
        pendingOpen = link ? null : msg.conv;
        if (link) permalinks.queue(link);
        else tryPendingOpen();
      } else if (msg.type === 'push-open' && msg.view === 'later') {
        // A reminder push without a message: open Later.
        if (state.registeredOnce && features.enabled) setView('later');
        else startView = 'later';
      } else if (msg.type === 'push-resubscribe') {
        features.resyncPush();
      }
    });
  }
  // ---------------------------------------------------------------- permalinks
  // #/c/<conv>[/m/<msgid> | /t/<root>[/m/<reply>]] (core/permalink.js). The
  // link waits in the URL until signed in with the sidecar session settled,
  // then the hash is cleared (replaceState keeps the history.state the mobile
  // history sync owns) and the message is opened.
  const permalinks = createPermalinkRouter({
    readHash: () => window.location.hash,
    clearHash: () => window.history.replaceState(window.history.state, '', withoutHash(window.location)),
    isReady: () =>
      state.registeredOnce && (!features.enabled || side().status === 'ok' || side().status === 'down'),
    open: openLink,
  });
  const linkDeps = permalinkDeps({ features, client, openThread: (conv, root) => openThread(conv, root) });
  async function openLink(link) {
    const from = openedFrom();
    const res = await openPermalink(link, linkDeps);
    if (!res.ok && link.notification) {
      pendingOpen = link.conv; // e.g. a new group DM not joined yet
      tryPendingOpen();
      return;
    }
    if (!res.ok) {
      client.toast(res.reason === 'needs-api' ? NOTICES.needsApi : PERMALINK_ERROR);
      schedule();
      return;
    }
    stopEdit();
    closePopover();
    if (res.thread && NARROW.matches) ui.membersOpen = false;
    ui.tab = 'messages';
    if (ui.view === 'search') app.classList.remove('search-open');
    showConversation(from);
    schedule();
  }
  window.addEventListener('hashchange', () => permalinks.capture());
  client.subscribe(() => {
    if (permalinks.pending) permalinks.tick();
  });

  // "Enable notifications" in the user menu: the only place permission is
  // asked (Web Push when the sidecar has it, else in-page notifications).
  const pushButton = h(
    'button',
    {
      type: 'button',
      class: 'btn btn-quiet',
      hidden: true,
      dataset: { testid: 'push-enable' },
      onclick: () => {
        $('user-menu').hidden = true;
        features.enableNotifications().then((status) => {
          if (status === 'denied') client.toast('Notifications are blocked for this site in your browser settings.');
          else if (status === 'full') client.toast('Too many devices get notifications. Sign out on one you no longer use.');
          else if (status === 'error') client.toast('Notifications could not be turned on. Try again later.');
        });
      },
    },
    'Enable notifications',
  );
  $('sign-out').before(pushButton);
  function renderPushControl() {
    const status = features.pushStatus();
    pushButton.hidden = !(status === 'prompt' || status === 'error' || features.notifyPermission() === 'prompt');
  }

  // Do-not-disturb presets in the user menu (core/notify-prefs.js). The
  // quiet-hours one opens Notification settings at its quiet hours (22:00 to
  // 08:00 until you pick your own) and shows the chosen times once set.
  const dndPresets = $('dnd-presets');
  const presetButtons = new Map();
  for (const p of DND_PRESETS) {
    const b = h(
      'button',
      {
        type: 'button',
        class: 'btn btn-quiet dnd-preset',
        dataset: { testid: `dnd-preset-${p.id}` },
        'aria-haspopup': p.id === 'quiet' ? 'dialog' : null,
        onclick: () => {
          $('user-menu').hidden = true;
          if (p.id === 'quiet') openNotifySettings({ quiet: true });
          else features.pauseNotifications(p.id);
        },
      },
      p.label,
    );
    presetButtons.set(p.id, b);
    dndPresets.appendChild(b);
  }
  // Notification settings (ui/notify-settings.js).
  const notifySettings = createNotifySettings({ dialog: $('notify-settings-dialog'), features, $ });
  function openNotifySettings({ quiet = false } = {}) {
    closePopover();
    userMenu.hidden = true;
    $('user-menu-button').setAttribute('aria-expanded', 'false');
    if (!features.isOk()) {
      client.toast(NOTICES.needsApi);
      return;
    }
    notifySettings.open({ quiet });
  }
  $('user-menu-notifications').addEventListener('click', () => openNotifySettings());
  $('dnd-resume').addEventListener('click', () => {
    $('user-menu').hidden = true;
    features.resumeNotifications();
  });
  $('quiet-off').addEventListener('click', () => {
    $('user-menu').hidden = true;
    features.clearQuietHours();
  });
  // "Show link previews" (per account, stored on the sidecar).
  $('link-previews-toggle').addEventListener('change', (e) => {
    features.setLinkPreviews(e.currentTarget.checked);
  });
  function renderLinkPreviewsToggle() {
    const prefs = features.previewPrefs;
    const on = features.enabled && features.isOk() && prefs.loaded && prefs.available === true;
    $('link-previews-row').hidden = !on;
    const box = $('link-previews-toggle');
    box.checked = prefs.enabled;
    box.disabled = prefs.saving;
  }

  function renderDnd() {
    const on = features.enabled && features.isOk();
    const prefs = features.notificationPrefs();
    const active = on && features.dndActive();
    $('dnd-section').hidden = !on;
    $('self-dnd').hidden = !active;
    $('user-menu-button').dataset.dnd = String(active);
    const t = on ? dndStatusText(prefs, Date.now(), (ms) => formatTime(ms)) : '';
    setText($('dnd-status'), t || (active ? 'Notifications paused' : ''));
    $('dnd-status').hidden = !active;
    $('dnd-resume').hidden = !(on && prefs?.dnd_until && Date.parse(prefs.dnd_until) > Date.now());
    $('quiet-off').hidden = !(on && prefs?.quiet_start);
    for (const p of DND_PRESETS) setText(presetButtons.get(p.id), dndPresetLabel(p, prefs));
    presetButtons.get('quiet').dataset.set = String(Boolean(prefs?.quiet_start && prefs?.quiet_end));
  }

  // User menu / away
  const userMenu = $('user-menu');
  $('user-menu-button').addEventListener('click', () => {
    userMenu.hidden = !userMenu.hidden;
    $('user-menu-button').setAttribute('aria-expanded', String(!userMenu.hidden));
    if (!userMenu.hidden) $('away-message').focus();
  });
  document.addEventListener('click', (e) => {
    if (!userMenu.hidden && !userMenu.contains(e.target) && !$('user-menu-button').contains(e.target)) {
      userMenu.hidden = true;
    }
  });
  $('away-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (state.self.away) client.setAway(null);
    else client.setAway($('away-message').value || 'Away');
    userMenu.hidden = true;
  });
  $('sign-out').addEventListener('click', () => {
    userMenu.hidden = true;
    stopEdit();
    closePopover();
    ui.view = 'conversation';
    ui.convOpen = false;
    ui.convFrom = null;
    features.setVisible(conversationSeen());
    features.signOut();
    customEmoji?.reset();
  });
  // Revoke the sidecar token when the page goes away (reload, close), unless
  // it is stored for a reload (ticket mode); Sign out always revokes it.
  window.addEventListener('pagehide', () => features.pageHide());
  window.addEventListener('beforeunload', (e) => {
    if (client.hasUnsent()) e.preventDefault();
  });

  // ---------------------------------------------------------------- profiles
  // core/profiles.js keeps the list, statuses, and avatar blob URLs; these
  // are the user menu entries, the two dialogs, and the profile card.
  const profiles = features.profiles;
  /** The store for rendering once the sidecar listed profiles; else null (nicks and initials). */
  const profileView = () => (features.enabled && profiles.loaded ? profiles : null);
  const profilesOn = () => Boolean(features.enabled && features.isOk() && profiles.available !== false);
  const selfName = () => state.self.account || state.self.nick || '';
  const isSelfName = (name) =>
    Boolean(name) && [state.self.nick, state.self.account].some((n) => n && casefold(n) === casefold(name));
  /** The name to show for a person: the display name when set, else exactly `nick`. */
  const personName = (nick) => shownName(profileView()?.get(nick) || null, nick);
  const profileEditor = createProfileEditor({
    dialog: $('profile-dialog'),
    profiles,
    self: selfName,
    createObjectURL: (b) => URL.createObjectURL(b),
    revokeObjectURL: (u) => URL.revokeObjectURL(u),
    $,
  });
  const statusEditor = createStatusEditor({
    dialog: $('status-dialog'),
    profiles,
    self: selfName,
    recents: emojiRecents,
    customEmoji: () => (emojiOn() ? customEmoji : null),
    $,
  });
  function profileGate() {
    closePopover();
    userMenu.hidden = true;
    $('user-menu-button').setAttribute('aria-expanded', 'false');
    if (profilesOn()) return true;
    client.toast(NOTICES.needsApi);
    return false;
  }
  function openProfileEditor() {
    if (profileGate()) profileEditor.open();
  }
  function openStatusEditor() {
    if (profileGate()) {
      if (emojiOn()) customEmoji.ensureLoaded();
      statusEditor.open();
    }
  }
  $('user-menu-profile').addEventListener('click', openProfileEditor);
  $('user-menu-status').addEventListener('click', openStatusEditor);
  async function reportProfileResult(p) {
    const res = await p;
    if (!res.ok) client.toast(res.error);
    return res;
  }
  // `/status` (core/slash.js): no expiry; its errors are toasts.
  const slashProfiles = {
    isOk: () => profilesOn(),
    setStatus: (st) => reportProfileResult(profiles.setStatus({ ...st, expiry: 'never' })),
    clearStatus: () => reportProfileResult(profiles.clearStatus()),
    openStatus: () => openStatusEditor(),
  };
  // `/remind me <what> in 20 minutes` (core/slash.js): the outcome is a toast.
  const slashReminders = {
    isOk: () => remindersOn(),
    add: async ({ text, at }) => {
      const r = await reminders.add({ text, at });
      client.toast(r.ok ? `I'll remind you ${describeSendAt(at, Date.now()).replace(/^./, (c) => c.toLowerCase())}.` : r.error, r.ok ? 'info' : undefined);
    },
  };

  /** Presence for the card: DND is known only for yourself. */
  function cardPresence(nick) {
    if (isSelfName(nick)) return presenceOf({ away: state.self.away, dnd: features.dndActive() });
    return presenceOf({ offline: userOffline(state, nick), away: userAway(state, nick) });
  }
  let profileCardFor = null; // {nick, sig} while the popover shows a profile card
  function cardNode(nick) {
    return profileCard({
      view: profileView(),
      nick,
      isSelf: isSelfName(nick),
      presence: cardPresence(nick),
      paused: !isSelfName(nick) && features.isPaused(nick),
      customEmoji: emojiView(),
      now: Date.now(),
      onMessage: () => {
        closePopover();
        if (!client.openDm(nick)) return;
        if (NARROW.matches) ui.membersOpen = false;
        showConversation('list');
        if (!NARROW.matches && !TOUCH.matches) composer.focus();
        schedule();
      },
      onEdit: openProfileEditor,
      onStatus: openStatusEditor,
    });
  }
  const cardSig = (nick) => [side().profilesRev, customEmoji?.rev, cardPresence(nick), features.isPaused(nick), Math.floor(Date.now() / 60_000)].join('|');
  /** Open (or, from the same anchor, close) the profile card for `nick`. */
  function openProfileCard(nick, anchor) {
    if (!nick || !anchor) return;
    if (!pop.hidden && popAnchor === anchor && profileCardFor) {
      closePopover();
      return;
    }
    if (profilesOn()) profiles.ensureLoaded();
    ui.toolsFor = null;
    closePopover();
    pop.classList.add('profile-pop'); // sized before openPopover measures it
    openPopover(anchor, cardNode(nick));
    profileCardFor = { nick, sig: cardSig(nick) };
  }
  /** Keep an open card current (an avatar loaded, a status changed, presence). */
  function refreshProfileCard() {
    if (!profileCardFor || pop.hidden) return;
    const sig = cardSig(profileCardFor.nick);
    if (sig === profileCardFor.sig) return;
    profileCardFor.sig = sig;
    const focused = pop.contains(document.activeElement) ? document.activeElement.dataset.testid : null;
    pop.replaceChildren(cardNode(profileCardFor.nick));
    if (focused) pop.querySelector(`[data-testid="${focused}"]`)?.focus();
  }
  function renderSelfProfile() {
    const view = profileView();
    setText($('self-user'), personName(state.self.nick || ''));
    $('self-user').title = view && state.self.nick && personName(state.self.nick) !== state.self.nick ? `@${state.self.nick}` : '';
    const badge = view && state.self.nick ? statusBadge(view, selfName(), { where: 'self', customEmoji: emojiView(), now: Date.now() }) : null;
    $('self-status-slot').replaceChildren(...(badge ? [badge] : []));
    $('user-menu-profile-items').hidden = !profilesOn();
    const st = view ? view.status(selfName()) : null;
    setText($('user-menu-status-label'), st ? 'Update your status' : 'Set a status');
  }

  // Members panel
  function toggleMembers(open = !ui.membersOpen) {
    ui.membersOpen = open;
    if (open && side().thread) features.closeThread();
    schedule();
  }
  $('member-count').addEventListener('click', () => toggleMembers());
  $('members-close').addEventListener('click', () => toggleMembers(false));

  // Dialogs
  function wireDialog(dialog) {
    for (const b of dialog.querySelectorAll('[data-close]')) b.addEventListener('click', () => dialog.close());
  }
  for (const id of ['create-dialog', 'invite-dialog', 'dm-dialog', 'topic-dialog', 'rename-dialog', 'schedule-dialog', 'remind-dialog', 'forward-dialog', 'bookmark-dialog', 'profile-dialog', 'status-dialog']) wireDialog($(id));

  // ---------------------------------------------------------------- bookmarks
  // core/bookmarks.js holds the list, the URL rules, and the requests; this
  // is the bar under the conversation tabs and the add dialog.
  let bookmarksSig = null;
  function renderBookmarks(conv) {
    const bar = $('bookmarks-bar');
    const view = conv && features.enabled && ui.view === 'conversation' ? features.bookmarks.view(conv.key) : null;
    bar.hidden = !view;
    if (!view) {
      bookmarksSig = null;
      return;
    }
    const archived = archivedConv(conv);
    const sig = `${conv.key}|${side().bookmarksRev}|${archived}`;
    if (sig === bookmarksSig) return;
    bookmarksSig = sig;
    const add = $('bookmark-add');
    // An archived channel refuses new and removed bookmarks: the bar is read-only.
    add.hidden = archived;
    add.disabled = view.full;
    add.title = view.full ? 'This conversation has as many bookmarks as it can hold' : 'Add a bookmark';
    $('bookmarks-list').replaceChildren(...view.items.map((b) => bookmarkItem(b, archived)));
  }
  function bookmarkItem(b, archived = false) {
    // Only a link that passed core/bookmarks.js safeBookmarkUrl gets an href.
    const link = b.href
      ? h('a', { class: 'bookmark-link', href: b.href, target: '_blank', rel: 'noopener noreferrer', title: `${b.title} (${bookmarkHost(b.href)})`, dataset: { testid: 'bookmark-link' } }, b.title)
      : h('span', { class: 'bookmark-link bookmark-unsafe', title: 'This link cannot be opened', dataset: { testid: 'bookmark-link' } }, b.title);
    const remove = b.canDelete && !archived
      ? h(
          'button',
          {
            type: 'button',
            class: 'bookmark-remove',
            title: 'Remove bookmark',
            'aria-label': `Remove bookmark ${b.title}`,
            dataset: { testid: 'bookmark-remove' },
            onclick: async () => {
              const res = await features.bookmarks.remove(b.id);
              if (!res.ok) client.toast(res.error);
            },
          },
          '×',
        )
      : null;
    return h('li', { class: 'bookmark', dataset: { testid: 'bookmark', id: String(b.id) } }, link, remove);
  }
  function showBookmarkError(text) {
    setText($('bookmark-error'), text || '');
    $('bookmark-error').hidden = !text;
  }
  $('bookmark-add').addEventListener('click', () => {
    if (!features.isOk()) {
      client.toast(NOTICES.needsApi);
      return;
    }
    $('bookmark-url').value = '';
    $('bookmark-title').value = '';
    showBookmarkError('');
    $('bookmark-save').disabled = false;
    $('bookmark-dialog').showModal();
    $('bookmark-url').focus();
  });
  $('bookmark-cancel').addEventListener('click', () => $('bookmark-dialog').close());
  $('bookmark-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const save = $('bookmark-save');
    if (save.disabled) return;
    save.disabled = true;
    const res = await features.bookmarks.add($('bookmark-title').value, $('bookmark-url').value);
    save.disabled = false;
    if (res.ok) {
      $('bookmark-dialog').close();
      return;
    }
    showBookmarkError(res.error);
    if (res.field) $(`bookmark-${res.field}`).focus();
  });

  // ---------------------------------------------------------------- forward
  // core/forward.js decides targets and wire format; this is the dialog.
  let forwardFor = null; // {msg, picked: conv label or null}
  const FORWARD_KIND_ICON = { channel: 'hash', group: 'members', dm: 'dms' };

  function forwardError(text) {
    setText($('forward-error'), text || '');
    $('forward-error').hidden = !text;
  }

  function renderForwardTargets() {
    if (!forwardFor) return;
    const list = features.forwardTargets($('forward-filter').value);
    const target = chosenTarget(list, forwardFor.picked);
    const ul = $('forward-targets');
    ul.replaceChildren(
      ...list.map((t) =>
        h(
          'li',
          { role: 'presentation' },
          h(
            'button',
            {
              type: 'button',
              role: 'option',
              class: t.conv === target ? 'forward-target picked' : 'forward-target',
              'aria-selected': String(t.conv === target),
              dataset: { testid: 'forward-target', conv: t.conv, kind: t.kind, picked: String(t.conv === target) },
              onclick: () => {
                forwardFor.picked = t.conv;
                forwardError('');
                renderForwardTargets();
              },
            },
            icon(FORWARD_KIND_ICON[t.kind], { size: 16 }),
            h('span', { class: 'forward-target-name' }, t.kind === 'channel' ? t.title.replace(/^#/, '') : t.title),
          ),
        ),
      ),
    );
    if (!list.length) ul.appendChild(h('li', { class: 'muted forward-empty', dataset: { testid: 'forward-empty' } }, 'No conversations match.'));
    $('forward-send').disabled = !target;
  }

  function openForward(msg) {
    if (!features.canForward(msg)) {
      client.toast(NOTICES.needsApi);
      return false;
    }
    closePopover();
    forwardFor = { msg, picked: null };
    $('forward-filter').value = '';
    $('forward-note').value = '';
    forwardError('');
    renderForwardTargets();
    $('forward-dialog').showModal();
    $('forward-filter').focus();
    return true;
  }

  $('forward-filter').addEventListener('input', () => renderForwardTargets());
  $('forward-cancel').addEventListener('click', () => $('forward-dialog').close());
  $('forward-dialog').addEventListener('close', () => {
    if ($('forward-dialog').open) return; // reopened before this queued event ran
    forwardFor = null;
  });
  $('forward-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!forwardFor) return;
    const target = chosenTarget(features.forwardTargets($('forward-filter').value), forwardFor.picked);
    if (!target) {
      forwardError('Pick a conversation to forward to.');
      return;
    }
    const r = features.forward(forwardFor.msg, target, $('forward-note').value);
    if (!r.ok) {
      forwardError(r.error);
      return;
    }
    $('forward-dialog').close();
    client.toast(`Forwarded to ${r.title}.`, 'info');
  });

  // ---------------------------------------------------------------- scheduled send
  const scheduleDialog = createScheduleDialog({
    dialog: $('schedule-dialog'),
    form: $('schedule-form'),
    title: $('schedule-title'),
    to: $('schedule-to'),
    textInput: $('schedule-text'),
    textLabel: $('schedule-text-label'),
    presets: $('schedule-presets'),
    when: $('schedule-when'),
    errorEl: $('schedule-error'),
    submit: $('schedule-submit'),
  });

  /** Schedule for later from a composer. Resolves true once queued (the composer then clears). */
  function scheduleFrom(conv, text, replyTo = null, { broadcast = false, onScheduled = null } = {}) {
    if (!conv || !scheduleOn() || !features.moderation.allowed(conv)) return false;
    const label = convLabel(conv);
    const wide = Boolean(replyTo && broadcast);
    return scheduleDialog.open({
      toLabel: `${features.title(conv)}${replyTo ? (wide ? ' (thread reply, also sent to the conversation)' : ' (thread reply)') : ''}`,
      onSubmit: async ({ sendAt }) => {
        const r = await scheduled.schedule({ conv: label, text, sendAt, replyTo, broadcast: wide });
        if (r.ok) {
          client.toast(`Scheduled for ${describeSendAt(sendAt, Date.now())}.`, 'info');
          if (onScheduled) onScheduled();
        }
        return r;
      },
    });
  }

  // ---------------------------------------------------------------- reminders
  const remindDialog = createRemindDialog({
    dialog: $('remind-dialog'),
    form: $('remind-form'),
    title: $('remind-title'),
    about: $('remind-about'),
    textInput: $('remind-text'),
    presets: $('remind-presets'),
    when: $('remind-when'),
    errorEl: $('remind-error'),
    submit: $('remind-submit'),
  });

  /** "Remind me about this" on a message. */
  function remindAbout(conv, msg) {
    if (!reminders || !msg.msgid) return false;
    const preview = reminderLabel({ text: '', message: { from: msg.author || '', text: msg.text || '' } });
    return remindDialog.open({
      mode: 'message',
      about: `${preview} · ${features.title(conv)}`,
      onSubmit: async ({ at, text }) => {
        const r = await reminders.add({ msgid: msg.msgid, text, at });
        if (r.ok) client.toast(`I'll remind you ${describeSendAt(at, Date.now()).replace(/^./, (c) => c.toLowerCase())}.`, 'info');
        return r;
      },
    });
  }

  function newReminder() {
    if (!reminders) return false;
    return remindDialog.open({ mode: 'new', onSubmit: ({ at, text }) => reminders.add({ text, at, minLead: 0 }) });
  }

  function rescheduleReminder(it) {
    return remindDialog.open({
      mode: 'reschedule',
      about: it.message ? reminderLabel({ ...it, text: '' }) : '',
      text: it.text,
      dueAt: it.state === 'pending' ? it.dueAt : null,
      onSubmit: ({ at, text }) => {
        if (!text && !it.msgid) return { ok: false, error: 'Write what to be reminded about.' };
        return reminders.reschedule(it.id, at, { text });
      },
    });
  }

  async function reminderAct(p) {
    const r = await p;
    if (!r.ok) client.toast(r.error);
    return r.ok;
  }

  /** Open what a reminder is about: its message, or the Later view. */
  function openReminder(it) {
    if (it.conv && it.msgid) jump(it.conv, it.msgid);
    else setView('later');
  }

  // In-app notices for reminders that came due (newest last, at most 3).
  ui.reminderNotices = [];
  function remindersDue(items) {
    for (const it of items) {
      ui.reminderNotices = [...ui.reminderNotices.filter((n) => n.id !== it.id), it].slice(-3);
      features.showReminderNotification(reminderNotification(it), { onOpenLater: () => setView('later') });
    }
    schedule();
  }
  function dismissNotice(it) {
    ui.reminderNotices = ui.reminderNotices.filter((n) => n.id !== it.id);
    schedule();
  }
  function renderNotices() {
    const box = $('reminder-notices');
    // A notice whose reminder was completed, rescheduled, or deleted goes away.
    const live = new Map((reminders?.items || []).map((it) => [it.id, it]));
    // The Later view already lists due reminders; notices would cover them.
    ui.reminderNotices = ui.view === 'later' ? [] : ui.reminderNotices.filter((n) => live.get(n.id)?.state === 'due');
    const sig = ui.reminderNotices.map((n) => n.id).join(',');
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    renderReminderNotices(box, ui.reminderNotices, {
      text: noticeText,
      onOpen: (it) => {
        dismissNotice(it);
        openReminder(it);
      },
      onDone: (it) => {
        dismissNotice(it);
        reminderAct(reminders.complete(it.id));
      },
      onDismiss: dismissNotice,
    });
  }

  function editScheduled(it) {
    scheduleDialog.open({
      mode: 'edit',
      toLabel: `${features.title(it.conv)}${it.replyTo ? ' (thread reply)' : ''}`,
      text: it.text,
      sendAt: it.status === 'pending' ? it.sendAt : null,
      onSubmit: ({ sendAt, text }) => scheduled.edit(it.id, { text, sendAt }),
    });
  }

  async function sendScheduledNow(it) {
    const r = await scheduled.sendNow(it.id);
    if (!r.ok) client.toast(r.error);
  }

  async function cancelScheduled(it) {
    if (!(await confirmDialog('Cancel this scheduled message? It will not be sent.', 'Cancel message'))) return;
    const r = await scheduled.cancel(it.id);
    if (!r.ok) client.toast(r.error);
  }

  async function removeScheduled(it) {
    const r = await scheduled.remove(it.id);
    if (!r.ok) client.toast(r.error);
  }

  function confirmDialog(text, okLabel = 'Delete') {
    return new Promise((resolve) => {
      const d = $('confirm-dialog');
      setText($('confirm-message'), text);
      setText(d.querySelector('[data-testid="confirm-ok"]'), okLabel);
      d.returnValue = '';
      d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true });
      d.showModal();
    });
  }

  $('create-channel').addEventListener('click', () => {
    $('create-name').value = '';
    $('create-private').checked = false;
    $('create-dialog').showModal();
  });
  $('create-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = client.createChannel($('create-name').value, { isPrivate: $('create-private').checked });
    if (name) {
      $('create-dialog').close();
      showConversation('list');
    }
  });

  // New message: the sidecar's people list, so offline people can be messaged.
  // Click a name to open a 1:1 DM, or Add several people (up to 8) for a
  // group DM: a private channel the others are invited into at once.
  let dmPicked = []; // names added for a group message
  let dmBusy = false;

  function dmError(text) {
    setText($('dm-error'), text || '');
    $('dm-error').hidden = !text;
  }

  function togglePicked(nick) {
    const k = casefold(nick);
    if (dmPicked.some((p) => casefold(p) === k)) {
      dmPicked = dmPicked.filter((p) => casefold(p) !== k);
    } else if (dmPicked.length >= GROUP_DM_MAX_OTHERS) {
      dmError(`A group message can include up to ${GROUP_DM_MAX_OTHERS} other people.`);
      return;
    } else {
      dmPicked.push(nick);
    }
    dmError(null);
    $('dm-nick').value = '';
    renderPeople();
    $('dm-nick').focus();
  }

  function renderPicked() {
    const ul = $('dm-selected');
    ul.hidden = !dmPicked.length;
    ul.replaceChildren(
      ...dmPicked.map((p) =>
        h(
          'li',
          { class: 'chip', dataset: { testid: 'dm-chip', nick: p } },
          h('span', {}, p),
          h('button', { type: 'button', class: 'chip-remove', 'aria-label': `Remove ${p}`, title: `Remove ${p}`, dataset: { testid: 'dm-chip-remove' }, onclick: () => togglePicked(p) }, icon('close', { size: 12 })),
        ),
      ),
    );
    const group = dmPicked.length >= 2;
    $('dm-group').hidden = !group;
    setText($('dm-submit'), group ? 'Start group message' : 'Open');
    $('dm-submit').disabled = dmBusy;
  }

  function renderPeople() {
    renderPicked();
    const ul = $('dm-people');
    const people = side().people;
    if (!people) {
      ul.hidden = true;
      return;
    }
    const filter = casefold($('dm-nick').value.trim().replace(/^@/, ''));
    const selfKey = casefold(state.self.nick || '');
    const picked = new Set(dmPicked.map(casefold));
    const matches = people.filter((p) => casefold(p) !== selfKey && (!filter || casefold(p).includes(filter)));
    ul.hidden = false;
    ul.replaceChildren(
      ...matches.map((p) => {
        const on = picked.has(casefold(p));
        return h(
          'li',
          { class: 'person-row' },
          h(
            'button',
            {
              type: 'button',
              class: `person${on ? ' picked' : ''}`,
              dataset: { testid: 'dm-person', nick: p },
              'aria-pressed': dmPicked.length ? String(on) : null,
              // With people already added, a click adds or removes; otherwise it opens the DM.
              onclick: () => (dmPicked.length ? togglePicked(p) : openDmFromDialog(p)),
            },
            h('span', { class: presenceClass(p) }),
            h('span', {}, p),
          ),
          h(
            'button',
            {
              type: 'button',
              class: `btn btn-small person-add${on ? ' on' : ''}`,
              dataset: { testid: 'dm-person-add', nick: p },
              'aria-pressed': String(on),
              'aria-label': on ? `Remove ${p}` : `Add ${p}`,
              onclick: () => togglePicked(p),
            },
            on ? 'Added' : 'Add',
          ),
        );
      }),
    );
    if (!matches.length) ul.appendChild(h('li', { class: 'muted', dataset: { testid: 'dm-people-empty' } }, 'No one by that name.'));
  }
  function openDmFromDialog(nick) {
    // Errors go in the dialog: a toast would sit behind the modal.
    if (!String(nick || '').trim()) {
      dmError('Enter a name.');
      return;
    }
    if (!isValidNick(String(nick).trim().replace(/^@/, ''), 50)) {
      dmError('That is not a valid name.');
      return;
    }
    if (client.openDm(nick)) {
      $('dm-dialog').close();
      showConversation('list');
      composer.focus();
    }
  }
  async function startGroupFromDialog() {
    if (dmBusy) return;
    dmBusy = true;
    dmError(null);
    renderPicked();
    const res = await features.startConversation(dmPicked, { displayName: $('dm-group-name').value });
    dmBusy = false;
    renderPicked();
    if (!res.ok) {
      dmError(res.error);
      return;
    }
    $('dm-dialog').close();
    showConversation('list');
    composer.focus();
  }
  $('new-dm').addEventListener('click', () => {
    $('dm-nick').value = '';
    $('dm-group-name').value = '';
    dmPicked = [];
    dmBusy = false;
    dmError(null);
    renderPeople();
    client.refreshPresence();
    $('dm-dialog').showModal();
  });
  $('dm-nick').addEventListener('input', () => {
    dmError(null);
    renderPeople();
  });
  $('dm-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const typed = $('dm-nick').value.trim().replace(/^@/, '');
    if (dmPicked.length && typed) {
      // A typed name joins the people already added.
      const person = (side().people || []).find((p) => casefold(p) === casefold(typed));
      if (!person) {
        dmError('No one by that name.');
        return;
      }
      if (!dmPicked.some((p) => casefold(p) === casefold(person))) togglePicked(person);
      $('dm-nick').value = '';
      renderPeople();
      return;
    }
    if (dmPicked.length >= 2) startGroupFromDialog();
    else openDmFromDialog(dmPicked[0] || typed);
  });

  const isGroup = (conv) => Boolean(conv && conv.type === 'channel' && isGroupDmName(conv.name));
  /** An archived channel (core/moderation.js: live MODE state, else the sidecar). */
  const archivedConv = (conv) => Boolean(conv && conv.type === 'channel' && features.moderation.isArchived(conv));

  function inviteError(text) {
    setText($('invite-error'), text || '');
    $('invite-error').hidden = !text;
  }

  /** Group DMs: people from the sidecar list who are not in it yet. */
  function renderInvitePeople() {
    const conv = activeConversation(state);
    const ul = $('invite-people');
    const people = side().people;
    if (!isGroup(conv) || !people) {
      ul.hidden = true;
      return;
    }
    const filter = casefold($('invite-nick').value.trim().replace(/^@/, ''));
    const selfKey = casefold(state.self.nick || '');
    const matches = people.filter(
      (p) => casefold(p) !== selfKey && !conv.members.has(casefold(p)) && (!filter || casefold(p).includes(filter)),
    );
    ul.hidden = false;
    ul.replaceChildren(
      ...matches.map((p) =>
        h(
          'li',
          {},
          h(
            'button',
            { type: 'button', class: 'person', dataset: { testid: 'invite-person', nick: p }, onclick: () => addPeople([p]) },
            h('span', { class: presenceClass(p) }),
            h('span', {}, p),
          ),
        ),
      ),
    );
    if (!matches.length) ul.appendChild(h('li', { class: 'muted', dataset: { testid: 'invite-people-empty' } }, 'No one else to add.'));
  }

  function addPeople(names) {
    const conv = activeConversation(state);
    if (!isGroup(conv)) return;
    if (features.addToGroupDm(conv.name, names) > 0) {
      $('invite-dialog').close();
      client.toast(`Added ${names.join(', ')}.`, 'info');
    } else {
      inviteError('They are already here, or that is not a valid name.');
    }
  }

  function inviteDialog() {
    const conv = activeConversation(state);
    if (!conv) return;
    const group = isGroup(conv);
    setText($('invite-title'), group ? `Add people to ${features.title(conv)}` : `Invite to ${conv.name}`);
    setText($('invite-label'), group ? 'Name' : 'Nickname');
    setText($('invite-submit'), group ? 'Add' : 'Invite');
    $('invite-nick').value = '';
    inviteError(null);
    renderInvitePeople();
    $('invite-dialog').showModal();
  }
  $('invite-button').addEventListener('click', inviteDialog);
  $('call-button').addEventListener('click', () => {
    const conv = activeConversation(state);
    if (!calls || !conv || conv.type !== 'dm') return;
    // Errors (microphone, busy) show in the call area.
    calls.start(conv.name);
  });
  $('invite-nick').addEventListener('input', () => {
    inviteError(null);
    renderInvitePeople();
  });
  $('invite-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const conv = activeConversation(state);
    if (!conv) return;
    if (isGroup(conv)) {
      addPeople([$('invite-nick').value]);
      return;
    }
    if (client.invite($('invite-nick').value, conv.name)) $('invite-dialog').close();
  });

  // Rename a group DM (sidecar display name; empty goes back to everyone's names).
  function renameDialog() {
    const conv = activeConversation(state);
    if (!isGroup(conv)) return;
    if (!features.isOk()) {
      client.toast(NOTICES.needsApi);
      return;
    }
    $('rename-input').value = features.groupDm(conv.name)?.display_name || '';
    setText($('rename-error'), '');
    $('rename-error').hidden = true;
    $('rename-dialog').showModal();
    $('rename-input').focus();
  }
  $('rename-button').addEventListener('click', renameDialog);
  $('rename-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const conv = activeConversation(state);
    if (!isGroup(conv)) return;
    const res = await features.renameGroupDm(conv.name, $('rename-input').value);
    if (res.ok) {
      $('rename-dialog').close();
      schedule();
      return;
    }
    setText($('rename-error'), res.error);
    $('rename-error').hidden = false;
  });

  $('conversation-topic').addEventListener('click', () => {
    const conv = activeConversation(state);
    if (!conv || !canEditTopic(state, conv)) return;
    $('topic-input').value = conv.topic || '';
    $('topic-dialog').showModal();
  });
  $('topic-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const conv = activeConversation(state);
    if (conv) client.setTopic(conv.name, $('topic-input').value);
    $('topic-dialog').close();
  });

  async function leaveActive() {
    const conv = activeConversation(state);
    if (!conv) return;
    if (isGroup(conv)) {
      const ok = await confirmDialog(`Leave ${features.title(conv)}? You will need to be added again to rejoin.`, 'Leave');
      if (!ok || state.conversations.get(conv.key) !== conv) return;
    }
    client.leave(conv.name);
    // On a phone, leaving goes back to the list rather than into another conversation.
    if (NARROW.matches) {
      ui.convOpen = false;
      ui.convFrom = null;
      features.setVisible(conversationSeen());
      schedule();
    }
  }
  $('leave-channel').addEventListener('click', leaveActive);

  // ---------------------------------------------------------------- mute
  /** Mute / Unmute items for the conversation menus. */
  function muteItems(conv) {
    if (!conv || !features.enabled) return [];
    if (features.muteOf(conv).muted) {
      return [menuItem('conv-menu-unmute', 'bell', 'Unmute', () => features.unmute(conv))];
    }
    return [
      menuItem('conv-menu-mute', 'bellOff', 'Mute', () => features.mute(conv)),
      menuItem('conv-menu-mute-mentions', 'at', 'Mute, but notify me on mentions', () => features.mute(conv, { muteMentions: true })),
    ];
  }
  /**
   * Notifications menu items for a channel or group DM: All new messages,
   * Just mentions, or the default (core/notify-prefs.js levels). A 1:1 DM
   * has no level (it always notifies) and gets a note instead.
   */
  function levelItems(conv) {
    if (!conv || !features.enabled) return [];
    const lv = features.notifyLevelOf(conv);
    if (!lv) return [h('p', { class: 'menu-heading', dataset: { testid: 'notify-menu-dm-note' } }, 'Direct messages always notify you.')];
    const def = lv.groupDm ? CONV_LEVEL_LABELS.all : LEVEL_LABELS[features.notificationPrefs()?.notify_level === 'all' ? 'all' : 'mentions'];
    const choice = (testid, label, value) => {
      const on = lv.override === value;
      const b = menuItem(testid, on ? 'check' : 'bell', label, () => features.setNotifyLevel(conv, value));
      b.setAttribute('role', 'menuitemradio');
      b.setAttribute('aria-checked', String(on));
      b.dataset.checked = String(on);
      return b;
    };
    return [
      h('p', { class: 'menu-heading' }, 'Notify me about'),
      choice('notify-level-all', CONV_LEVEL_LABELS.all, 'all'),
      choice('notify-level-mentions', CONV_LEVEL_LABELS.mentions, 'mentions'),
      choice('notify-level-default', `Default (${def})`, null),
    ];
  }
  function openNotifyMenu(anchor, conv) {
    if (!conv) return;
    const mute = muteItems(conv);
    openPopover(
      anchor,
      h(
        'div',
        { class: 'menu-list', role: 'menu', dataset: { testid: 'notify-menu' } },
        levelItems(conv),
        mute.length ? h('p', { class: 'menu-heading' }, 'Mute') : null,
        mute,
      ),
    );
  }
  $('notify-button').addEventListener('click', (e) => {
    const conv = activeConversation(state);
    if (!pop.hidden && popAnchor === e.currentTarget) {
      closePopover();
      return;
    }
    openNotifyMenu(e.currentTarget, conv);
  });
  $('mute-button').addEventListener('click', (e) => {
    const conv = activeConversation(state);
    if (!conv) return;
    if (features.muteOf(conv).muted) {
      features.unmute(conv);
      return;
    }
    openPopover(e.currentTarget, h('div', { class: 'menu-list', role: 'menu', dataset: { testid: 'mute-menu' } }, muteItems(conv)));
  });

  const browseDialog = $('browse-dialog');
  $('browse-channels').addEventListener('click', () => {
    $('browse-filter').value = '';
    client.listChannels();
    browseDialog.showModal();
    renderDirectory();
  });
  $('browse-filter').addEventListener('input', () => renderDirectory());
  // Enter in the filter would submit the dialog form (its first button closes it).
  $('browse-filter').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.preventDefault();
  });

  // ---------------------------------------------------------------- popover (menus, reaction picker)
  const pop = $('popover');
  let popAnchor = null;
  function closePopover() {
    if (pop.hidden) return;
    pop.hidden = true;
    clear(pop);
    pop.classList.remove('profile-pop');
    popAnchor = null;
    openPicker = null;
    profileCardFor = null;
  }
  function openPopover(anchor, content) {
    if (profileCardFor) {
      pop.classList.remove('profile-pop');
      profileCardFor = null;
    }
    pop.replaceChildren(content);
    pop.hidden = false;
    popAnchor = anchor;
    const r = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth;
    const ph = pop.offsetHeight;
    const want = pop.classList.contains('profile-pop') ? r.left : r.right - pw;
    const left = Math.max(8, Math.min(want, window.innerWidth - pw - 8));
    let top = r.bottom + 4;
    if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 4);
    pop.style.setProperty('left', `${left}px`);
    pop.style.setProperty('top', `${top}px`);
    pop.querySelector('button')?.focus();
  }
  document.addEventListener('mousedown', (e) => {
    if (!pop.hidden && !pop.contains(e.target) && !(popAnchor && popAnchor.contains(e.target))) closePopover();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !pop.hidden) {
      const anchor = popAnchor;
      closePopover();
      anchor?.focus?.();
    }
  });

  function menuItem(testid, iconName, label, fn, danger = false) {
    return h(
      'button',
      {
        type: 'button',
        role: 'menuitem',
        class: danger ? 'menu-item danger' : 'menu-item',
        dataset: { testid },
        onclick: () => {
          closePopover();
          fn();
        },
      },
      icon(iconName, { size: 16 }),
      h('span', {}, label),
    );
  }

  /**
   * Open the emoji picker in the popover. `quick` (optional) goes above it
   * (the reaction picker's common reactions).
   */
  function openEmojiPicker(anchor, onPick, { forReaction = false, label = 'Emoji', quick = null } = {}) {
    if (emojiOn()) customEmoji.refresh().catch(() => {}); // pick up others' new emoji
    const picker = createEmojiPicker({
      onPick,
      recents: emojiRecents,
      custom: emojiOn() ? customEmoji : null,
      forReaction,
      selfAccount: state.self.account,
      label,
    });
    const content = quick
      ? h('div', { class: 'reaction-picker with-emoji', dataset: { testid: 'reaction-picker' } }, quick, picker.el)
      : picker.el;
    openPopover(anchor, content);
    openPicker = picker;
    picker.focus();
  }

  function openReactionPicker(conv, msg, anchor) {
    const react = (value) => {
      closePopover();
      features.toggleReaction(conv.name, msg, value);
    };
    const quick = h(
      'div',
      { class: 'reaction-quick', role: 'group', 'aria-label': 'Common reactions' },
      COMMON_REACTIONS.map((emoji) =>
        h(
          'button',
          {
            type: 'button',
            class: 'reaction-option',
            title: `React with ${emoji}`,
            'aria-label': `React with ${emoji}`,
            dataset: { testid: 'reaction-option', emoji },
            onclick: () => {
              emojiRecents.add(emoji);
              react(emoji);
            },
          },
          emoji,
        ),
      ),
    );
    openEmojiPicker(anchor, react, { forReaction: true, label: 'Add reaction', quick });
  }

  function composerEmojiButton(button, target) {
    button.addEventListener('click', () => {
      if (!pop.hidden && popAnchor === button) {
        closePopover();
        return;
      }
      openEmojiPicker(
        button,
        (value) => {
          closePopover();
          target().insert(value);
        },
        { label: 'Insert emoji' },
      );
    });
  }

  /** Run a message action by id (from the More menu or the action sheet). */
  function runMessageAction(id, conv, msg, where, anchor = null) {
    if (id === 'moderate') {
      openModerateMenu(anchor || messageAnchor(msg, where), conv, msg.author, msg.account || null);
      return;
    }
    runAction(id, {
      features,
      conv: conv.name,
      msg,
      ui: {
        reply: () => openThread(conv, msg.replyTo || msg.msgid),
        edit: () => startEdit(conv, msg, where),
        remove: () => confirmDelete(conv, msg),
        copyLink: () => copyMessageLink(conv, msg),
        forward: () => openForward(msg),
        follow: () => features.setFollowing(conv, msg.msgid, !features.isFollowing(conv, msg.msgid)),
        remind: () => remindAbout(conv, msg),
        removePreviews: () => features.removePreviews(conv.name, msg),
      },
    });
  }

  /** Copy link: the message's permalink (a reply links into its thread). */
  async function copyMessageLink(conv, msg) {
    const url = messagePermalink(window.location, convLabel(conv), msg);
    if (!url) return false;
    const done = await copyText(url, { clipboard: navigator.clipboard || null, doc: document });
    client.toast(done ? COPY_DONE : `${COPY_FAILED} ${url}`, done ? 'info' : 'error');
    return done;
  }

  /**
   * Menu / sheet actions for a message: core/mobile.js messageActions, minus
   * what an archived channel refuses, plus "Moderate…" for an operator on
   * someone else's message (core/moderation.js messageMenuActions).
   */
  function actionsFor(conv, msg, where, { sheet = false } = {}) {
    const own = features.isOwn(msg);
    // Follow / Unfollow the thread of a top-level message (in the timeline or as a thread's root).
    const following = features.isOk() && msg.msgid && !msg.replyTo ? features.isFollowing(conv, msg.msgid) : null;
    const remind = remindersOn() && Boolean(msg.msgid) && !msg.pending && !msg.failed && !msg.deleted;
    const removePreviews = features.previewsShown() && features.canRemovePreviews(msg);
    const items = messageActions({ own, where, pinned: msg.pinned, threads: features.threadsOn(), sheet, forward: features.canForward(msg), following, remind, removePreviews });
    const moderate = !own && Boolean(msg.author) && features.moderation.canModerateTarget(conv, msg.author);
    return messageMenuActions(items, { archived: archivedConv(conv), moderate });
  }

  /** The message's row on screen (the moderation menu's anchor after the action sheet). */
  function messageAnchor(msg, where) {
    const pane = where === 'thread' ? $('thread-list') : list;
    return pane.querySelector(`[data-testid="message"][data-id="${CSS.escape(String(msg.id))}"]`) || $('header-more');
  }

  function openMessageMenu(conv, msg, anchor, where) {
    const items = actionsFor(conv, msg, where).map((it) =>
      menuItem(`msg-menu-${it.id}`, it.icon, it.label, () => runMessageAction(it.id, conv, msg, where, anchor), Boolean(it.danger)),
    );
    openPopover(anchor, h('div', { class: 'menu-list', role: 'menu', dataset: { testid: 'message-menu' } }, items));
  }

  // Touch action sheet: a tap on a message on a phone or tablet.
  const actionSheet = $('action-sheet');
  wireActionSheet(actionSheet);
  function openMessageSheet(conv, msg, where) {
    closePopover();
    openActionSheet(actionSheet, {
      msg,
      items: actionsFor(conv, msg, where, { sheet: true }),
      reactions: COMMON_REACTIONS,
      onReact: (emoji) => features.toggleReaction(conv.name, msg, emoji),
      onAction: (id) => runMessageAction(id, conv, msg, where),
    });
  }

  async function confirmDelete(conv, msg) {
    if (await confirmDialog('Delete this message? This cannot be undone.')) features.deleteMessage(conv.name, msg);
  }

  $('header-more').addEventListener('click', (e) => {
    const conv = activeConversation(state);
    if (!conv) return;
    const isChan = conv.type === 'channel';
    const items = [];
    items.push(menuItem('header-menu-members', 'members', ui.membersOpen ? 'Hide members' : 'Show members', () => toggleMembers()));
    const group = isGroup(conv);
    if (isChan && conv.joined) items.push(menuItem('header-menu-invite', 'plus', group ? 'Add people' : 'Invite people', inviteDialog));
    if (group && conv.joined && features.enabled) items.push(menuItem('header-menu-rename', 'edit', 'Rename', renameDialog));
    if (isModeratable(conv) && conv.joined) items.push(menuItem('header-menu-settings', 'edit', 'Channel settings', () => openSettings()));
    if (features.enabled) items.push(menuItem('header-menu-notifications', 'bell', 'Notifications…', () => openNotifyMenu($('header-more'), conv)));
    items.push(...muteItems(conv));
    if (sectionsOn()) items.push(menuItem('conv-menu-move', 'folder', 'Move to section…', () => openMoveMenu($('header-more'), conv)));
    items.push(menuItem('header-menu-leave', 'close', group ? 'Leave conversation' : isChan ? 'Leave channel' : 'Close conversation', leaveActive, isChan));
    openPopover(e.currentTarget, h('div', { class: 'menu-list', role: 'menu', dataset: { testid: 'header-menu' } }, items));
  });

  // ---------------------------------------------------------------- channel settings
  // core/moderation.js decides who may change what; this is the dialog.
  // Everyone in the channel sees the topic and the description; operators
  // edit them, open the ban list, and archive or unarchive the channel.
  let settingsFor = null; // channel key
  let settingsOpened = { topic: '', description: '' }; // field values when the dialog opened
  const settingsDialog = $('settings-dialog');

  function settingsError(text) {
    setText($('settings-error'), text || '');
    $('settings-error').hidden = !text;
  }

  function settingsConv() {
    const conv = settingsFor ? state.conversations.get(settingsFor) : null;
    return conv && isModeratable(conv) ? conv : null;
  }

  /** Show the main step (fields) or the archive confirm step. */
  function settingsStep(step) {
    $('settings-main').hidden = step !== 'main';
    $('archive-step').hidden = step !== 'archive';
    $('chan-rename-step').hidden = step !== 'rename';
  }

  /** Who may edit what right now (op status can change while the dialog is open). */
  function renderSettingsControls() {
    const conv = settingsConv();
    if (!conv || !settingsDialog.open) return;
    const mod = features.moderation;
    const op = mod.canModerate(conv);
    const topicEditable = canEditTopic(state, conv);
    const descOn = features.isOk() && mod.available !== false;
    const archived = archivedConv(conv);
    $('settings-topic').readOnly = !topicEditable;
    $('settings-description').readOnly = !(op && descOn);
    const hint = !op
      ? 'Only channel operators can change these settings.'
      : !descOn
        ? 'Descriptions need the history service, which is not available right now.'
        : 'Everyone in the channel sees the topic and the description.';
    setText($('settings-hint'), hint);
    $('settings-admin').hidden = !op;
    const canArchive = op && mod.canArchive();
    $('settings-archive').hidden = !(canArchive && !archived);
    $('settings-unarchive').hidden = !(canArchive && archived);
    // Rename: operators, not group messages or archived channels (core/rename.js).
    $('settings-rename').hidden = !features.canRename(conv).ok;
    $('settings-save').hidden = !(topicEditable || (op && descOn));
  }

  function openSettings() {
    const conv = activeConversation(state);
    if (!isModeratable(conv) || !conv.joined) return;
    closePopover();
    settingsFor = conv.key;
    setText($('settings-title'), `${conv.name} settings`);
    settingsOpened = { topic: conv.topic || '', description: features.moderation.description(conv) };
    $('settings-topic').value = settingsOpened.topic;
    $('settings-description').value = settingsOpened.description;
    settingsError('');
    settingsStep('main');
    $('settings-save').disabled = false;
    if (!settingsDialog.open) settingsDialog.showModal();
    renderSettingsControls();
  }

  $('channel-description').addEventListener('click', () => openSettings());
  $('settings-close').addEventListener('click', () => settingsDialog.close());
  settingsDialog.addEventListener('close', () => {
    if (settingsDialog.open) return; // reopened before this queued event ran
    settingsFor = null;
  });
  $('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const conv = settingsConv();
    const save = $('settings-save');
    if (!conv || save.disabled || save.hidden) return;
    save.disabled = true;
    settingsError('');
    const topic = $('settings-topic');
    const desc = $('settings-description');
    // Only what was edited here: a topic or description changed elsewhere meanwhile stays.
    const res = await features.moderation.saveSettings(conv, {
      topic: topic.readOnly || topic.value === settingsOpened.topic ? null : topic.value,
      description: desc.readOnly || desc.value === settingsOpened.description ? null : desc.value,
    });
    save.disabled = false;
    if (res.ok) {
      settingsDialog.close();
      schedule();
      return;
    }
    settingsError(res.error);
  });
  $('settings-bans').addEventListener('click', () => {
    const conv = settingsConv();
    if (conv) openBans(conv);
  });
  function askArchive(on) {
    const conv = settingsConv();
    if (!conv) return;
    setText(
      $('archive-message'),
      on
        ? `Archive ${conv.name}? It becomes read-only for everyone: no new messages, reactions, edits, or uploads. History, search, and links keep working, and an operator can unarchive it.`
        : `Unarchive ${conv.name}? Everyone in it can send messages again.`,
    );
    const ok = $('archive-confirm');
    setText(ok, on ? 'Archive' : 'Unarchive');
    ok.className = on ? 'btn btn-danger' : 'btn btn-primary';
    ok.dataset.archive = String(on);
    settingsStep('archive');
    ok.focus();
  }
  // A channel was renamed (by anyone, or a JOIN redirect for a remembered
  // name): the client state is already rekeyed (core/rename.js); move what
  // this file keys by conversation so the open channel, its composer draft,
  // an edit in progress, and the settings dialog carry over.
  client.subscribe((_s, ev) => {
    if (ev.type !== 'renamed') return;
    const from = casefold(ev.from);
    const to = casefold(ev.to);
    const move = (k) => (k === from ? to : k);
    ui.draftKey = move(ui.draftKey);
    if (ui.threadDraftKey && ui.threadDraftKey.startsWith(`${from}\u001f`)) {
      ui.threadDraftKey = `${to}${ui.threadDraftKey.slice(from.length)}`;
    }
    ui.renderedKey = move(ui.renderedKey);
    if (lastActiveKey === from) lastActiveKey = to;
    if (ui.editing && ui.editing.key === from) ui.editing = { ...ui.editing, key: to };
    visits.rename(from, to);
    if (settingsFor === from) {
      settingsFor = to;
      setText($('settings-title'), `${ev.to} settings`);
    }
    // A link to the old name in the address bar now names the new one.
    const link = parsePermalink(window.location.hash);
    if (link && !link.malformed && casefold(link.conv || '') === from) {
      window.history.replaceState(window.history.state, '', withoutHash(window.location));
    }
    schedule();
  });

  function renameError(text) {
    setText($('chan-rename-error'), text || '');
    $('chan-rename-error').hidden = !text;
  }
  $('settings-rename').addEventListener('click', () => {
    const conv = settingsConv();
    if (!conv) return;
    const input = $('chan-rename-input');
    input.value = conv.name;
    renameError('');
    settingsStep('rename');
    input.focus();
    input.select();
  });
  $('chan-rename-cancel').addEventListener('click', () => {
    settingsStep('main');
    renderSettingsControls();
  });
  function submitRename() {
    const conv = settingsConv();
    if (!conv) return;
    const res = features.renameChannel(conv, $('chan-rename-input').value);
    if (!res.ok) {
      renameError(res.error);
      return;
    }
    // The channel follows when the server echoes RENAME; refusals are toasts.
    settingsDialog.close();
  }
  $('chan-rename-confirm').addEventListener('click', submitRename);
  $('chan-rename-input').addEventListener('input', () => renameError(''));
  $('chan-rename-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitRename();
    }
  });
  $('settings-archive').addEventListener('click', () => askArchive(true));
  $('settings-unarchive').addEventListener('click', () => askArchive(false));
  $('archive-cancel').addEventListener('click', () => {
    settingsStep('main');
    renderSettingsControls();
  });
  $('archive-confirm').addEventListener('click', () => {
    const conv = settingsConv();
    if (conv && features.moderation.setArchived(conv, $('archive-confirm').dataset.archive === 'true')) settingsDialog.close();
    else settingsStep('main');
  });
  $('archived-unarchive').addEventListener('click', () => {
    const conv = activeConversation(state);
    if (conv) features.moderation.setArchived(conv, false);
  });

  // ---------------------------------------------------------------- moderation (kick, ban, operators)
  /**
   * The moderation menu for `nick` in `conv` (operators only, never yourself
   * or in a group DM): Make / Remove operator (connected members), Remove,
   * Ban. `account` is the message's account, for an author who is offline.
   */
  function openModerateMenu(anchor, conv, nick, account = null) {
    const mod = features.moderation;
    if (!anchor || !mod.canModerateTarget(conv, nick)) return;
    const t = mod.target(conv, nick, account);
    const items = moderationItems({ nick: t.nick, connected: t.connected, op: t.op }).map((it) =>
      menuItem(it.testid, it.icon, it.label, () => {
        if (it.id === 'op') mod.setOp(conv, t.nick, !t.op);
        else openModerateDialog(it.id, conv, t.nick);
      }, Boolean(it.danger)),
    );
    openPopover(
      anchor,
      h('div', { class: 'menu-list', role: 'menu', 'aria-label': `Moderate ${t.nick}`, dataset: { testid: 'moderate-menu', nick: t.nick } }, h('div', { class: 'menu-heading' }, t.nick), items),
    );
  }

  let moderateFor = null; // {kind: 'kick' | 'ban', key, nick}
  const moderateDialog = $('moderate-dialog');
  function openModerateDialog(kind, conv, nick) {
    moderateFor = { kind, key: conv.key, nick };
    const text = confirmText(kind, nick, conv.name);
    setText($('moderate-title'), text.title);
    setText($('moderate-message'), text.body);
    setText($('moderate-confirm'), text.ok);
    moderateDialog.dataset.kind = kind;
    $('moderate-reason').value = '';
    $('moderate-also-kick-row').hidden = kind !== 'ban';
    $('moderate-also-kick').checked = true;
    moderateDialog.showModal();
    $('moderate-reason').focus();
  }
  $('moderate-cancel').addEventListener('click', () => moderateDialog.close());
  moderateDialog.addEventListener('close', () => {
    if (moderateDialog.open) return; // reopened before this queued event ran
    moderateFor = null;
  });
  $('moderate-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = moderateFor;
    const conv = f ? state.conversations.get(f.key) : null;
    if (conv) {
      const reason = $('moderate-reason').value;
      if (f.kind === 'ban') features.moderation.ban(conv, f.nick, { reason, alsoKick: $('moderate-also-kick').checked });
      else features.moderation.kick(conv, f.nick, reason);
    }
    moderateDialog.close();
  });

  // Ban list: MODE #c b, kept current by live +b / -b (conv.bans).
  let bansFor = null;
  let bansSig = null;
  const bansDialog = $('bans-dialog');
  function openBans(conv) {
    bansFor = conv.key;
    bansSig = null;
    setText($('bans-title'), `Banned from ${conv.name}`);
    features.moderation.listBans(conv);
    if (!bansDialog.open) bansDialog.showModal();
    renderBans();
  }
  function renderBans() {
    if (!bansDialog.open) return;
    const conv = bansFor ? state.conversations.get(bansFor) : null;
    const b = conv ? conv.bans : null;
    const canRemove = Boolean(conv && features.moderation.canModerate(conv));
    const sig = `${bansFor}|${b ? `${b.loading}|${b.masks.join(',')}` : 'none'}|${canRemove}`;
    if (sig === bansSig) return;
    bansSig = sig;
    const loading = !b || b.loading;
    $('bans-status').hidden = !loading;
    setText($('bans-status'), loading ? (conv && conv.joined ? 'Loading…' : 'Join the channel to see its bans.') : '');
    $('bans-empty').hidden = loading || b.masks.length > 0;
    $('bans-list').replaceChildren(
      ...(loading ? [] : b.masks).map((mask) =>
        h(
          'li',
          { class: 'ban-item', dataset: { testid: 'ban-item', mask } },
          h('span', { class: 'ban-mask', dataset: { testid: 'ban-label' } }, maskLabel(mask), maskLabel(mask) !== mask ? h('code', {}, ` ${mask}`) : null),
          canRemove
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-small',
                  dataset: { testid: 'ban-remove', mask },
                  'aria-label': `Lift the ban on ${maskLabel(mask)}`,
                  onclick: () => features.moderation.unban(conv, mask),
                },
                'Lift ban',
              )
            : null,
        ),
      ),
    );
  }
  $('bans-close').addEventListener('click', () => bansDialog.close());
  bansDialog.addEventListener('close', () => {
    if (bansDialog.open) return; // reopened before this queued event ran
    bansFor = null;
    bansSig = null;
  });

  // ---------------------------------------------------------------- custom sidebar sections
  // core/sections.js keeps the list; these are its dialog and menus. Every
  // change shows at once and is PUT to the sidecar (rolled back with a toast
  // when that fails).
  let sectionDialogFor = null; // {mode: 'create' | 'rename', id, label}

  function sectionError(text) {
    setText($('section-error'), text || '');
    $('section-error').hidden = !text;
  }

  /** Create a section (moving `conv` into it, when given) or rename `section`. */
  function openSectionDialog(mode, { section = null, conv = null } = {}) {
    if (!sectionsOn()) {
      client.toast(NOTICES.needsApi);
      return;
    }
    sectionDialogFor = { mode, id: section ? section.id : null, label: conv ? convLabel(conv) : null };
    setText($('section-dialog-title'), mode === 'rename' ? 'Rename section' : 'Create a section');
    setText($('section-save'), mode === 'rename' ? 'Save' : 'Create');
    $('section-name-input').value = section ? section.name : '';
    $('section-name-input').maxLength = MAX_SECTION_NAME;
    sectionError('');
    $('section-dialog').showModal();
    $('section-name-input').focus();
  }
  $('section-create').addEventListener('click', () => openSectionDialog('create'));
  $('section-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = sectionDialogFor;
    if (!f) return;
    const name = $('section-name-input').value;
    const r = f.mode === 'rename' ? features.sections.rename(f.id, name) : features.sections.create(name, { label: f.label });
    if (!r.ok) {
      sectionError(r.error);
      return;
    }
    sectionDialogFor = null;
    $('section-dialog').close();
    schedule();
  });

  async function deleteSection(section) {
    const ok = await confirmDialog(`Delete the section "${section.name}"? Its conversations go back to Channels and Direct messages.`, 'Delete section');
    if (!ok) return;
    const r = features.sections.remove(section.id);
    if (!r.ok) client.toast(r.error);
  }

  function openSectionMenu(anchor, section) {
    openPopover(
      anchor,
      h(
        'div',
        { class: 'menu-list', role: 'menu', dataset: { testid: 'section-menu' } },
        menuItem('section-rename', 'edit', 'Rename section', () => openSectionDialog('rename', { section })),
        menuItem('section-delete', 'trash', 'Delete section', () => deleteSection(section), true),
      ),
    );
  }

  /** "Move to section" for a channel, DM, or group DM: other sections, out, or a new one. */
  function openMoveMenu(anchor, conv) {
    if (!conv || !sectionsOn()) return;
    const label = convLabel(conv);
    const current = features.sections.sectionOf(label);
    const move = (id) => {
      const r = features.sections.move(label, id);
      if (!r.ok) client.toast(r.error);
    };
    const targets = features.sections.list
      .filter((sec) => !current || sec.id !== current.id)
      .map((sec) =>
        h(
          'button',
          {
            type: 'button',
            role: 'menuitem',
            class: 'menu-item',
            dataset: { testid: 'move-target', section: sec.name },
            onclick: () => {
              closePopover();
              move(sec.id);
            },
          },
          icon('folder', { size: 16 }),
          h('span', {}, sec.name),
        ),
      );
    const home = conv.type === 'channel' && !isGroupDmName(conv.name) ? 'Channels' : 'Direct messages';
    openPopover(
      anchor,
      h(
        'div',
        { class: 'menu-list', role: 'menu', 'aria-label': 'Move to section', dataset: { testid: 'move-menu' } },
        h('div', { class: 'menu-heading' }, 'Move to section'),
        targets,
        current ? menuItem('move-out', 'back', `Move back to ${home}`, () => move(null)) : null,
        menuItem('move-new', 'plus', 'New section…', () => openSectionDialog('create', { conv })),
      ),
    );
  }

  // ---------------------------------------------------------------- editing
  function stopEdit() {
    ui.editing = null;
    ui.editor = null;
    ui.editorInput = null;
    schedule();
  }

  function startEdit(conv, msg, where) {
    const input = h('textarea', { class: 'edit-input', rows: '2', 'aria-label': 'Edit message', dataset: { testid: 'edit-input' } });
    // Old block messages encoded line breaks as U+2028: edit them as real lines.
    input.value = msg.text.replace(/\u2028/g, '\n');
    const error = h('div', { class: 'composer-error edit-error', role: 'alert', hidden: true, dataset: { testid: 'edit-error' } });
    const save = () => {
      if (!input.value.trim()) return;
      const check = client.checkMessage(conv.name, input.value);
      error.hidden = check.ok;
      setText(error, check.ok ? '' : check.error);
      if (!check.ok) return;
      if (features.editMessage(conv.name, msg, input.value)) stopEdit();
    };
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        save();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        stopEdit();
      }
    });
    const form = h(
      'form',
      {
        class: 'msg-editor',
        dataset: { testid: 'message-editor' },
        onsubmit: (e) => {
          e.preventDefault();
          save();
        },
      },
      input,
      error,
      h(
        'div',
        { class: 'editor-actions' },
        h('span', { class: 'muted editor-hint' }, 'Enter to save · Shift+Enter for a new line · Escape to cancel'),
        h('button', { type: 'button', class: 'btn btn-small', dataset: { testid: 'edit-cancel' }, onclick: stopEdit }, 'Cancel'),
        h('button', { type: 'submit', class: 'btn btn-small btn-primary', dataset: { testid: 'edit-save' } }, 'Save'),
      ),
    );
    ui.editing = { key: conv.key, id: msg.id, where };
    ui.editor = form;
    ui.editorInput = input;
    ui.focusEditor = true;
    schedule();
  }

  // ---------------------------------------------------------------- threads
  function openThread(conv, root) {
    if (NARROW.matches) ui.membersOpen = false;
    features.openThread(conv.name, root);
    ui.focusThread = !NARROW.matches;
    schedule();
  }
  $('thread-follow').addEventListener('click', () => {
    const t = side().thread;
    const conv = t && state.conversations.get(t.key);
    if (conv) features.setFollowing(conv, t.root, !features.isFollowing(conv, t.root));
  });
  $('thread-close').addEventListener('click', () => features.closeThread());

  // "Also send to #channel" under the thread composer: one reply at a time,
  // cleared after sending and when another thread opens.
  const threadBroadcast = $('thread-broadcast');
  let threadBroadcastFor = null;
  function threadBroadcastOn() {
    return !$('thread-broadcast-row').hidden && threadBroadcast.checked;
  }
  function resetThreadBroadcast() {
    threadBroadcast.checked = false;
  }
  function renderThreadBroadcast(conv, t, enabled) {
    const row = $('thread-broadcast-row');
    const key = `${t.key}\u001f${t.root}`;
    if (key !== threadBroadcastFor) {
      threadBroadcastFor = key;
      resetThreadBroadcast();
    }
    row.hidden = !enabled;
    setText($('thread-broadcast-label'), broadcastLabel(conv, features.title(conv)));
  }

  // ---------------------------------------------------------------- files
  async function downloadFile(file) {
    try {
      const blob = await features.fetchFile(file);
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: file.name, hidden: true });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch {
      client.toast(`Could not download ${file.name}.`);
    }
  }

  function uploadTo(files) {
    const conv = activeConversation(state);
    if (!conv || !files.length) return;
    features.uploadFiles(conv.name, files);
  }
  $('composer-attach').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', (e) => {
    const files = [...(e.currentTarget.files || [])];
    e.currentTarget.value = '';
    uploadTo(files);
  });
  const mainPane = $('conversation');
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  mainPane.addEventListener('dragover', (e) => {
    const conv = activeConversation(state);
    if (!features.isOk() || !hasFiles(e) || !conv || archivedConv(conv)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    $('drop-hint').hidden = false;
  });
  mainPane.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget || !mainPane.contains(e.relatedTarget)) $('drop-hint').hidden = true;
  });
  mainPane.addEventListener('drop', (e) => {
    $('drop-hint').hidden = true;
    if (!hasFiles(e)) return;
    e.preventDefault();
    uploadTo([...e.dataTransfer.files]);
  });
  $('composer-input').addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
    if (!files.length || !features.isOk()) return;
    e.preventDefault();
    uploadTo(files);
  });

  // ---------------------------------------------------------------- search
  const searchInput = $('search-input');
  const hints = $('search-hints');
  hints.replaceChildren(
    h('div', { class: 'hints-title muted' }, 'Narrow your search'),
    ...SEARCH_HINTS.map((hint) =>
      h(
        'button',
        {
          type: 'button',
          class: 'search-hint',
          dataset: { testid: 'search-hint', token: hint.token },
          onmousedown: (e) => {
            e.preventDefault(); // keep focus in the input
            const v = searchInput.value;
            searchInput.value = `${v}${v && !v.endsWith(' ') ? ' ' : ''}${hint.insert}`;
            searchInput.focus();
          },
        },
        h('code', {}, hint.token),
        h('span', { class: 'muted' }, ` ${hint.text}`),
      ),
    ),
  );
  searchInput.addEventListener('focus', () => {
    hints.hidden = false;
  });
  searchInput.addEventListener('blur', () => {
    hints.hidden = true;
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hints.hidden = true;
      if (NARROW.matches) closeSearch();
    }
  });
  $('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    hints.hidden = true;
    features.search(searchInput.value);
    setView('search');
    if (NARROW.matches) app.classList.add('search-open');
  });
  function openSearch() {
    app.classList.add('search-open');
    // Narrow screens: search is a full-screen sheet over where you were.
    if (NARROW.matches && ui.view !== 'search') setView('search');
    searchInput.focus();
  }
  function closeSearch() {
    searchInput.blur();
    if (NARROW.matches && ui.stack[ui.stack.length - 1] === 'search') {
      goBack();
      return;
    }
    app.classList.remove('search-open');
    if (ui.view === 'search') setView('conversation');
  }
  $('header-search').addEventListener('click', openSearch);
  $('view-search').addEventListener('click', openSearch);
  $('drawer-search').addEventListener('click', openSearch);
  $('search-close').addEventListener('click', closeSearch);

  // ---------------------------------------------------------------- quick switcher and shortcuts
  // Cmd/Ctrl+K or "Jump to": channels, DMs, group DMs, and people
  // (core/switcher.js ranks them). Alt+Shift+Up/Down: previous / next
  // unread conversation. Cmd/Ctrl+/: the shortcuts dialog.
  const visits = createVisits();
  const apple = isApple(navigator.userAgentData?.platform || navigator.platform || '');
  setText($('switcher-kbd'), apple ? '⌘K' : 'Ctrl K');

  function switcherRows(query) {
    const rows = switcherCandidates({
      conversations: state.conversations.values(),
      people: side().people,
      selfNick: state.self.nick,
      isGroupDm: isGroupDmName,
      groupInfo: (c) => features.groupDmInfo(c),
      flags: (c) => sideFlags(c),
      muted: (c) => features.muteOf(c).muted,
    });
    return rankCandidates(rows, query, { recent: visits.ranks(), activeKey: state.activeKey });
  }

  /** Where Back goes from a conversation opened now (narrow screens). */
  function openedFrom() {
    if (ui.view !== 'conversation') return ui.view;
    return (ui.convOpen && ui.convFrom) || 'list';
  }

  /** Open a conversation (or a new DM) picked from the switcher or a shortcut, from any view. */
  function openPicked(target) {
    const from = openedFrom();
    stopEdit();
    closePopover();
    if (target.kind === 'person') {
      if (!client.openDm(target.nick)) return;
    } else {
      const conv = state.conversations.get(target.key);
      if (!conv) return;
      client.setActive(conv.name);
    }
    ui.tab = 'messages';
    if (ui.view === 'search') app.classList.remove('search-open');
    showConversation(from);
    if (!NARROW.matches && !TOUCH.matches) ui.focusComposer = true;
    schedule();
  }

  const switcher = createSwitcher({
    dialog: $('switcher'),
    input: $('switcher-input'),
    list: $('switcher-list'),
    empty: $('switcher-empty'),
    getRows: switcherRows,
    presence: (nick) => presenceClass(nick),
    onPick: openPicked,
  });
  const shortcutsDialog = createShortcutsDialog({
    dialog: $('shortcuts-dialog'),
    body: $('shortcuts-body'),
    closeButton: $('shortcuts-close'),
    sections: shortcutList(apple),
  });
  $('switcher-open').addEventListener('click', () => {
    if (!state.registeredOnce) return;
    switcher.open();
  });

  /** Alt+Shift+Up (-1) / Down (+1): the nearest unread, unmuted conversation in sidebar order. */
  function jumpUnread(dir) {
    // The home sidebar's order: custom sections first (collapsed ones show only unread rows).
    const order = displayOrder(sidebarLayout('home')).map((c) => ({
      key: c.key,
      unread: sideFlags(c).unread,
      muted: features.muteOf(c).muted,
    }));
    const key = nextUnread(order, state.activeKey, dir, { activeSeen: ui.view === 'conversation' && convVisible() });
    if (key) openPicked({ kind: 'conversation', key });
    else client.toast('No unread conversations.', 'info');
  }

  // Capture phase: runs before the composer's own keys (its suggestion list
  // uses the arrow keys) and the browser's Ctrl+K search-bar shortcut.
  window.addEventListener(
    'keydown',
    (e) => {
      const action = shortcutFor(e);
      if (!action) return;
      const openDialogs = [...document.querySelectorAll('dialog[open]')].map((d) => d.dataset.testid || d.id);
      const signedIn = state.registeredOnce && !app.hidden;
      if (!shortcutAllowed(action, { signedIn, openDialogs })) return;
      e.preventDefault();
      e.stopPropagation();
      if (action === 'switcher') {
        closePopover();
        switcher.toggle();
      } else if (action === 'shortcuts') {
        closePopover();
        shortcutsDialog.toggle();
      } else {
        jumpUnread(action === 'unread-prev' ? -1 : 1);
      }
    },
    true,
  );

  /** Open a message from a list (search, Activity, Later, Pins). */
  function jump(label, msgid) {
    ui.tab = 'messages';
    const from = ui.view;
    showConversation(from);
    features.jumpTo(label, msgid);
  }

  /** Open a draft from Drafts & sent: its conversation (or thread), composer focused. */
  function openDraftItem(d) {
    const from = ui.view;
    if (!features.openDraft(d)) {
      client.toast(`You are not in ${features.title(d.conv)}.`);
      return;
    }
    ui.tab = 'messages';
    showConversation(from);
    if (d.replyTo) ui.focusThread = true;
    else ui.focusComposer = true;
    schedule();
  }

  // ---------------------------------------------------------------- Unreads and Threads
  /** Open an Unreads group's conversation at its first unread message. */
  function openUnreadsGroup(g) {
    const first = g.messages.find((m) => m.msgid);
    if (first) {
      jump(g.conv, first.msgid);
      return;
    }
    const from = ui.view;
    if (!features.openConversation(g.conv)) {
      client.toast(`You are not in ${features.title(g.conv)}.`);
      return;
    }
    ui.tab = 'messages';
    showConversation(from);
  }

  /** Open a thread from the Threads view: its conversation with the pane. */
  function openThreadItem(it) {
    const from = ui.view;
    if (!features.openThreadOf(it.conv, it.rootId)) return;
    ui.tab = 'messages';
    showConversation(from);
  }

  /** Feed and thread messages, drawn like the timeline (formatting, mentions, files). */
  function triageMessages(el, items, label) {
    const p = parseConvLabel(label);
    renderMessages(el, items, {
      selfNick: state.self.nick,
      selfAccount: state.self.account,
      isChannel: p?.type === 'channel',
      groups: features.groupIndex(),
      keywords: features.keywords(),
      now: Date.now(),
      toolsOn: false,
      threadsOn: false,
      inThread: true,
      actions: {
        download: (file) => downloadFile(file),
        blobUrl: (file) => features.blobUrl(file),
        blobFailed: (file) => features.blobFailed(file),
        previewImageUrl: (p) => features.previewImageUrl(p),
        previewImageFailed: (p) => features.previewImageFailed(p),
        openQuote: (q) => jump(q.conv, q.msgid),
      },
      customEmoji: emojiView(),
      convTitle: (l) => features.title(l),
      quotesLive: features.isOk(),
      previewsOn: features.previewsShown(),
      profiles: msgProfiles(),
    });
  }

  // Inline thread replies: one form per thread, kept across re-renders so
  // typed text and focus survive live updates. The text is the thread's
  // draft (the same one the thread pane's composer shows).
  const replyBoxes = new Map();
  function threadReplyBox(it) {
    // An archived channel takes no replies: the thread is read-only here.
    const pc = parseConvLabel(it.conv);
    if (pc && pc.type === 'channel' && features.moderation.isArchived(pc.name)) return null;
    const key = `${it.conv}\u001f${it.rootId}`;
    const have = replyBoxes.get(key);
    if (have) {
      // The draft may have changed in the thread pane since this box was made.
      const box = have.querySelector('textarea');
      const draft = features.draft(it.conv, it.rootId);
      if (box !== document.activeElement && box.value !== draft) box.value = draft;
      return have;
    }
    const input = h('textarea', {
      class: 'threads-reply-input',
      rows: '1',
      placeholder: 'Reply…',
      'aria-label': `Reply in thread in ${features.title(it.conv)}`,
      dataset: { testid: 'threads-reply-input', root: it.rootId },
      oninput: () => features.setDraft(it.conv, input.value, it.rootId),
      onkeydown: (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          form.requestSubmit();
        }
      },
    });
    input.value = features.draft(it.conv, it.rootId);
    const form = h(
      'form',
      {
        class: 'threads-reply',
        dataset: { testid: 'threads-reply', root: it.rootId },
        onsubmit: (e) => {
          e.preventDefault();
          const text = input.value;
          if (!text.trim()) return;
          const p = parseConvLabel(it.conv);
          if (!confirmBroadcast(p && state.conversations.get(p.key), text)) return;
          if (features.triage.reply(it.rootId, text)) {
            input.value = '';
            features.setDraft(it.conv, '', it.rootId);
            input.focus();
          }
        },
      },
      input,
      h('button', { type: 'submit', class: 'btn btn-small btn-primary', dataset: { testid: 'threads-reply-send' } }, 'Reply'),
    );
    replyBoxes.set(key, form);
    return form;
  }

  // Message list: load older history near the top.
  const list = $('message-list');
  list.addEventListener('scroll', () => {
    if (list.scrollTop < 80) {
      const conv = activeConversation(state);
      if (conv && !conv.contextView) features.loadOlder(conv.name);
    }
  });
  // Inline images grow after render; stay at the bottom if we were there.
  for (const pane of [list, $('thread-list')]) {
    pane.addEventListener(
      'load',
      (e) => {
        if (e.target.tagName !== 'IMG') return;
        const gap = pane.scrollHeight - pane.scrollTop - pane.clientHeight;
        if (gap - e.target.offsetHeight < 48) pane.scrollTop = pane.scrollHeight;
      },
      true,
    );
  }
  $('jump-latest').addEventListener('click', () => {
    const conv = activeConversation(state);
    if (conv) features.jumpToLatest(conv.name);
    ui.renderedSig = null;
    ui.renderedKey = null; // scroll to the bottom on the next render
  });

  for (const b of document.querySelectorAll('.conv-tab')) {
    b.addEventListener('click', () => {
      const conv = activeConversation(state);
      if (!conv) return;
      ui.tab = b.dataset.tab;
      ui.tabKey = conv.key;
      ui.paneSig = null;
      features.setTab(conv.name, ui.tab);
      schedule();
    });
  }

  /** '@' autocomplete: members, user groups, and (channels) @channel / @here / @everyone. */
  function candidates() {
    const conv = activeConversation(state);
    const self = state.self.nick ? casefold(state.self.nick) : null;
    const nicks = memberList(state, conv)
      .map((m) => m.nick)
      .filter((n) => casefold(n) !== self);
    return mentionOptions({ nicks, groups: features.groups(), channel: conv?.type === 'channel' });
  }

  /**
   * @channel / @everyone in a channel of at least the sidecar's
   * broadcast_confirm_threshold members (default 20): ask first. False
   * keeps the text in the composer.
   */
  function confirmBroadcast(conv, text) {
    if (!conv || conv.type !== 'channel') return true;
    const memberCount = memberList(state, conv).length;
    const threshold = features.broadcastConfirmThreshold();
    if (!needsBroadcastConfirm(text, { channel: true, memberCount, threshold })) return true;
    const ask = typeof globalThis.confirm === 'function' ? globalThis.confirm : () => true;
    return Boolean(ask(broadcastConfirmText(text, memberCount, features.title(conv))));
  }

  /** Signature of the user groups, for render caches (group highlights). */
  // User groups and your keywords: both change how message text renders.
  const groupsSig = () =>
    `${side().groups.list.map((g) => `${g.handle}:${(g.members || []).join(',')}`).join(';')}|${features.keywords().join('\u0001')}`;

  // Outbound `+typing`: one notifier per composer, best effort (no toasts).
  const typingTimers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };
  const sendTyping = (target, status, opts) => client.sendTyping(target, status, opts);
  const mainTyping = createTypingNotifier({ send: sendTyping, timers: typingTimers, now: () => Date.now() });
  const threadTyping = createTypingNotifier({ send: sendTyping, timers: typingTimers, now: () => Date.now() });
  let threadTypingRoot = null;

  const composer = createComposer({
    form: $('composer'),
    input: $('composer-input'),
    list: $('mention-suggestions'),
    getCandidates: candidates,
    onSend: (text) => {
      const conv = activeConversation(state);
      if (!conv) return false;
      // Over the server's multiline limit: keep the text, say how much is over.
      const check = client.checkMessage(conv.name, text);
      if (!check.ok) return check;
      if (!confirmBroadcast(conv, text)) return false;
      return client.sendMessage(conv.name, text) > 0;
    },
    scheduleButton: $('composer-schedule'),
    onSchedule: (text) => {
      const conv = activeConversation(state);
      const check = conv ? client.checkMessage(conv.name, text) : { ok: true };
      if (!check.ok) return check;
      return confirmBroadcast(conv, text) ? scheduleFrom(conv, text) : false;
    },
    onInput: (text) => {
      const conv = activeConversation(state);
      mainTyping.update(conv?.name || null, null, text);
      // Only once the composer holds this conversation's draft (see restoreDrafts).
      if (conv && ui.draftKey === conv.key) features.setDraft(conv, text);
    },
    toolbar: $('composer-toolbar'),
    emoji: composerEmoji,
    onCommand: (parsed) =>
      runSlash(parsed, {
        client,
        conversation: activeConversation(state),
        leave: () => leaveActive(),
        notify: features,
        profiles: slashProfiles,
        reminders: slashReminders,
        rename: features,
      }),
    errorEl: $('composer-error'),
  });

  const threadComposer = createComposer({
    form: $('thread-composer'),
    input: $('thread-input'),
    list: $('thread-mentions'),
    getCandidates: candidates,
    onSend: (text) => {
      const t = side().thread;
      const conv = t ? state.conversations.get(t.key) || null : null;
      const check = conv ? client.checkMessage(conv.name, text) : { ok: true };
      if (!check.ok) return check;
      if (!confirmBroadcast(conv, text)) return false;
      const sent = features.replyInThread(text, { broadcast: threadBroadcastOn() }) > 0;
      // "Also send to #channel" applies to one reply.
      if (sent) resetThreadBroadcast();
      return sent;
    },
    scheduleButton: $('thread-schedule'),
    onSchedule: (text) => {
      const t = side().thread;
      const conv = t ? state.conversations.get(t.key) || null : null;
      const check = conv ? client.checkMessage(conv.name, text) : { ok: true };
      if (!check.ok) return check;
      if (!confirmBroadcast(conv, text)) return false;
      return scheduleFrom(conv, text, t ? t.root : null, { broadcast: threadBroadcastOn(), onScheduled: resetThreadBroadcast });
    },
    onInput: (text) => {
      const t = side().thread;
      const conv = t && state.conversations.get(t.key);
      threadTyping.update(conv ? conv.name : null, t ? t.root : null, text);
      if (conv && ui.threadDraftKey === `${t.key}\u001f${t.root}`) features.setDraft(conv, text, t.root);
    },
    toolbar: $('thread-toolbar'),
    emoji: composerEmoji,
    onCommand: (parsed) => {
      const t = side().thread;
      const conv = t ? state.conversations.get(t.key) || null : null;
      return runSlash(parsed, {
        client,
        conversation: conv,
        replyTo: t ? t.root : null,
        leave: (c) => (c === activeConversation(state) ? leaveActive() : client.leave(c.name)),
        notify: features,
        profiles: slashProfiles,
        reminders: slashReminders,
        rename: features,
      });
    },
    errorEl: $('thread-composer-error'),
  });
  composerEmojiButton($('composer-emoji'), () => composer);
  composerEmojiButton($('thread-emoji'), () => threadComposer);

  // DMs and mentions while hidden flag the tab title, by the same mute and
  // do-not-disturb rule as desktop notifications (features side.tabAlert).
  function tabTitle() {
    const base = pageTitle(config.workspace, features.tabAlert());
    const ring = calls && state.registeredOnce ? calls.view().incoming[0] : null;
    return ring ? `${personName(ring.peer)} is calling · ${base}` : base;
  }
  client.subscribe((_s, ev) => {
    if (ev.type !== 'change') return;
    const title = tabTitle();
    if (document.title !== title) document.title = title;
  });
  function conversationSeen() {
    return conversationOnScreen({ hidden: document.hidden, view: ui.view, narrow: NARROW.matches, convOpen: ui.convOpen });
  }
  document.addEventListener('visibilitychange', () => {
    features.setVisible(conversationSeen());
    if (!document.hidden) {
      features.clearTabAlert();
      features.triage.seen(); // Threads on screen again: mark them read
    }
  });

  // ---------------------------------------------------------------- rendering
  let frame = null;
  function schedule() {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      render();
    });
  }
  client.subscribe((_s, ev) => {
    if (ev.type === 'change') schedule();
  });

  function presenceClass(nick) {
    if (userOffline(state, nick)) return 'presence offline';
    const u = state.users.get(casefold(nick));
    return u?.away ? 'presence away' : 'presence';
  }

  /** Profiles for message rows: avatars, display names, statuses, and the card on click. */
  function msgProfiles() {
    return {
      view: profileView(),
      now: Date.now(),
      open: (msg, anchor) => openProfileCard(msg.account || msg.author, anchor),
    };
  }

  function msgActions(conv, where) {
    return {
      react: (msg, anchor) => openReactionPicker(conv, msg, anchor),
      reply: (msg) => openThread(conv, msg.replyTo || msg.msgid),
      more: (msg, anchor) => openMessageMenu(conv, msg, anchor, where),
      toggleReaction: (msg, emoji) => features.toggleReaction(conv.name, msg, emoji),
      openThread: (msg) => openThread(conv, msg.msgid),
      openThreadRoot: (root) => openThread(conv, root),
      openQuote: (q) => jump(q.conv, q.msgid),
      download: (file) => downloadFile(file),
      blobUrl: (file) => features.blobUrl(file),
      blobFailed: (file) => features.blobFailed(file),
      previewImageUrl: (p) => features.previewImageUrl(p),
      previewImageFailed: (p) => features.previewImageFailed(p),
      tap: (msg) => {
        if (NARROW.matches || TOUCH.matches) {
          openMessageSheet(conv, msg, where);
          return;
        }
        ui.toolsFor = ui.toolsFor === msg.id ? null : msg.id;
        schedule();
      },
    };
  }

  function renderLogin() {
    const status = state.connection.status;
    const busy = ui.resuming || ['connecting', 'authenticating', 'registering'].includes(status);
    const err = status === 'failed' ? state.connection.error : null;
    $('login-error').hidden = !err;
    setText($('login-error'), err || '');
    $('login-status').hidden = !busy;
    setText($('login-status'), busy ? 'Signing in…' : '');
    $('login-submit').disabled = busy;
  }

  /** The crescent for someone in do-not-disturb or quiet hours (GET /v1/people `paused`), or null. */
  function pausedGlyph(nick, testid) {
    if (!features.enabled || !features.isPaused(nick)) return null;
    return h(
      'span',
      { class: 'paused-glyph', role: 'img', title: 'Notifications paused', 'aria-label': 'Notifications paused', dataset: { testid } },
      icon('moon', { size: 12 }),
    );
  }

  /** A 1:1 DM with someone paused: a short note above the composer. */
  function renderPausedNote(conv, showList) {
    const peer = conv && conv.type === 'dm' && showList && !isSelfName(conv.name) ? conv.name : null;
    const paused = Boolean(peer && features.enabled && features.isPaused(peer));
    $('paused-note').hidden = !paused;
    $('paused-note').dataset.nick = paused ? peer : '';
    setText($('paused-note-text'), paused ? `${personName(peer)} has paused notifications and may not see your message right away.` : '');
  }

  /** Sidebar flags for `c`, honoring its mute (core/notify-prefs.js). */
  function sideFlags(c) {
    return sidebarFlags(c, features.muteOf(c));
  }

  /** The sidebar's channels and direct-message rows, in default order (no custom sections). */
  function sidebarRows() {
    // Group DMs are channels on IRC but direct messages here.
    // Archived channels leave the sidebar (custom sections too); Browse lists them.
    const chans = channelList(state).filter((c) => !isGroupDmName(c.name) && !features.moderation.isArchived(c));
    const rows = [
      ...dmList(state).map((d) => ({ conv: d, sort: casefold(d.name) })),
      ...features.groupDmList().map((g) => {
        const info = features.groupDmInfo(g);
        return { conv: g, info, sort: casefold(info.label) };
      }),
    ].sort((a, b) => a.sort.localeCompare(b.sort));
    return { chans, rows };
  }

  /** Custom sections are usable: the sidecar answered GET /v1/sidebar/sections. */
  const sectionsOn = () => Boolean(features.enabled && features.sections.available);

  /**
   * The sidebar split into custom sections and the default lists
   * (core/sections.js). `mode` 'dms' (the DMs-only sidebar) lists every DM.
   */
  function sidebarLayout(mode = ui.sidebarMode) {
    const { chans, rows } = sidebarRows();
    return layoutSidebar({
      sections: sectionsOn() ? features.sections.list : [],
      chans,
      rows,
      labelOf: convLabel,
      isUnread: (c) => sideFlags(c).unread,
      activeKey: ui.view === 'conversation' ? state.activeKey : null,
      mode,
    });
  }

  /** Right-click on a sidebar row: the Move to section menu. */
  function rowMenu(conv) {
    return (e) => {
      if (!sectionsOn()) return;
      e.preventDefault();
      openMoveMenu(e.currentTarget, conv);
    };
  }

  function channelRow(c, active) {
    const isPrivate = c.modes.has('i');
    const flags = sideFlags(c);
    const unread = flags.unread;
    return h(
      'li',
      {},
      h(
        'button',
        {
          class: sideItemClass({ active: c.key === active, joined: c.joined, flags }),
          dataset: { testid: 'channel-item', channel: c.name, private: String(isPrivate), unread: String(unread), muted: String(flags.dim) },
          'aria-current': c.key === active ? 'page' : null,
          onclick: () => selectConversation(c.name),
          oncontextmenu: rowMenu(c),
        },
        h('span', { class: 'hash', 'aria-hidden': 'true' }, '#'),
        h('span', { class: 'name' }, c.name.replace(/^#/, '')),
        isPrivate ? h('span', { class: 'lock', dataset: { testid: 'channel-lock' }, title: 'Private' }, icon('lock', { size: 12 })) : null,
        draftPencil(c.key !== active && features.hasDraft(c)),
        mutedGlyph(flags),
        unreadBadge(c, flags),
      ),
    );
  }

  function groupDmRow(d, info, active) {
    const flags = sideFlags(d);
    const unread = flags.unread;
    return h(
      'li',
      {},
      h(
        'button',
        {
          class: sideItemClass({ base: 'side-item group-dm', active: d.key === active, joined: d.joined, flags }),
          dataset: { testid: 'group-dm-item', conv: d.key, unread: String(unread), muted: String(flags.dim) },
          'aria-current': d.key === active ? 'page' : null,
          title: info.named ? `${info.label}: ${info.people.join(', ')}` : info.label,
          onclick: () => selectConversation(d.name),
          oncontextmenu: rowMenu(d),
        },
        h('span', { class: 'group-count', dataset: { testid: 'group-dm-count' }, 'aria-label': `${info.count} people` }, String(info.count)),
        h('span', { class: 'name', dataset: { testid: 'group-dm-label' } }, info.label),
        draftPencil(d.key !== active && features.hasDraft(d)),
        mutedGlyph(flags),
        unreadBadge(d, flags),
      ),
    );
  }

  function dmRow(d, active) {
    const flags = sideFlags(d);
    const unread = flags.unread;
    const away = userAway(state, d.name);
    return h(
      'li',
      {},
      h(
        'button',
        {
          class: sideItemClass({ active: d.key === active, flags }),
          dataset: { testid: 'dm-item', nick: d.name, away: String(away), unread: String(unread), muted: String(flags.dim) },
          'aria-current': d.key === active ? 'page' : null,
          onclick: () => selectConversation(d.name),
          oncontextmenu: rowMenu(d),
        },
        h(
          'span',
          { class: 'dm-avatar-wrap' },
          avatarNode(profileView(), d.name, { where: 'dm', className: 'avatar-sm' }),
          h('span', { class: presenceClass(d.name), dataset: { testid: 'dm-presence' }, 'aria-label': userOffline(state, d.name) ? 'offline' : away ? 'away' : 'active' }),
        ),
        h('span', { class: 'name', title: personName(d.name) !== d.name ? `@${d.name}` : null }, personName(d.name)),
        pausedGlyph(d.name, 'dm-paused'),
        statusBadge(profileView(), d.name, { where: 'dm', customEmoji: emojiView(), now: Date.now() }),
        draftPencil(d.key !== active && features.hasDraft(d)),
        mutedGlyph(flags),
        unreadBadge(d, flags),
      ),
    );
  }

  /** One sidebar row for a layout item ({conv, info?}). */
  function sideRow(item, active) {
    if (item.info) return groupDmRow(item.conv, item.info, active);
    return item.conv.type === 'channel' ? channelRow(item.conv, active) : dmRow(item.conv, active);
  }

  function renderCustomSections(custom, active) {
    const box = $('custom-sections');
    clear(box);
    for (const { section, items, hidden } of custom) {
      const open = !section.collapsed;
      box.appendChild(
        h(
          'section',
          { class: 'side-section custom-section', dataset: { testid: 'custom-section', section: section.name, sectionId: section.id, collapsed: String(section.collapsed) } },
          h(
            'div',
            { class: 'section-head' },
            h(
              'button',
              {
                type: 'button',
                class: 'section-toggle',
                dataset: { testid: 'section-toggle' },
                'aria-expanded': String(open),
                title: open ? `Collapse ${section.name}` : `Expand ${section.name}`,
                onclick: () => features.sections.toggle(section.id),
              },
              icon(open ? 'chevronDown' : 'chevronRight', { size: 14 }),
              h('h2', {}, section.name),
              hidden ? h('span', { class: 'section-hidden', dataset: { testid: 'section-hidden-count' }, title: `${hidden} more` }, String(hidden)) : null,
            ),
            h('button', {
              type: 'button',
              class: 'icon-btn',
              dataset: { testid: 'section-menu-button' },
              title: `${section.name} options`,
              'aria-label': `${section.name} options`,
              'aria-haspopup': 'menu',
              onclick: (e) => openSectionMenu(e.currentTarget, section),
            }, icon('more', { size: 16 })),
          ),
          h('ul', { class: 'side-list', dataset: { testid: 'custom-section-list' } }, items.map((it) => sideRow(it, active))),
          open && !items.length
            ? h('p', { class: 'section-empty', dataset: { testid: 'section-empty' } }, 'Use "Move to section" on a conversation to add it here.')
            : null,
        ),
      );
    }
  }

  function renderSidebar() {
    const active = ui.view === 'conversation' ? state.activeKey : null;
    const layout = sidebarLayout();
    renderCustomSections(layout.custom, active);
    $('section-create').hidden = !sectionsOn();
    const chanList = $('channel-list');
    clear(chanList);
    for (const c of layout.chans) chanList.appendChild(channelRow(c, active));
    const dms = $('dm-list');
    clear(dms);
    for (const item of layout.rows) dms.appendChild(sideRow(item, active));
    renderSelfProfile();
    $('self-presence').className = state.self.away ? 'presence away' : 'presence';
    $('self-presence').dataset.away = String(state.self.away);
    setText($('self-status'), state.self.away ? state.self.awayMessage || 'Away' : '');
    setText($('away-toggle'), state.self.away ? 'Set yourself active' : 'Set yourself away');
    $('away-message').hidden = state.self.away;
  }

  function renderRail() {
    const on = features.enabled;
    $('rail-activity').hidden = !on;
    $('rail-later').hidden = !on;
    $('home-items').hidden = !on;
    const nDrafts = side().drafts.length;
    $('drafts-sent').classList.toggle('active', ui.view === 'drafts');
    $('drafts-sent').setAttribute('aria-current', ui.view === 'drafts' ? 'page' : 'false');
    $('drafts-count').hidden = !nDrafts;
    setText($('drafts-count'), nDrafts ? String(nDrafts) : '');
    for (const [id, view] of [['nav-unreads', 'unreads'], ['nav-threads', 'threads']]) {
      $(id).classList.toggle('active', ui.view === view);
      $(id).setAttribute('aria-current', ui.view === view ? 'page' : 'false');
    }
    // Unread conversations, as the sidebar shows them (mutes applied).
    let nUnread = 0;
    for (const c of state.conversations.values()) if (sideFlags(c).unread) nUnread += 1;
    $('nav-unreads').classList.toggle('unread', nUnread > 0);
    $('unreads-count').hidden = !nUnread;
    setText($('unreads-count'), nUnread ? String(nUnread) : '');
    $('threads-dot').hidden = !features.triage.store.threads.items.some((it) => features.triage.isUnread(it));
    $('topbar').hidden = !on;
    $('header-search').hidden = !on;
    $('view-search').hidden = !on;
    $('drawer-search').hidden = !on;
    const homeView = ['conversation', 'drafts', 'unreads', 'threads'].includes(ui.view);
    $('rail-home').classList.toggle('active', homeView && ui.sidebarMode === 'home');
    $('rail-dms').classList.toggle('active', ui.view === 'conversation' && ui.sidebarMode === 'dms');
    $('rail-activity').classList.toggle('active', ui.view === 'activity');
    $('rail-later').classList.toggle('active', ui.view === 'later');
    const nDue = remindersOn() ? reminders.dueCount : 0;
    const laterBadge = $('later-badge');
    laterBadge.hidden = !(nDue > 0);
    setText(laterBadge, nDue > 99 ? '99+' : String(nDue));
    laterBadge.dataset.count = String(nDue);
    $('rail-later').title = nDue ? `Later: ${nDue} reminder${nDue === 1 ? '' : 's'} due` : 'Later';
    const n = side().activityUnread;
    const badge = $('activity-badge');
    badge.hidden = !(n > 0);
    setText(badge, n > 99 ? '99+' : String(n));
    badge.dataset.count = String(n);
    const notice = $('api-notice');
    notice.hidden = !(features.enabled && side().status === 'down');
    setText(notice, NOTICES.down);
    renderBottomNav($('bottom-nav'), {
      items: bottomNavItems({ featuresOn: features.enabled }),
      active: navTab({ view: ui.view, mode: ui.sidebarMode }),
      activityCount: n,
      laterCount: nDue,
      onSelect: selectTab,
    });
  }

  // ---------------------------------------------------------------- calls
  const isSelfDm = (conv) => Boolean(conv && state.self.nick && casefold(conv.name) === casefold(state.self.nick));
  let callAreaRendered = null;
  let callTick = null;

  function openCallPeer(peer) {
    if (!peer || !client.openDm(peer)) return;
    showConversation('list');
  }

  /** The ringing banner and the call bar, above everything else. */
  function renderCalls() {
    const area = $('call-area');
    const view = calls && state.registeredOnce ? calls.view() : null;
    ringer.set(Boolean(view && view.incoming.length && !view.current));
    const sig = callAreaSig(view, personName);
    if (sig !== callAreaRendered) {
      callAreaRendered = sig;
      renderCallArea(area, view, {
        name: personName,
        onAnswer: (id) => calls.answer(id),
        onDecline: (id) => calls.decline(id),
        onHangUp: () => calls.hangUp(),
        onMute: () => calls.toggleMute(),
        onOpen: openCallPeer,
      });
      const title = tabTitle();
      if (document.title !== title) document.title = title;
    }
    // The timer and notices age: look again in a second while there is something to show.
    if (view && (view.current || view.notice) && callTick === null) {
      callTick = setTimeout(() => {
        callTick = null;
        renderCalls();
      }, 1000);
    }
  }

  /** A message's call line (ui/calls-ui.js), or null. */
  function callLineFor(msg) {
    return calls && calls.available ? callLineNode(msg, calls, { onAnswer: (id) => calls.answer(id) }) : null;
  }

  function renderHeader(conv) {
    const isChan = conv?.type === 'channel';
    const group = isGroup(conv);
    const info = group ? features.groupDmInfo(conv) : null;
    // A 1:1 DM shows the peer's display name when set; otherwise exactly the title.
    setText($('conversation-title'), conv ? (conv.type === 'dm' && !group ? personName(features.title(conv)) : features.title(conv)) : '');
    $('conversation-title').title = info ? info.people.join(', ') : conv && conv.type === 'dm' && personName(conv.name) !== conv.name ? `@${conv.name}` : '';
    $('lock-icon').hidden = !(isChan && !group && conv.modes.has('i'));
    const topicEl = $('conversation-topic');
    const editable = isChan && !group && canEditTopic(state, conv);
    let topicText = '';
    if (group) topicText = `Group message · ${info.count} people${info.named ? `: ${info.people.join(', ')}` : ''}`;
    else if (isChan) topicText = conv.topic || (editable ? 'Add a topic' : '');
    else if (conv) topicText = userAway(state, conv.name) ? `Away: ${state.users.get(casefold(conv.name))?.awayMessage || ''}` : 'Direct message';
    setText(topicEl, topicText);
    topicEl.classList.toggle('editable', editable);
    topicEl.disabled = !editable;
    topicEl.title = editable ? 'Edit topic' : topicText;
    // Calls: 1:1 DMs with another account, when the sidecar has [calls].
    const callable = Boolean(calls && calls.available && conv && conv.type === 'dm' && !group && !isSelfDm(conv));
    $('call-button').hidden = !callable;
    $('call-button').disabled = Boolean(calls?.view().current);
    $('invite-button').hidden = !(isChan && conv.joined);
    setText($('invite-button'), group ? 'Add people' : 'Invite');
    $('rename-button').hidden = !(group && conv.joined && features.enabled);
    $('leave-channel').hidden = !conv;
    const mute = conv ? features.muteOf(conv) : null;
    $('mute-button').hidden = !(conv && features.enabled);
    $('notify-button').hidden = !(conv && features.enabled);
    const lv = conv ? features.notifyLevelOf(conv) : null;
    $('notify-button').dataset.level = lv?.override || '';
    setText($('mute-button'), mute?.muted ? 'Unmute' : 'Mute');
    $('mute-button').setAttribute('aria-pressed', String(Boolean(mute?.muted)));
    setText($('leave-channel'), isChan ? 'Leave' : 'Close');
    $('member-count').hidden = !conv;
    $('header-more').hidden = !conv;
    const members = memberList(state, conv);
    setText($('member-count-n'), String(members.length));
    $('member-count').setAttribute('aria-expanded', String(ui.membersOpen));
    const noun = members.length === 1 ? 'member' : 'members';
    setText($('member-count-label'), ` ${noun}`);
    $('member-count').title = `${members.length} ${noun}`;
    // The sidecar's channel description: one line under the header; a click opens settings.
    const desc = isModeratable(conv) ? features.moderation.description(conv) : '';
    const descEl = $('channel-description');
    descEl.hidden = !desc;
    setText(descEl, desc ? desc.replace(/\s*\n\s*/g, ' · ') : '');
    descEl.title = desc;
    const tabs = $('conv-tabs');
    tabs.hidden = !(conv && features.enabled);
    const tab = currentTab(conv);
    for (const b of tabs.querySelectorAll('.conv-tab')) {
      const on = b.dataset.tab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    }
  }

  function currentTab(conv) {
    return conv && ui.tabKey === conv.key ? ui.tab : 'messages';
  }

  function renderMembers(conv, threadShown) {
    const panel = $('member-panel');
    panel.hidden = !(conv && ui.membersOpen && !threadShown && ui.view === 'conversation' && convVisible());
    // Offline members come from the sidecar while the panel shows a channel.
    features.moderation.watch(panel.hidden ? null : conv.name);
    if (panel.hidden) return;
    const ul = $('member-list');
    clear(ul);
    const selfKey = state.self.nick ? casefold(state.self.nick) : null;
    const mod = features.moderation;
    const canMod = mod.canModerate(conv);
    let offlineHead = false;
    // Connected members first (ops, then by name), then members who are not connected.
    for (const m of mod.rows(conv)) {
      const isSelfMember = casefold(m.nick) === selfKey;
      if (m.offline && !offlineHead) {
        offlineHead = true;
        ul.appendChild(h('li', { class: 'member-section', dataset: { testid: 'member-offline-head' } }, 'Not connected'));
      }
      const presence = m.offline ? 'presence offline' : m.away ? 'presence away' : 'presence';
      ul.appendChild(
        h(
          'li',
          { class: m.offline ? 'member-row offline' : 'member-row' },
          // The avatar opens the profile card; the row itself still opens a DM.
          avatarNode(profileView(), m.nick, {
            where: 'member',
            className: 'avatar-sm member-avatar',
            onOpen: (anchor) => openProfileCard(m.nick, anchor),
          }),
          h(
            'button',
            {
              class: 'member',
              dataset: { testid: 'member-item', nick: m.nick, away: String(m.away), op: String(m.op), offline: String(Boolean(m.offline)) },
              title: isSelfMember ? 'You' : m.offline ? `${m.nick} is not connected. Message ${m.nick}` : `Message ${m.nick}`,
              onclick: () => {
                if (isSelfMember) return;
                client.openDm(m.nick);
                if (NARROW.matches) ui.membersOpen = false;
                composer.focus();
              },
            },
            h('span', { class: presence, dataset: { testid: 'member-presence' } }),
            h('span', { class: 'member-name', title: personName(m.nick) !== m.nick ? `@${m.nick}` : null }, personName(m.nick), isSelfMember ? ' (you)' : ''),
            pausedGlyph(m.nick, 'member-paused'),
            statusBadge(profileView(), m.nick, { where: 'member', customEmoji: emojiView(), now: Date.now() }),
            m.away && m.awayMessage ? h('span', { class: 'away-text' }, m.awayMessage) : null,
            m.op ? h('span', { class: 'badge', title: 'Channel operator' }, 'op') : null,
          ),
          canMod && !isSelfMember
            ? h('button', {
                type: 'button',
                class: 'icon-btn member-menu',
                title: `Moderate ${m.nick}`,
                'aria-label': `Moderate ${m.nick}`,
                'aria-haspopup': 'menu',
                dataset: { testid: 'member-menu', nick: m.nick },
                onclick: (e) => openModerateMenu(e.currentTarget, conv, m.nick),
              }, icon('more', { size: 16 }))
            : null,
        ),
      );
    }
  }

  function historyTop(conv) {
    if (!conv || conv.contextView) return null;
    if (conv.type === 'dm' && !conv.log.apiLoaded) return null;
    if (conv.log.loadingOlder) return h('div', { class: 'history-top', dataset: { testid: 'history-loading' } }, 'Loading older messages…');
    if (features.canLoadOlder(conv.name)) {
      return h(
        'div',
        { class: 'history-top' },
        h('button', { class: 'btn btn-small', dataset: { testid: 'load-older' }, onclick: () => features.loadOlder(conv.name) }, 'Load older messages'),
      );
    }
    if (conv.log.reachedStart) {
      const what = conv.type === 'dm' ? `your conversation with ${conv.name}` : features.title(conv);
      return h('div', { class: 'history-top', dataset: { testid: 'history-start' } }, `This is the beginning of ${what}.`);
    }
    return null;
  }

  function highlightFor(conv, where) {
    const hl = side().highlight;
    return hl && conv && hl.key === conv.key && hl.where === where ? hl : null;
  }

  function editorFor(conv, where) {
    const e = ui.editing;
    return e && conv && e.key === conv.key && e.where === where ? e.id : null;
  }

  function renderUploads(conv) {
    const ul = $('uploads');
    const items = conv ? side().uploads.filter((u) => u.key === conv.key) : [];
    ul.replaceChildren(
      ...items.map((u) =>
        h(
          'li',
          { class: `upload ${u.status}`, role: u.status === 'error' ? 'alert' : 'status', dataset: { testid: 'upload-item', status: u.status } },
          icon(u.status === 'error' ? 'close' : 'attach', { size: 14 }),
          h('span', { class: 'upload-text' }, u.status === 'error' ? u.error : `Uploading ${u.name}…`),
          u.status === 'error'
            ? h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Dismiss', dataset: { testid: 'upload-dismiss' }, onclick: () => features.dismissUpload(u.id) }, icon('close', { size: 14 }))
            : null,
        ),
      ),
    );
  }

  function renderTabPane(conv, tab) {
    const filesPane = $('files-pane');
    const pinsPane = $('pins-pane');
    filesPane.hidden = tab !== 'files';
    pinsPane.hidden = tab !== 'pins';
    if (tab === 'messages') {
      ui.paneSig = null;
      return;
    }
    const which = tab === 'files' ? side().files : side().pins;
    const data = which.key === conv.key ? which : { items: [], loading: true, error: null, loaded: false };
    const archived = archivedConv(conv);
    const sig = `${tab}|${conv.key}|${data.items.map((x) => x.id || x.message?.msgid).join(',')}|${data.loading}|${data.error}|${data.loaded}|${archived}`;
    if (sig === ui.paneSig) return;
    ui.paneSig = sig;
    if (tab === 'files') {
      renderFiles(filesPane, data, {
        now: Date.now(),
        selfAccount: state.self.account,
        onDownload: downloadFile,
        // An archived channel refuses file deletes.
        onDelete: archived
          ? null
          : async (f) => {
              if (await confirmDialog(`Delete "${f.name}"? It is removed for everyone.`)) features.deleteFile(f);
            },
      });
    } else {
      renderPins(pinsPane, data, {
        now: Date.now(),
        onJump: (p) => jump(convLabel(conv), p.message.msgid),
        onUnpin: archived ? null : (p) => features.setPinned(conv.name, p.message, false),
      });
    }
  }

  function renderConversation(conv) {
    $('empty-state').hidden = Boolean(conv);
    const tab = currentTab(conv);
    const showList = Boolean(conv) && tab === 'messages';
    const archived = archivedConv(conv);
    list.hidden = !showList;
    // An archived channel is read-only: no composer, a banner instead.
    $('composer').hidden = Boolean(conv) && (tab !== 'messages' || archived);
    $('archived-banner').hidden = !(showList && archived);
    setText($('archived-text'), MODERATION_TEXT.archivedBanner);
    $('archived-unarchive').hidden = !(archived && features.moderation.canModerate(conv) && features.moderation.canArchive());
    if (archived) $('composer-error').hidden = true;
    $('uploads').hidden = !showList;
    $('composer-attach').hidden = !features.enabled;
    composer.setEnabled(Boolean(conv) && client.isReady());
    composer.setScheduleAvailable(Boolean(conv) && scheduleOn());
    composer.setPlaceholder(conv ? `Message ${features.title(conv)}` : 'Message');
    $('context-bar').hidden = !(showList && conv.contextView);
    renderPausedNote(conv, showList);
    renderUploads(conv);
    if (!conv) {
      renderTabPane(null, 'messages');
      ui.renderedKey = null;
      ui.renderedSig = null;
      return;
    }
    renderTabPane(conv, tab);
    if (!showList) {
      ui.renderedSig = null;
      return;
    }
    const canOlder = features.canLoadOlder(conv.name);
    const hl = highlightFor(conv, 'main');
    const editingId = editorFor(conv, 'main');
    const ctx = conv.contextView;
    const sig = [
      conv.key, conv.log.rev, state.self.nick, conv.log.loadingOlder, canOlder, hl?.seq, editingId,
      JSON.stringify(conv.divider), side().blobRev, features.threadsOn(), ctx?.anchor, ui.toolsFor, side().status,
      client.isReady(), features.title(conv), customEmoji?.rev, groupsSig(), state.self.account, archived,
      features.moderation.canModerate(conv), side().profilesRev, side().previewsRev, callsRev,
    ].join('|');
    if (sig === ui.renderedSig) return;
    const same = ui.renderedKey === conv.key;
    const prevHeight = list.scrollHeight;
    const prevTop = list.scrollTop;
    const atBottom = prevHeight - prevTop - list.clientHeight < 48;
    const prevFirst = list.querySelector('[data-testid="message"]')?.dataset.id || null;
    const editorFocused = Boolean(ui.editor && ui.editor.contains(document.activeElement));

    const items = ctx
      ? ctx.msgids.map((id) => conv.log.byMsgid.get(id)).filter((m) => m && !m.replyTo)
      : features.timeline(conv);
    const dividerId = ctx ? null : dividerBefore(items, conv.divider, state.self.nick);
    renderMessages(list, items, {
      selfNick: state.self.nick,
      selfAccount: state.self.account,
      isChannel: conv.type === 'channel',
      groups: features.groupIndex(),
      keywords: features.keywords(),
      now: Date.now(),
      top: historyTop(conv),
      dividerId,
      highlightMsgid: hl?.msgid || null,
      toolsOn: features.threadsOn() && client.isReady(),
      threadsOn: features.threadsOn(),
      actions: msgActions(conv, 'main'),
      editingId,
      editor: editingId ? ui.editor : null,
      toolsFor: ui.toolsFor,
      customEmoji: emojiView(),
      convTitle: (l) => features.title(l),
      quotesLive: features.isOk(),
      previewsOn: features.previewsShown(),
      readOnly: archived,
      profiles: msgProfiles(),
      callLine: callLineFor,
    });
    if ((editorFocused || ui.focusEditor) && editingId && ui.editorInput) {
      ui.focusEditor = false;
      ui.editorInput.focus();
      ui.editorInput.setSelectionRange(ui.editorInput.value.length, ui.editorInput.value.length);
    }

    const first = list.querySelector('[data-testid="message"]')?.dataset.id || null;
    if (hl && hl.seq !== ui.scrolledHighlight) {
      const el = list.querySelector(`[data-msgid="${CSS.escape(hl.msgid)}"]`);
      if (el) {
        el.scrollIntoView({ block: 'center' });
        ui.scrolledHighlight = hl.seq;
      }
    } else if (!same) {
      const divider = list.querySelector('[data-testid="new-messages-divider"]');
      if (divider) divider.scrollIntoView({ block: 'center' });
      else list.scrollTop = list.scrollHeight;
    } else if (prevFirst && first !== prevFirst && !ctx) {
      // Older messages were prepended: keep the same messages in view.
      list.scrollTop = prevTop + (list.scrollHeight - prevHeight);
    } else if (atBottom) {
      list.scrollTop = list.scrollHeight;
    } else {
      list.scrollTop = prevTop;
    }
    ui.renderedKey = conv.key;
    ui.renderedSig = sig;

    // If the history does not fill the view, keep paging back.
    if (!ctx && canOlder && !conv.log.loadingOlder && list.scrollHeight <= list.clientHeight + 8) {
      features.loadOlder(conv.name);
    }
  }

  function renderThread(conv) {
    const t = side().thread;
    const show = Boolean(t && conv && t.key === conv.key && ui.view === 'conversation' && convVisible());
    const panel = $('thread-panel');
    panel.hidden = !show;
    app.classList.toggle('thread-open', show);
    const typingRoot = show ? `${t.key}|${t.root}` : null;
    if (typingRoot !== threadTypingRoot) {
      // Thread closed or switched: tell the old thread we stopped typing.
      threadTypingRoot = typingRoot;
      threadTyping.stop();
    }
    setText($('thread-typing'), show ? typingText(typersFor(state.typing, conv.key, t.root, Date.now())) : '');
    if (!show) {
      ui.threadSig = null;
      return false;
    }
    setText($('thread-conv'), features.title(conv));
    // Follow / Unfollow (sidecar PUT / DELETE /v1/threads/{root}/follow).
    const followBtn = $('thread-follow');
    const following = features.isFollowing(conv, t.root);
    followBtn.hidden = !features.isOk();
    setText(followBtn, following ? 'Unfollow' : 'Follow');
    followBtn.setAttribute('aria-pressed', String(following));
    followBtn.dataset.following = String(following);
    followBtn.title = following ? 'Stop getting notified about replies' : 'Get notified about new replies';
    const tlist = $('thread-list');
    const root = conv.log.byMsgid.get(t.root) || null;
    const replies = threadItems(conv.log, t.root);
    const hl = highlightFor(conv, 'thread');
    const editingId = editorFor(conv, 'thread');
    const archived = archivedConv(conv);
    const sig = [
      t.root, conv.log.rev, t.loading, t.error, hl?.seq, editingId, side().blobRev, ui.toolsFor, state.self.nick,
      client.isReady(), side().status, customEmoji?.rev, groupsSig(), state.self.account, archived,
      features.moderation.canModerate(conv), side().profilesRev, side().previewsRev,
    ].join('|');
    $('thread-composer').hidden = archived;
    if (archived) $('thread-composer-error').hidden = true;
    threadComposer.setEnabled(client.isReady() && Boolean(root) && !root.deleted && !archived);
    renderThreadBroadcast(conv, t, Boolean(root) && !root.deleted && !archived);
    threadComposer.setScheduleAvailable(Boolean(root) && !root.deleted && scheduleOn() && !archived);
    if (sig === ui.threadSig) return true;
    const wasThread = ui.threadSig && ui.threadSig.startsWith(`${t.root}|`);
    ui.threadSig = sig;
    const atBottom = tlist.scrollHeight - tlist.scrollTop - tlist.clientHeight < 48;
    const prevTop = tlist.scrollTop;
    const editorFocused = Boolean(ui.editor && ui.editor.contains(document.activeElement));
    let top = null;
    if (t.error) top = h('p', { class: 'list-status error', role: 'alert', dataset: { testid: 'thread-error' } }, t.error);
    else if (t.loading && !root) top = h('p', { class: 'list-status muted', dataset: { testid: 'thread-loading' } }, 'Loading thread…');
    const items = root ? [root, ...replies] : replies;
    renderMessages(tlist, items, {
      selfNick: state.self.nick,
      selfAccount: state.self.account,
      isChannel: conv.type === 'channel',
      groups: features.groupIndex(),
      keywords: features.keywords(),
      now: Date.now(),
      top,
      highlightMsgid: hl?.msgid || null,
      toolsOn: client.isReady() && features.isOk(),
      threadsOn: true,
      inThread: true,
      actions: msgActions(conv, 'thread'),
      editingId,
      editor: editingId ? ui.editor : null,
      toolsFor: ui.toolsFor,
      customEmoji: emojiView(),
      convTitle: (l) => features.title(l),
      quotesLive: features.isOk(),
      previewsOn: features.previewsShown(),
      readOnly: archived,
      profiles: msgProfiles(),
    });
    if (root) {
      const rootEl = tlist.querySelector(`[data-msgid="${CSS.escape(root.msgid)}"]`);
      const n = replies.length;
      rootEl?.after(
        h('div', { class: 'thread-sep', role: 'separator', dataset: { testid: 'thread-reply-count', count: String(n) } }, h('span', {}, `${n} ${n === 1 ? 'reply' : 'replies'}`)),
      );
    }
    if ((editorFocused || ui.focusEditor) && editingId && ui.editorInput) {
      ui.focusEditor = false;
      ui.editorInput.focus();
    }
    if (hl && hl.seq !== ui.scrolledThreadHighlight) {
      const el = tlist.querySelector(`[data-msgid="${CSS.escape(hl.msgid)}"]`);
      if (el) {
        el.scrollIntoView({ block: 'center' });
        ui.scrolledThreadHighlight = hl.seq;
      }
    } else if (!wasThread || atBottom) {
      tlist.scrollTop = tlist.scrollHeight;
    } else {
      tlist.scrollTop = prevTop;
    }
    if (ui.focusThread) {
      ui.focusThread = false;
      threadComposer.focus();
    }
    return true;
  }

  function renderView() {
    const showView = ui.view !== 'conversation';
    $('conversation').hidden = showView;
    $('view-pane').hidden = !showView;
    if (!showView) {
      ui.viewSig = null;
      return;
    }
    const titles = {
      activity: 'Activity',
      later: 'Later',
      drafts: 'Drafts & sent',
      unreads: NARROW.matches ? 'Catch up' : 'Unreads',
      threads: 'Threads',
      search: 'Search',
    };
    // Group DM labels arrive (or get renamed) after the list: redraw then too.
    const convTitle = (label) => features.title(label);
    const labels = [...side().groupDms.values()].map((g) => `${g.conv}=${g.display_name || ''}`).join(',');
    setText($('view-title'), titles[ui.view]);
    $('view-pane').dataset.view = ui.view;
    const body = $('view-body');
    const now = Date.now();
    if (ui.view === 'activity') {
      const a = side().activity;
      const sig = `a|${labels}|${a.items.map((i) => `${i.id}:${i.read}`).join(',')}|${a.loading}|${a.error}|${a.hasMore}|${a.loaded}`;
      if (sig === ui.viewSig) return;
      ui.viewSig = sig;
      renderActivity(body, a, {
        now,
        title: convTitle,
        onJump: (it) => jump(it.conv, it.msgid),
        onMore: () => features.loadActivity({ more: true }),
      });
    } else if (ui.view === 'later') {
      const s = side().saves;
      const remRev = reminders && features.enabled ? `${reminders.rev}:${reminders.available}:${Math.floor(now / 60_000)}` : '-';
      const sig = `l|${labels}|${s.items.map((i) => `${i.id}:${i.done}`).join(',')}|${s.loading}|${s.error}|${s.hasMore}|${s.loaded}|${remRev}`;
      if (sig === ui.viewSig) return;
      ui.viewSig = sig;
      renderSaves(body, s, {
        now,
        title: convTitle,
        reminders: reminders && features.enabled
          ? renderReminders(reminders, {
              now,
              title: convTitle,
              onNew: newReminder,
              onOpen: openReminder,
              onComplete: (it) => reminderAct(reminders.complete(it.id)),
              onReschedule: rescheduleReminder,
              onDelete: async (it) => {
                if (await confirmDialog('Delete this reminder?', 'Delete')) reminderAct(reminders.remove(it.id));
              },
            })
          : null,
        onJump: (it) => jump(it.conv, it.message.msgid),
        onDone: (it, done) => features.setSaveDone(it, done),
        onRemove: (it) => features.removeSave(it),
        onMore: () => features.loadSaves({ more: true }),
      });
    } else if (ui.view === 'drafts') {
      const drafts = features.draftList();
      const s = side().sent;
      const sig = [
        'd', labels, ui.draftsTab, side().draftsRev, drafts.map((d) => `${d.key}:${d.ts}`).join(','),
        s.items.map((i) => i.id).join(','), s.loading, s.error, s.hasMore, s.loaded,
        scheduled ? scheduled.rev : 0,
      ].join('|');
      if (sig === ui.viewSig) return;
      ui.viewSig = sig;
      renderDraftsSent(body, { tab: ui.draftsTab, drafts, sent: s, scheduled }, {
        now,
        title: convTitle,
        onTab: (tab) => {
          ui.draftsTab = tab;
          if (tab === 'sent') features.loadSent();
          if (tab === 'scheduled') scheduled?.refresh().catch(() => {});
          schedule();
        },
        onOpen: openDraftItem,
        onDelete: (d) => features.deleteDraft(d),
        onJump: (it) => jump(it.conv, it.message.msgid),
        onMore: () => features.loadSent({ more: true }),
        onScheduledEdit: editScheduled,
        onScheduledSendNow: sendScheduledNow,
        onScheduledCancel: cancelScheduled,
        onScheduledRemove: removeScheduled,
      });
    } else if (ui.view === 'unreads' || ui.view === 'threads') {
      renderTriage(body, labels);
    } else {
      const s = side().search;
      const sig = `s|${labels}|${s.query}|${s.results.length}|${s.loading}|${s.error}|${s.hasMore}`;
      if (sig === ui.viewSig) return;
      ui.viewSig = sig;
      renderSearch(body, s, {
        now,
        title: convTitle,
        terms: highlightTerms(s.query),
        onJump: (r) => jump(r.conv, r.message.msgid),
        onMore: () => features.search(null, { more: true }),
      });
    }
  }

  /** Unreads (Catch Up on narrow screens) and Threads. Focus and scroll survive redraws. */
  function renderTriage(body, labels) {
    const triage = features.triage;
    const mutes = [...side().mutes.keys()].join(',');
    const narrow = NARROW.matches;
    const sig = [
      ui.view, labels, triage.rev, narrow, mutes, groupsSig(), customEmoji?.rev, side().blobRev, state.self.nick, side().profilesRev, side().previewsRev,
      features.moderation.archivedChannels().map((a) => a.name).join(','),
    ].join('|');
    if (sig === ui.viewSig) return;
    ui.viewSig = sig;
    const active = document.activeElement;
    const keep = active && body.contains(active) && active.tagName === 'TEXTAREA'
      ? { el: active, start: active.selectionStart, end: active.selectionEnd }
      : null;
    const top = body.scrollTop;
    const title = (label) => features.title(label);
    if (ui.view === 'unreads') {
      const groups = triage.groups();
      renderUnreads(body, {
        u: triage.store.unreads,
        groups,
        totals: triage.totals(),
        catchup: narrow ? triage.catchup() : null,
        isCollapsed: (key) => triage.isCollapsed(key),
      }, {
        title,
        renderMsgs: triageMessages,
        onMarkRead: (g) => (narrow ? triage.catchupMarkRead() : triage.markRead(g.key)),
        onToggle: (g) => triage.toggleCollapsed(g.key),
        onJump: openUnreadsGroup,
        onMarkAll: () => triage.markAllRead(),
        onNext: () => triage.catchupNext(),
        onRestart: () => triage.catchupRestart(),
      });
    } else {
      renderThreads(body, triage.store.threads, {
        title,
        isUnread: (it) => triage.isUnread(it),
        renderMsgs: triageMessages,
        replyBox: threadReplyBox,
        onOpen: openThreadItem,
        onMore: () => triage.loadMoreThreads(),
        onFollow: (it) => features.setFollowing(it.conv, it.rootId, it.following === false),
      });
    }
    body.scrollTop = top;
    if (keep && keep.el.isConnected && document.activeElement !== keep.el) {
      keep.el.focus();
      try {
        keep.el.setSelectionRange(keep.start, keep.end);
      } catch {
        // not a text control any more
      }
    }
  }

  function renderInvites() {
    const box = $('invites');
    clear(box);
    for (const inv of state.invites) {
      box.appendChild(
        h(
          'div',
          { class: 'invite', dataset: { testid: 'invite-notice', channel: inv.channel } },
          h('span', { class: 'invite-text' }, `${inv.from || 'Someone'} invited you to ${features.title(inv.channel)}`),
          h('button', { class: 'btn btn-small btn-primary', dataset: { testid: 'invite-accept' }, onclick: () => client.acceptInvite(inv.id) }, 'Join'),
          h('button', { class: 'btn btn-small', dataset: { testid: 'invite-dismiss' }, onclick: () => client.dismissInvite(inv.id) }, 'Dismiss'),
        ),
      );
    }
  }

  function renderStatus() {
    const bar = $('status-bar');
    const banner = connectionBanner({
      online: navigator.onLine !== false,
      status: state.connection.status,
      retryInMs: state.connection.retryInMs,
    });
    bar.hidden = !banner;
    bar.dataset.kind = banner ? banner.kind : '';
    setText(bar, banner ? banner.text : '');
  }

  /** On a phone the conversation shows only once its sheet is open. */
  function convVisible() {
    return !NARROW.matches || (ui.convOpen && Boolean(state.activeKey));
  }

  function currentStack() {
    return sheetStack({
      narrow: NARROW.matches,
      signedIn: state.registeredOnce,
      view: ui.view,
      convOpen: ui.convOpen && Boolean(activeConversation(state)),
      convFrom: ui.convFrom,
      searchFrom: ui.searchFrom,
      threadOpen: Boolean(side().thread && side().thread.key === state.activeKey),
      membersOpen: ui.membersOpen,
    });
  }

  /** Classes the CSS uses to lay out the narrow shell, plus browser-back sync. */
  function renderShell(conv) {
    const narrow = NARROW.matches;
    ui.stack = currentStack();
    const top = ui.stack[ui.stack.length - 1] || null;
    // A just-joined channel has no conversation until the server answers:
    // keep the list up until it exists, then slide the sheet in.
    const open = ui.convOpen && Boolean(conv);
    app.classList.toggle('is-narrow', narrow);
    app.classList.toggle('m-list', narrow && ui.view === 'conversation' && !open);
    app.classList.toggle('m-top', narrow && !top);
    app.dataset.sheet = top || '';
    $('bottom-nav').hidden = !(narrow && !top);
    if (narrow) historySync.sync(ui.stack.length);
  }

  function renderToasts() {
    const box = $('toasts');
    clear(box);
    for (const t of state.toasts) {
      if (!ui.toastTimers.has(t.id)) {
        ui.toastTimers.set(t.id, setTimeout(() => {
          ui.toastTimers.delete(t.id);
          client.dismissToast(t.id);
        }, 8000));
      }
      box.appendChild(
        h(
          'div',
          { class: `toast ${t.level}`, role: t.level === 'error' ? 'alert' : 'status', dataset: { testid: 'toast', level: t.level } },
          h('span', { class: 'toast-text' }, t.text),
          h('button', { class: 'icon-btn', 'aria-label': 'Dismiss', onclick: () => client.dismissToast(t.id) }, icon('close', { size: 14 })),
        ),
      );
    }
  }

  function renderDirectory() {
    if (!browseDialog.open) return;
    const filter = casefold($('browse-filter').value.trim());
    const ul = $('browse-list');
    clear(ul);
    // Archived channels are listed apart, never also as an ordinary row.
    const sections = browseSections(state.directory.items, features.moderation.archivedChannels());
    const items = sections.active.filter(
      (i) => !filter || casefold(i.channel).includes(filter) || casefold(i.topic).includes(filter),
    );
    const archivedItems = sections.archived.filter((a) => !filter || casefold(a.name).includes(filter));
    renderBrowseArchived(archivedItems);
    setText(
      $('browse-status'),
      state.directory.loading ? 'Loading channels…' : items.length ? `${items.length} channel${items.length === 1 ? '' : 's'}` : archivedItems.length ? 'No active channels found.' : 'No channels found.',
    );
    for (const item of items) {
      const conv = state.conversations.get(casefold(item.channel));
      const joined = Boolean(conv && conv.joined);
      ul.appendChild(
        h(
          'li',
          { class: 'browse-item', dataset: { testid: 'browse-item', channel: item.channel } },
          h(
            'div',
            { class: 'browse-info' },
            h('div', { class: 'browse-name' }, item.channel, h('span', { class: 'muted' }, ` · ${item.users} member${item.users === 1 ? '' : 's'}`)),
            item.topic ? h('div', { class: 'browse-topic' }, item.topic) : null,
          ),
          h(
            'button',
            {
              type: 'button',
              class: joined ? 'btn btn-small' : 'btn btn-small btn-primary',
              dataset: { testid: 'browse-join' },
              onclick: () => {
                client.join(item.channel, { focus: true });
                browseDialog.close();
                showConversation('list');
              },
            },
            joined ? 'View' : 'Join',
          ),
        ),
      );
    }
  }

  /** Browse: the Archived section; a row opens the channel (read-only). */
  function renderBrowseArchived(archived) {
    $('browse-archived').hidden = !archived.length;
    $('browse-archived-list').replaceChildren(
      ...archived.map((a) =>
        h(
          'li',
          { class: 'browse-item archived', dataset: { testid: 'browse-archived-item', channel: a.name } },
          h(
            'button',
            {
              type: 'button',
              class: 'browse-open linkish',
              dataset: { testid: 'browse-archived-open' },
              onclick: () => {
                if (a.joined) client.setActive(a.name);
                else client.join(a.name, { focus: true });
                browseDialog.close();
                ui.tab = 'messages';
                showConversation('list');
              },
            },
            h('span', { class: 'browse-name' }, a.name),
            h('span', { class: 'muted' }, ' · archived'),
          ),
        ),
      ),
    );
  }

  /**
   * Put each conversation's draft into the composers: on switching
   * conversation or thread, and when drafts change from outside the
   * composer (the sidecar copy merged in, or deleted from Drafts & sent).
   */
  function restoreDrafts(conv) {
    const rev = side().draftsRev;
    const changed = rev !== ui.draftsRev;
    ui.draftsRev = rev;
    const key = conv ? conv.key : null;
    if (key !== ui.draftKey) {
      ui.draftKey = key;
      composer.setValue(conv ? features.draft(conv) : '');
    } else if (conv && changed && composer.value() !== features.draft(conv)) {
      composer.setValue(features.draft(conv));
    }
    const t = side().thread;
    const tconv = t ? state.conversations.get(t.key) : null;
    const tkey = t && tconv ? `${t.key}\u001f${t.root}` : null;
    if (tkey !== ui.threadDraftKey) {
      ui.threadDraftKey = tkey;
      threadComposer.setValue(tkey ? features.draft(tconv, t.root) : '');
    } else if (tkey && changed && threadComposer.value() !== features.draft(tconv, t.root)) {
      threadComposer.setValue(features.draft(tconv, t.root));
    }
  }

  let lastActiveKey = null;
  function render() {
    const signedIn = state.registeredOnce;
    $('login').hidden = signedIn;
    app.hidden = !signedIn;
    if (!signedIn) {
      // Signed out by any path: drop custom emoji and revoke their blob URLs.
      if (customEmoji && (customEmoji.loaded || customEmoji.size)) customEmoji.reset();
      // Never show one account's scheduled messages to the next sign-in.
      if (scheduled && (scheduled.loaded || scheduled.loading)) scheduled.reset();
      if (scheduleDialog.isOpen()) $('schedule-dialog').close();
      if (reminders && (reminders.loaded || reminders.loading)) reminders.reset();
      if (remindDialog.isOpen()) $('remind-dialog').close();
      // A call belongs to the signed-in account: hang up and forget it.
      if (calls && calls.available !== null) calls.reset();
      renderCalls();
      ui.reminderNotices = [];
      // Moderation dialogs belong to the signed-in account.
      for (const id of ['settings-dialog', 'moderate-dialog', 'bans-dialog', 'profile-dialog', 'status-dialog', 'notify-settings-dialog']) if ($(id).open) $(id).close();
      // Profiles and avatar blob URLs belong to the signed-in session.
      if (profiles.loaded || profiles.avatarCount) profiles.reset();
      // The next sign-in starts with no switcher history.
      switcher.close();
      shortcutsDialog.close();
      visits.clear();
      lastActiveKey = null;
      ui.renderedKey = null;
      ui.renderedSig = null;
      ui.threadSig = null;
      ui.viewSig = null;
      // Never leave one account's draft in the composer for the next sign-in.
      ui.draftKey = null;
      ui.threadDraftKey = null;
      composer.setValue('');
      threadComposer.setValue('');
      replyBoxes.clear();
      renderLogin();
      if (state.connection.status === 'failed' || state.connection.status === 'idle') {
        if (!accountInput.value && state.self.account) accountInput.value = state.self.account;
      }
      renderToasts();
      return;
    }
    // 'live' | 'paused' | 'off': whether the change feed is open (e2e waits on it).
    app.dataset.changeFeed = side().changeFeed || 'off';
    if (emojiOn()) customEmoji.ensureLoaded();
    // Learn whether the sidecar has scheduled send (it decides the clock button).
    if (scheduled && features.enabled && side().status === 'ok') scheduled.ensureLoaded();
    if (reminders && features.enabled && side().status === 'ok') reminders.ensureLoaded();
    if (calls && features.enabled && side().status === 'ok') calls.ensureLoaded();
    renderCalls();
    if (startView && features.enabled && side().status === 'ok') {
      const v = startView;
      startView = null;
      setView(v);
    }
    const conv = activeConversation(state);
    if (state.activeKey !== lastActiveKey) {
      // Switching conversations ends an edit and any open toolbar.
      lastActiveKey = state.activeKey;
      visits.visit(state.activeKey);
      ui.toolsFor = null;
      mainTyping.stop();
      if (ui.editing && ui.editing.key !== state.activeKey) {
        ui.editing = null;
        ui.editor = null;
        ui.editorInput = null;
      }
    }
    // An archived channel cannot be edited in: drop an editor left open.
    if (ui.editing && archivedConv(state.conversations.get(ui.editing.key))) {
      ui.editing = null;
      ui.editor = null;
      ui.editorInput = null;
    }
    restoreDrafts(conv);
    renderShell(conv);
    renderRail();
    renderSidebar();
    renderPushControl();
    renderDnd();
    renderLinkPreviewsToggle();
    notifySettings.refresh();
    refreshProfileCard();
    profileEditor.refresh(side().profilesRev);
    statusEditor.refresh(`${side().profilesRev}|${customEmoji?.rev}`);
    renderView();
    renderHeader(conv);
    renderBookmarks(conv);
    const threadShown = renderThread(conv);
    renderMembers(conv, threadShown);
    renderInvites();
    renderStatus();
    setText($('typing-status'), conv ? typingText(typersFor(state.typing, conv.key, null, Date.now())) : '');
    if (ui.view === 'conversation' && convVisible()) {
      renderConversation(conv);
      if (ui.focusComposer) {
        ui.focusComposer = false;
        composer.focus();
      }
    } else if (!convVisible()) {
      // Hidden behind the list: draw (and scroll) afresh when the sheet opens.
      ui.renderedKey = null;
      ui.renderedSig = null;
    }
    renderToasts();
    renderNotices();
    renderDirectory();
    renderBans();
    renderSettingsControls();
    if ($('invite-dialog').open) renderInvitePeople();
    switcher.refresh();
    if (!$('dm-dialog').open) return;
    renderPeople();
  }

  // Offline banner and reconnect: retry at once when the network returns.
  window.addEventListener('offline', schedule);
  window.addEventListener('online', () => {
    client.reconnectNow();
    schedule();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && navigator.onLine !== false) client.reconnectNow();
  });

  // Keep the composer above the soft keyboard.
  trackViewport(app, { panes: [list, $('thread-list')] });

  setMode('home');
  // A permalink in the URL waits for sign-in (any path: form, stored session).
  if (startLink) permalinks.queue(startLink);
  else permalinks.capture();
  // A stored session (ticket mode) signs back in without the password.
  ui.resuming = features.enabled;
  render();
  if (ui.resuming) {
    features
      .resume()
      .catch(() => false)
      .then(() => {
        ui.resuming = false;
        render();
        if (!state.registeredOnce && !['connecting', 'authenticating', 'registering'].includes(state.connection.status)) {
          accountInput.focus();
        }
      });
  } else {
    accountInput.focus();
  }
  registerServiceWorker();
  window.__chat = { ready: true }; // e2e probe: app booted (no state or secrets exposed)
}

main().catch((e) => {
  console.error('Toight failed to start', e);
});
