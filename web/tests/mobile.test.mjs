// Mobile shell decisions (core/mobile.js): bottom nav, sheet stack, browser
// back, message actions, visual viewport, connection banner.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BANNER_TEXT,
  bottomNavItems,
  connectionBanner,
  conversationBackView,
  conversationOnScreen,
  historyPlan,
  KEYBOARD_MIN_PX,
  messageActions,
  navTab,
  runMessageAction,
  sheetStack,
  viewportBox,
} from '../public/js/core/mobile.js';

const ids = (list) => list.map((x) => x.id);

test('bottom nav: Home, DMs, Activity, Later, Search; sidecar tabs need the sidecar', () => {
  assert.deepEqual(ids(bottomNavItems({ featuresOn: true })), ['home', 'dms', 'activity', 'later', 'search']);
  assert.deepEqual(ids(bottomNavItems({ featuresOn: false })), ['home', 'dms']);
  assert.deepEqual(ids(bottomNavItems()), ['home', 'dms']);
  for (const t of bottomNavItems({ featuresOn: true })) {
    assert.ok(t.label && t.icon, t.id);
  }
  assert.throws(() => {
    bottomNavItems({ featuresOn: true })[0].label = 'x';
  }, TypeError);
});

test('bottom nav: the active tab follows the view and the sidebar mode', () => {
  assert.equal(navTab({ view: 'conversation', mode: 'home' }), 'home');
  assert.equal(navTab({ view: 'conversation', mode: 'dms' }), 'dms');
  assert.equal(navTab({ view: 'conversation' }), 'home');
  assert.equal(navTab({ view: 'activity', mode: 'dms' }), 'activity');
  assert.equal(navTab({ view: 'later', mode: 'home' }), 'later');
  assert.equal(navTab({ view: 'search', mode: 'home' }), 'search');
});

test('sheets: none on wide screens, signed out, or on a top-level tab', () => {
  const base = { view: 'conversation', convOpen: true, threadOpen: true };
  assert.deepEqual(sheetStack({ ...base, narrow: false }), []);
  assert.deepEqual(sheetStack({ ...base, narrow: true, signedIn: false }), []);
  assert.deepEqual(sheetStack({ narrow: true, view: 'conversation', convOpen: false }), []);
  assert.deepEqual(sheetStack({ narrow: true, view: 'activity', convOpen: true }), []);
  assert.deepEqual(sheetStack({ narrow: true, view: 'later' }), []);
});

test('sheets: conversation, then thread or members on top', () => {
  const n = { narrow: true, view: 'conversation', convOpen: true };
  assert.deepEqual(sheetStack(n), ['conversation']);
  assert.deepEqual(sheetStack({ ...n, threadOpen: true }), ['conversation', 'thread']);
  assert.deepEqual(sheetStack({ ...n, membersOpen: true }), ['conversation', 'members']);
  // A thread wins over the member list (they never show together).
  assert.deepEqual(sheetStack({ ...n, threadOpen: true, membersOpen: true }), ['conversation', 'thread']);
  assert.deepEqual(sheetStack({ ...n, convFrom: 'activity' }), ['conversation']);
});

test('sheets: search is a sheet; a result opens the conversation over it', () => {
  assert.deepEqual(sheetStack({ narrow: true, view: 'search', searchFrom: 'activity' }), ['search']);
  assert.deepEqual(sheetStack({ narrow: true, view: 'search', searchFrom: 'conversation', convOpen: false }), ['search']);
  assert.deepEqual(sheetStack({ narrow: true, view: 'search', searchFrom: 'conversation', convOpen: true }), ['conversation', 'search']);
  assert.deepEqual(sheetStack({ narrow: true, view: 'conversation', convOpen: true, convFrom: 'search' }), ['search', 'conversation']);
  assert.deepEqual(
    sheetStack({ narrow: true, view: 'conversation', convOpen: true, convFrom: 'search', threadOpen: true }),
    ['search', 'conversation', 'thread'],
  );
});

test('back from a conversation returns to where it was opened', () => {
  assert.equal(conversationBackView('activity'), 'activity');
  assert.equal(conversationBackView('later'), 'later');
  assert.equal(conversationBackView('drafts'), 'drafts');
  assert.equal(conversationBackView('search'), 'search');
  assert.equal(conversationBackView('list'), 'conversation');
  assert.equal(conversationBackView('conversation'), 'conversation');
  assert.equal(conversationBackView(null), 'conversation');
});

