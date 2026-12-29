// Browser entry point. Wires the core controller and the sidecar features to
// the DOM. Keep logic in core/; this file only renders state and forwards
// user intent.

import { createApi } from '../core/api.js';
import { createClient } from '../core/client.js';
import { normalizeConfig } from '../core/config.js';
import { createCustomEmoji, createRecents, searchEmoji } from '../core/emoji.js';
import { createFeatures, NOTICES } from '../core/features.js';
import { formatTime } from '../core/format.js';
import { casefold } from '../core/irc.js';
import { COMMON_REACTIONS, convLabel, dividerBefore, GROUP_DM_MAX_OTHERS, isGroupDmName, threadItems } from '../core/meta.js';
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
import { DND_PRESETS, dndStatusText, sidebarFlags, sideItemClass } from '../core/notify-prefs.js';
import { createPush } from '../core/push.js';
import { createScheduled, describeSendAt } from '../core/scheduled.js';
import { highlightTerms, SEARCH_HINTS } from '../core/search.js';
import { runSlash } from '../core/slash.js';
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
import { createComposer } from './composer.js';
import { $, clear, h, setText } from './dom.js';
import { createEmojiPicker } from './emoji-picker.js';
import { hydrateIcons, icon } from './icons.js';
import { renderMessages } from './messages-view.js';
import { createScheduleDialog } from './schedule-dialog.js';
import {
  createHistorySync,
  openActionSheet,
  registerServiceWorker,
  renderBottomNav,
  trackViewport,
  wireActionSheet,
} from './mobile-shell.js';
import { draftPencil, mutedGlyph, renderActivity, renderDraftsSent, renderFiles, renderPins, renderSaves, renderSearch, unreadBadge } from './panels.js';

const NARROW = window.matchMedia('(max-width: 768px)');
// Touch screens without hover get the action sheet instead of the toolbar.
const TOUCH = window.matchMedia('(hover: none)');

function safeStorage() {
  try {
    const k = '__ircd_chat_probe__';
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
    const k = '__ircd_chat_probe__';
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
  /** The registry for rendering, once its list is known. */
  const emojiView = () => (customEmoji && customEmoji.loaded ? customEmoji : null);
  const composerEmoji = {
    search: (q) => searchEmoji(q, { custom: emojiView() ? customEmoji.names() : [], limit: 8 }),
    imageFor: (name) => (emojiView() ? customEmoji.url(name) : null),
    used: (value) => emojiRecents.add(value),
  };

  // ---------------------------------------------------------------- view state
  const ui = {
    sidebarMode: 'home', // 'home' | 'dms'
    view: 'conversation', // 'conversation' | 'activity' | 'later' | 'drafts' | 'search'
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
    convFrom: null, // 'list' | 'activity' | 'later' | 'drafts' | 'search'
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

  document.title = config.workspace;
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
        setView(back);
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

  function setView(view) {
    if (ui.view === 'activity' && view !== 'activity') features.closeActivity();
    const changed = ui.view !== view;
    if (changed && view === 'search') ui.searchFrom = ui.view;
    ui.view = view;
    if (changed && view === 'activity') features.openActivity();
    if (changed && view === 'later') features.loadSaves();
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
  $('drafts-sent').addEventListener('click', () => {
    stopEdit();
    ui.convOpen = false;
    ui.convFrom = null;
    setView('drafts');
    schedule();
  });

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
  // A notification click opens its conversation: in this window (message from
  // the service worker), or in a new one at /?conv=<label>. Until the
  // conversation can be opened (signing in, channel not joined yet) it waits.
  let pendingOpen = null;
  const startUrl = new URL(window.location.href);
  if (startUrl.searchParams.has('conv')) {
    pendingOpen = startUrl.searchParams.get('conv') || null;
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
        pendingOpen = msg.conv;
        tryPendingOpen();
      } else if (msg.type === 'push-resubscribe') {
        features.resyncPush();
      }
    });
  }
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

  // Do-not-disturb presets in the user menu (core/notify-prefs.js).
  const dndPresets = $('dnd-presets');
  for (const p of DND_PRESETS) {
    dndPresets.appendChild(
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn-quiet dnd-preset',
          dataset: { testid: `dnd-preset-${p.id}` },
          onclick: () => {
            $('user-menu').hidden = true;
            features.pauseNotifications(p.id);
          },
        },
        p.label,
      ),
    );
  }
  $('dnd-resume').addEventListener('click', () => {
    $('user-menu').hidden = true;
    features.resumeNotifications();
  });
  $('quiet-off').addEventListener('click', () => {
    $('user-menu').hidden = true;
    features.clearQuietHours();
  });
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
  for (const id of ['create-dialog', 'invite-dialog', 'dm-dialog', 'topic-dialog', 'rename-dialog', 'schedule-dialog']) wireDialog($(id));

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
  function scheduleFrom(conv, text, replyTo = null) {
    if (!conv || !scheduleOn()) return false;
    const label = convLabel(conv);
    return scheduleDialog.open({
      toLabel: `${features.title(conv)}${replyTo ? ' (thread reply)' : ''}`,
      onSubmit: async ({ sendAt }) => {
        const r = await scheduled.schedule({ conv: label, text, sendAt, replyTo });
        if (r.ok) client.toast(`Scheduled for ${describeSendAt(sendAt, Date.now())}.`, 'info');
        return r;
      },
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
    popAnchor = null;
    openPicker = null;
  }
  function openPopover(anchor, content) {
    pop.replaceChildren(content);
    pop.hidden = false;
    popAnchor = anchor;
    const r = anchor.getBoundingClientRect();
    const pw = pop.offsetWidth;
    const ph = pop.offsetHeight;
    const left = Math.max(8, Math.min(r.right - pw, window.innerWidth - pw - 8));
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
  function runMessageAction(id, conv, msg, where) {
    runAction(id, {
      features,
      conv: conv.name,
      msg,
      ui: {
        reply: () => openThread(conv, msg.msgid),
        edit: () => startEdit(conv, msg, where),
        remove: () => confirmDelete(conv, msg),
      },
    });
  }

  function actionsFor(msg, where, { sheet = false } = {}) {
    return messageActions({ own: features.isOwn(msg), where, pinned: msg.pinned, threads: features.threadsOn(), sheet });
  }

  function openMessageMenu(conv, msg, anchor, where) {
    const items = actionsFor(msg, where).map((it) =>
      menuItem(`msg-menu-${it.id}`, it.icon, it.label, () => runMessageAction(it.id, conv, msg, where), Boolean(it.danger)),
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
      items: actionsFor(msg, where, { sheet: true }),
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
    items.push(...muteItems(conv));
    items.push(menuItem('header-menu-leave', 'close', group ? 'Leave conversation' : isChan ? 'Leave channel' : 'Close conversation', leaveActive, isChan));
    openPopover(e.currentTarget, h('div', { class: 'menu-list', role: 'menu', dataset: { testid: 'header-menu' } }, items));
  });

  // ---------------------------------------------------------------- editing
  function stopEdit() {
    ui.editing = null;
    ui.editor = null;
    ui.editorInput = null;
    schedule();
  }

  function startEdit(conv, msg, where) {
    const input = h('textarea', { class: 'edit-input', rows: '2', 'aria-label': 'Edit message', dataset: { testid: 'edit-input' } });
    input.value = msg.text;
    const save = () => {
      if (!input.value.trim()) return;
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
      h(
        'div',
        { class: 'editor-actions' },
        h('span', { class: 'muted editor-hint' }, 'Enter to save · Escape to cancel'),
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
  $('thread-close').addEventListener('click', () => features.closeThread());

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
    if (!features.isOk() || !hasFiles(e) || !activeConversation(state)) return;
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
  const HINT_INSERT = { 'in:#channel': 'in:#', 'in:@person': 'in:@', 'from:@person': 'from:@', 'on:YYYY-MM-DD': 'on:', 'before:YYYY-MM-DD': 'before:', 'after:YYYY-MM-DD': 'after:' };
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
            searchInput.value = `${v}${v && !v.endsWith(' ') ? ' ' : ''}${HINT_INSERT[hint.token]}`;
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
  const groupsSig = () => side().groups.list.map((g) => `${g.handle}:${(g.members || []).join(',')}`).join(';');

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
      if (!confirmBroadcast(conv, text)) return false;
      return client.sendMessage(conv.name, text) > 0;
    },
    scheduleButton: $('composer-schedule'),
    onSchedule: (text) => {
      const conv = activeConversation(state);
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
      if (!confirmBroadcast(conv, text)) return false;
      return features.replyInThread(text) > 0;
    },
    scheduleButton: $('thread-schedule'),
    onSchedule: (text) => {
      const t = side().thread;
      const conv = t ? state.conversations.get(t.key) || null : null;
      if (!confirmBroadcast(conv, text)) return false;
      return scheduleFrom(conv, text, t ? t.root : null);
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
      });
    },
    errorEl: $('thread-composer-error'),
  });
  composerEmojiButton($('composer-emoji'), () => composer);
  composerEmojiButton($('thread-emoji'), () => threadComposer);

  // DMs and mentions while hidden flag the tab title, by the same mute and
  // do-not-disturb rule as desktop notifications (features side.tabAlert).
  client.subscribe((_s, ev) => {
    if (ev.type !== 'change') return;
    const title = features.tabAlert() ? `● ${config.workspace}` : config.workspace;
    if (document.title !== title) document.title = title;
  });
  function conversationSeen() {
    return conversationOnScreen({ hidden: document.hidden, view: ui.view, narrow: NARROW.matches, convOpen: ui.convOpen });
  }
  document.addEventListener('visibilitychange', () => {
    features.setVisible(conversationSeen());
    if (!document.hidden) features.clearTabAlert();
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

  function msgActions(conv, where) {
    return {
      react: (msg, anchor) => openReactionPicker(conv, msg, anchor),
      reply: (msg) => openThread(conv, msg.msgid),
      more: (msg, anchor) => openMessageMenu(conv, msg, anchor, where),
      toggleReaction: (msg, emoji) => features.toggleReaction(conv.name, msg, emoji),
      openThread: (msg) => openThread(conv, msg.msgid),
      download: (file) => downloadFile(file),
      blobUrl: (file) => features.blobUrl(file),
      blobFailed: (file) => features.blobFailed(file),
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

  /** Sidebar flags for `c`, honoring its mute (core/notify-prefs.js). */
  function sideFlags(c) {
    return sidebarFlags(c, features.muteOf(c));
  }

  function renderSidebar() {
    const active = ui.view === 'conversation' ? state.activeKey : null;
    // Group DMs are channels on IRC but direct messages here.
    const chans = channelList(state).filter((c) => !isGroupDmName(c.name));
    const chanList = $('channel-list');
    clear(chanList);
    for (const c of chans) {
      const isPrivate = c.modes.has('i');
      const flags = sideFlags(c);
      const unread = flags.unread;
      chanList.appendChild(
        h(
          'li',
          {},
          h(
            'button',
            {
              class: sideItemClass({ active: c.key === active, joined: c.joined, flags }),
              dataset: { testid: 'channel-item', channel: c.name, private: String(isPrivate), unread: String(unread), muted: String(flags.dim) },
              'aria-current': c.key === active ? 'page' : null,
              onclick: () => selectConversation(c.name),
            },
            h('span', { class: 'hash', 'aria-hidden': 'true' }, '#'),
            h('span', { class: 'name' }, c.name.replace(/^#/, '')),
            isPrivate ? h('span', { class: 'lock', dataset: { testid: 'channel-lock' }, title: 'Private' }, icon('lock', { size: 12 })) : null,
            draftPencil(c.key !== active && features.hasDraft(c)),
            mutedGlyph(flags),
            unreadBadge(c, flags),
          ),
        ),
      );
    }
    const dms = $('dm-list');
    clear(dms);
    const rows = [
      ...dmList(state).map((d) => ({ conv: d, sort: casefold(d.name) })),
      ...features.groupDmList().map((g) => {
        const info = features.groupDmInfo(g);
        return { conv: g, info, sort: casefold(info.label) };
      }),
    ].sort((a, b) => a.sort.localeCompare(b.sort));
    for (const { conv: d, info } of rows) {
      const flags = sideFlags(d);
      const unread = flags.unread;
      if (info) {
        dms.appendChild(
          h(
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
              },
              h('span', { class: 'group-count', dataset: { testid: 'group-dm-count' }, 'aria-label': `${info.count} people` }, String(info.count)),
              h('span', { class: 'name', dataset: { testid: 'group-dm-label' } }, info.label),
              draftPencil(d.key !== active && features.hasDraft(d)),
              mutedGlyph(flags),
              unreadBadge(d, flags),
            ),
          ),
        );
        continue;
      }
      const away = userAway(state, d.name);
      dms.appendChild(
        h(
          'li',
          {},
          h(
            'button',
            {
              class: sideItemClass({ active: d.key === active, flags }),
              dataset: { testid: 'dm-item', nick: d.name, away: String(away), unread: String(unread), muted: String(flags.dim) },
              'aria-current': d.key === active ? 'page' : null,
              onclick: () => selectConversation(d.name),
            },
            h('span', { class: presenceClass(d.name), dataset: { testid: 'dm-presence' }, 'aria-label': userOffline(state, d.name) ? 'offline' : away ? 'away' : 'active' }),
            h('span', { class: 'name' }, d.name),
            draftPencil(d.key !== active && features.hasDraft(d)),
            mutedGlyph(flags),
            unreadBadge(d, flags),
          ),
        ),
      );
    }
    setText($('self-user'), state.self.nick || '');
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
    $('topbar').hidden = !on;
    $('header-search').hidden = !on;
    $('view-search').hidden = !on;
    $('drawer-search').hidden = !on;
    $('rail-home').classList.toggle('active', (ui.view === 'conversation' || ui.view === 'drafts') && ui.sidebarMode === 'home');
    $('rail-dms').classList.toggle('active', ui.view === 'conversation' && ui.sidebarMode === 'dms');
    $('rail-activity').classList.toggle('active', ui.view === 'activity');
    $('rail-later').classList.toggle('active', ui.view === 'later');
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
      onSelect: selectTab,
    });
  }

  function renderHeader(conv) {
    const isChan = conv?.type === 'channel';
    const group = isGroup(conv);
    const info = group ? features.groupDmInfo(conv) : null;
    setText($('conversation-title'), conv ? features.title(conv) : '');
    $('conversation-title').title = info ? info.people.join(', ') : '';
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
    $('invite-button').hidden = !(isChan && conv.joined);
    setText($('invite-button'), group ? 'Add people' : 'Invite');
    $('rename-button').hidden = !(group && conv.joined && features.enabled);
    $('leave-channel').hidden = !conv;
    const mute = conv ? features.muteOf(conv) : null;
    $('mute-button').hidden = !(conv && features.enabled);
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
    if (panel.hidden) return;
    const ul = $('member-list');
    clear(ul);
    const selfKey = state.self.nick ? casefold(state.self.nick) : null;
    for (const m of memberList(state, conv)) {
      const isSelfMember = casefold(m.nick) === selfKey;
      ul.appendChild(
        h(
          'li',
          {},
          h(
            'button',
            {
              class: 'member',
              dataset: { testid: 'member-item', nick: m.nick, away: String(m.away), op: String(m.op) },
              title: isSelfMember ? 'You' : `Message ${m.nick}`,
              onclick: () => {
                if (isSelfMember) return;
                client.openDm(m.nick);
                if (NARROW.matches) ui.membersOpen = false;
                composer.focus();
              },
            },
            h('span', { class: m.away ? 'presence away' : 'presence', dataset: { testid: 'member-presence' } }),
            h('span', { class: 'member-name' }, m.nick, isSelfMember ? ' (you)' : ''),
            m.away && m.awayMessage ? h('span', { class: 'away-text' }, m.awayMessage) : null,
            m.op ? h('span', { class: 'badge', title: 'Channel operator' }, 'op') : null,
          ),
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
    const sig = `${tab}|${conv.key}|${data.items.map((x) => x.id || x.message?.msgid).join(',')}|${data.loading}|${data.error}|${data.loaded}`;
    if (sig === ui.paneSig) return;
    ui.paneSig = sig;
    if (tab === 'files') {
      renderFiles(filesPane, data, {
        now: Date.now(),
        selfAccount: state.self.account,
        onDownload: downloadFile,
        onDelete: async (f) => {
          if (await confirmDialog(`Delete "${f.name}"? It is removed for everyone.`)) features.deleteFile(f);
        },
      });
    } else {
      renderPins(pinsPane, data, {
        now: Date.now(),
        onJump: (p) => jump(convLabel(conv), p.message.msgid),
        onUnpin: (p) => features.setPinned(conv.name, p.message, false),
      });
    }
  }

  function renderConversation(conv) {
    $('empty-state').hidden = Boolean(conv);
    const tab = currentTab(conv);
    const showList = Boolean(conv) && tab === 'messages';
    list.hidden = !showList;
    $('composer').hidden = Boolean(conv) && tab !== 'messages';
    $('uploads').hidden = !showList;
    $('composer-attach').hidden = !features.enabled;
    composer.setEnabled(Boolean(conv) && client.isReady());
    composer.setScheduleAvailable(Boolean(conv) && scheduleOn());
    composer.setPlaceholder(conv ? `Message ${features.title(conv)}` : 'Message');
    $('context-bar').hidden = !(showList && conv.contextView);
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
      client.isReady(), features.title(conv), customEmoji?.rev, groupsSig(), state.self.account,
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
    const tlist = $('thread-list');
    const root = conv.log.byMsgid.get(t.root) || null;
    const replies = threadItems(conv.log, t.root);
    const hl = highlightFor(conv, 'thread');
    const editingId = editorFor(conv, 'thread');
    const sig = [
      t.root, conv.log.rev, t.loading, t.error, hl?.seq, editingId, side().blobRev, ui.toolsFor, state.self.nick,
      client.isReady(), side().status, customEmoji?.rev, groupsSig(), state.self.account,
    ].join('|');
    threadComposer.setEnabled(client.isReady() && Boolean(root) && !root.deleted);
    threadComposer.setScheduleAvailable(Boolean(root) && !root.deleted && scheduleOn());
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
    const titles = { activity: 'Activity', later: 'Later', drafts: 'Drafts & sent', search: 'Search' };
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
      const sig = `l|${labels}|${s.items.map((i) => `${i.id}:${i.done}`).join(',')}|${s.loading}|${s.error}|${s.hasMore}|${s.loaded}`;
      if (sig === ui.viewSig) return;
      ui.viewSig = sig;
      renderSaves(body, s, {
        now,
        title: convTitle,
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
    const items = state.directory.items.filter(
      (i) => !filter || casefold(i.channel).includes(filter) || casefold(i.topic).includes(filter),
    );
    setText(
      $('browse-status'),
      state.directory.loading ? 'Loading channels…' : items.length ? `${items.length} channel${items.length === 1 ? '' : 's'}` : 'No channels found.',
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
      ui.renderedKey = null;
      ui.renderedSig = null;
      ui.threadSig = null;
      ui.viewSig = null;
      // Never leave one account's draft in the composer for the next sign-in.
      ui.draftKey = null;
      ui.threadDraftKey = null;
      composer.setValue('');
      threadComposer.setValue('');
      renderLogin();
      if (state.connection.status === 'failed' || state.connection.status === 'idle') {
        if (!accountInput.value && state.self.account) accountInput.value = state.self.account;
      }
      renderToasts();
      return;
    }
    if (emojiOn()) customEmoji.ensureLoaded();
    // Learn whether the sidecar has scheduled send (it decides the clock button).
    if (scheduled && features.enabled && side().status === 'ok') scheduled.ensureLoaded();
    const conv = activeConversation(state);
    if (state.activeKey !== lastActiveKey) {
      // Switching conversations ends an edit and any open toolbar.
      lastActiveKey = state.activeKey;
      ui.toolsFor = null;
      mainTyping.stop();
      if (ui.editing && ui.editing.key !== state.activeKey) {
        ui.editing = null;
        ui.editor = null;
        ui.editorInput = null;
      }
    }
    restoreDrafts(conv);
    renderShell(conv);
    renderRail();
    renderSidebar();
    renderPushControl();
    renderDnd();
    renderView();
    renderHeader(conv);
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
    renderDirectory();
    if ($('invite-dialog').open) renderInvitePeople();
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
  console.error('chat failed to start', e);
});