test('history plan keeps the browser back button in step with the sheets', () => {
  assert.equal(historyPlan(0, 0), null);
  assert.equal(historyPlan(2, 2), null);
  assert.deepEqual(historyPlan(0, 1), { push: 1 });
  assert.deepEqual(historyPlan(1, 3), { push: 2 });
  assert.deepEqual(historyPlan(3, 1), { back: 2 });
  assert.deepEqual(historyPlan(1, 0), { back: 1 });
  // Garbage in history.state counts as no sheets.
  assert.deepEqual(historyPlan(undefined, 1), { push: 1 });
  assert.equal(historyPlan(-4, 0), null);
  assert.equal(historyPlan(1.5, null), null);
});

test('message actions: own vs others, main vs thread, pin label', () => {
  assert.deepEqual(ids(messageActions({ own: false, where: 'main' })), ['reply', 'pin', 'save', 'unread', 'copy-link']);
  assert.deepEqual(ids(messageActions({ own: true, where: 'main' })), ['reply', 'edit', 'pin', 'save', 'unread', 'copy-link', 'delete']);
  assert.deepEqual(ids(messageActions({ own: true, where: 'thread' })), ['edit', 'pin', 'save', 'copy-link', 'delete']);
  assert.deepEqual(ids(messageActions({ own: false, where: 'main', threads: false })), ['pin', 'save', 'unread', 'copy-link']);
  assert.deepEqual(ids(messageActions()), ['reply', 'pin', 'save', 'unread', 'copy-link']);
  assert.deepEqual(ids(messageActions({ link: false })), ['reply', 'pin', 'save', 'unread']);
  const copy = messageActions().find((a) => a.id === 'copy-link');
  assert.deepEqual(copy, { id: 'copy-link', label: 'Copy link', icon: 'link' });
  const pin = (pinned) => messageActions({ pinned }).find((a) => a.id === 'pin').label;
  assert.equal(pin(false), 'Pin to conversation');
  assert.equal(pin(true), 'Unpin from conversation');
  const del = messageActions({ own: true }).find((a) => a.id === 'delete');
  assert.equal(del.danger, true);
  for (const a of messageActions({ own: true, sheet: true })) assert.ok(a.label && a.icon, a.id);
});

test('action sheet: react, reply, edit/delete, pin, save, mark unread, copy link; Forward only when offered', () => {
  const sheet = messageActions({ own: true, where: 'main', sheet: true });
  assert.deepEqual(ids(sheet), ['react', 'reply', 'edit', 'pin', 'save', 'unread', 'copy-link', 'delete']);
  assert.deepEqual(
    ids(messageActions({ own: true, where: 'main', sheet: true, forward: true })),
    ['react', 'reply', 'edit', 'pin', 'save', 'unread', 'copy-link', 'forward', 'delete'],
  );
  const combos = [];
  for (const own of [true, false]) {
    for (const where of ['main', 'thread']) {
      for (const sheetOn of [true, false]) {
        for (const forward of [true, false]) combos.push([forward, messageActions({ own, where, sheet: sheetOn, pinned: own, forward })]);
      }
    }
  }
  for (const [forward, list] of combos) {
    // Forward (#9051) appears exactly when the caller offers it (the sidecar is up).
    assert.equal(list.filter((a) => a.id === 'forward').length, forward ? 1 : 0);
    for (const a of list) assert.doesNotMatch(a.id, /share/i);
    // Every message, in either place, offers Copy link.
    assert.equal(list.filter((a) => a.id === 'copy-link').length, 1);
  }
});

test('runMessageAction: sidecar actions go to features, screen actions to the ui', () => {
  const calls = [];
  const features = {
    setPinned: (...a) => calls.push(['pin', ...a]) && 'p',
    saveForLater: (...a) => calls.push(['save', ...a]) && 's',
    markUnread: (...a) => calls.push(['unread', ...a]) && 'u',
  };
  const msg = { msgid: 'm1', pinned: false };
  const ui = { reply: () => 'r', edit: () => 'e', remove: () => 'd', copyLink: () => 'c' };
  assert.equal(runMessageAction('pin', { features, conv: '#a', msg, ui }), 'p');
  assert.equal(runMessageAction('pin', { features, conv: '#a', msg: { ...msg, pinned: true }, ui }), 'p');
  assert.equal(runMessageAction('save', { features, conv: '#a', msg, ui }), 's');
  assert.equal(runMessageAction('unread', { features, conv: '#a', msg, ui }), 'u');
  assert.deepEqual(calls, [
    ['pin', '#a', msg, true],
    ['pin', '#a', { ...msg, pinned: true }, false],
    ['save', msg],
    ['unread', '#a', msg],
  ]);
  assert.equal(runMessageAction('reply', { features, conv: '#a', msg, ui }), 'r');
  assert.equal(runMessageAction('edit', { features, conv: '#a', msg, ui }), 'e');
  assert.equal(runMessageAction('delete', { features, conv: '#a', msg, ui }), 'd');
  assert.equal(runMessageAction('reply', { features, conv: '#a', msg }), false);
  assert.equal(runMessageAction('edit', { features, conv: '#a', msg }), false);
  assert.equal(runMessageAction('delete', { features, conv: '#a', msg }), false);
  assert.equal(runMessageAction('forward', { features, conv: '#a', msg, ui }), false, 'no ui.forward');
  assert.equal(runMessageAction('forward', { features, conv: '#a', msg, ui: { ...ui, forward: () => 'f' } }), 'f');
  assert.equal(runMessageAction('share', { features, conv: '#a', msg, ui }), false);
  assert.equal(runMessageAction('copy-link', { features, conv: '#a', msg, ui }), 'c');
  assert.equal(runMessageAction('copy-link', { features, conv: '#a', msg }), false);
});

test('the conversation is on screen only when its sheet is open on a phone', () => {
  assert.equal(conversationOnScreen({ view: 'conversation' }), true);
  assert.equal(conversationOnScreen({ view: 'conversation', hidden: true }), false);
  assert.equal(conversationOnScreen({ view: 'activity' }), false);
  assert.equal(conversationOnScreen({ view: 'conversation', narrow: true, convOpen: false }), false);
  assert.equal(conversationOnScreen({ view: 'conversation', narrow: true, convOpen: true }), true);
  assert.equal(conversationOnScreen({ view: 'search', narrow: true, convOpen: true }), false);
});

test('viewport box: fills the visual viewport and spots the soft keyboard', () => {
  assert.deepEqual(viewportBox({ innerHeight: 844, vv: null }), { height: null, top: 0, keyboard: false });
  assert.deepEqual(viewportBox({ innerHeight: 844, vv: { height: 0 } }), { height: null, top: 0, keyboard: false });
  assert.deepEqual(viewportBox({ innerHeight: 0, vv: { height: 500 } }), { height: null, top: 0, keyboard: false });
  // No keyboard.
  assert.deepEqual(viewportBox({ innerHeight: 844, vv: { height: 844, offsetTop: 0, scale: 1 } }), { height: 844, top: 0, keyboard: false });
  // iOS: keyboard overlays the page and the visual viewport scrolls.
  assert.deepEqual(viewportBox({ innerHeight: 844, vv: { height: 508.4, offsetTop: 120.2, scale: 1 } }), { height: 508, top: 120, keyboard: true });
  // A browser bar collapsing is not a keyboard.
  assert.equal(viewportBox({ innerHeight: 844, vv: { height: 844 - KEYBOARD_MIN_PX + 1 } }).keyboard, false);
  assert.equal(viewportBox({ innerHeight: 844, vv: { height: 844 - KEYBOARD_MIN_PX } }).keyboard, true);
  // Never taller than the layout viewport; negative offsets clamp.
  assert.deepEqual(viewportBox({ innerHeight: 600, vv: { height: 640, offsetTop: -3 } }), { height: 600, top: 0, keyboard: false });
  // Pinch zoom: leave layout alone.
  assert.deepEqual(viewportBox({ innerHeight: 844, vv: { height: 400, offsetTop: 200, scale: 2 } }), { height: null, top: 0, keyboard: false });
});

test('connection banner: offline first, then reconnect progress, nothing when connected', () => {
  assert.deepEqual(connectionBanner({ online: false, status: 'ready' }), { kind: 'offline', text: BANNER_TEXT.offline });
  assert.deepEqual(connectionBanner({ online: false, status: 'reconnecting', retryInMs: 4000 }), { kind: 'offline', text: BANNER_TEXT.offline });
  assert.deepEqual(connectionBanner({ online: true, status: 'reconnecting', retryInMs: 4200 }), {
    kind: 'reconnecting',
    text: 'Connection lost. Reconnecting in about 5s…',
  });
  assert.deepEqual(connectionBanner({ status: 'reconnecting' }), { kind: 'reconnecting', text: BANNER_TEXT.reconnecting });
  for (const status of ['connecting', 'authenticating', 'registering']) {
    assert.deepEqual(connectionBanner({ status }), { kind: 'connecting', text: BANNER_TEXT.connecting });
  }
  assert.equal(connectionBanner({ online: true, status: 'ready' }), null);
  assert.equal(connectionBanner({ online: true, status: 'idle' }), null);
});
