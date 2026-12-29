// Quick switcher (Cmd/Ctrl+K) and unread-jump shortcuts: matching, ranking
// (unread and recent first with no query; match quality with one), the
// candidate list (joined channels, DMs, group DMs by label, people without
// a DM), unread cycling (wrapping, muted skipped), the shortcut mapping and
// its guards, and the switcher / shortcuts dialogs against the mini DOM.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { groupDmInfo, isGroupDmName } from '../public/js/core/meta.js';
import { sidebarFlags } from '../public/js/core/notify-prefs.js';
import {
  createVisits,
  isApple,
  KINDS,
  matchScore,
  moveSelection,
  nextUnread,
  parseQuery,
  rankCandidates,
  shortcutAllowed,
  shortcutFor,
  shortcutList,
  switcherCandidates,
} from '../public/js/core/switcher.js';
import { createShortcutsDialog, createSwitcher } from '../public/js/ui/switcher.js';
import { installMiniDom } from './helpers/mini-dom.mjs';

// ---------------------------------------------------------------- fixtures

function conv(name, { type = name.startsWith('#') ? 'channel' : 'dm', joined = true, unread = 0, mentions = 0 } = {}) {
  return { key: name.toLowerCase(), name, type, joined, unread, mentions };
}

const GDMS = {
  '#gdm-abc': { conv: '#gdm-abc', display_name: 'Launch crew', members: ['alice', 'bob', 'me'] },
  '#gdm-def': { conv: '#gdm-def', display_name: '', members: ['carol', 'dave', 'me'] },
};

function rowsFor(convs, { people = null, mutes = new Set(), selfNick = 'me' } = {}) {
  return switcherCandidates({
    conversations: convs,
    people,
    selfNick,
    isGroupDm: isGroupDmName,
    groupInfo: (c) => groupDmInfo(GDMS[c.key], [], [selfNick]),
    flags: (c) => sidebarFlags(c, { muted: mutes.has(c.key), muteMentions: false }),
    muted: (c) => mutes.has(c.key),
  });
}

const ids = (rows) => rows.map((r) => r.id);

// ---------------------------------------------------------------- matching

test('matchScore: exact > prefix > word start > substring > fuzzy > none', () => {
  const exact = matchScore('dev', 'dev');
  const prefix = matchScore('dev', 'devops');
  const word = matchScore('ops', 'dev-ops');
  const sub = matchScore('vop', 'devops');
  const fuzzy = matchScore('dps', 'devops');
  assert.ok(exact > prefix && prefix > word && word > sub && sub > fuzzy && fuzzy > 0, [exact, prefix, word, sub, fuzzy].join());
  assert.equal(matchScore('xyz', 'devops'), 0);
  assert.equal(matchScore('dev', ''), 0);
  assert.equal(matchScore('', 'anything'), 1);
  assert.equal(matchScore('  ', 'anything'), 1);
  // Case-insensitive (IRC casefolding).
  assert.equal(matchScore('DEV', 'dev'), 1000);
  // Shorter prefix completions rank above longer ones.
  assert.ok(matchScore('dev', 'devs') > matchScore('dev', 'development'));
  // Earlier substrings beat later ones; tighter fuzzy runs beat looser.
  assert.ok(matchScore('ops', 'xops') > matchScore('ops', 'xxxxops'));
  assert.ok(matchScore('abc', 'aXbXc') > matchScore('abc', 'aXXXXbXXXXc'));
  assert.equal(matchScore(null, null), 1);
});

test('parseQuery: # keeps channels, @ keeps people-shaped rows', () => {
  assert.deepEqual(parseQuery('  #gen '), { query: 'gen', only: ['channel'] });
  assert.deepEqual(parseQuery('@al'), { query: 'al', only: ['dm', 'group', 'person'] });
  assert.deepEqual(parseQuery('plain'), { query: 'plain', only: null });
  assert.deepEqual(parseQuery(undefined), { query: '', only: null });
  assert.deepEqual(KINDS, ['channel', 'group', 'dm', 'person']);
});

// ---------------------------------------------------------------- candidates

test('switcherCandidates: joined channels, DMs, group DMs by label, people without a DM', () => {
  const convs = [
    conv('#general', { unread: 2 }),
    conv('#old', { joined: false }),
    conv('#gdm-abc'),
    conv('#gdm-def', { mentions: 1, unread: 1 }),
    conv('alice'),
  ];
  const rows = rowsFor(convs, { people: ['Alice', 'bob', 'me', 'Bob', '', null, 'erin'] });
  assert.deepEqual(ids(rows), ['channel:#general', 'group:#gdm-abc', 'group:#gdm-def', 'dm:alice', 'person:bob', 'person:erin']);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(by['channel:#general'].label, '#general');
  assert.equal(by['channel:#general'].unread, true);
  assert.equal(by['group:#gdm-abc'].title, 'Launch crew');
  assert.equal(by['group:#gdm-abc'].sub, 'alice, bob');
  assert.equal(by['group:#gdm-abc'].count, 3);
  assert.equal(by['group:#gdm-def'].title, 'carol, dave');
  assert.equal(by['group:#gdm-def'].mention, true);
  assert.equal(by['dm:alice'].label, '@alice');
  assert.equal(by['dm:alice'].nick, 'alice');
  assert.equal(by['person:bob'].label, '@bob');
  assert.equal(by['person:bob'].conv, null);
  // The raw group-DM channel name is never a title or a search term.
  for (const r of rows) {
    assert.doesNotMatch(r.title, /gdm-/);
    for (const t of r.terms) assert.doesNotMatch(t, /gdm-/);
  }
});

test('switcherCandidates: no sidecar (people null), missing group info, ghost types skipped', () => {
  const rows = switcherCandidates({
    conversations: [conv('#gdm-zzz'), { key: 'x', name: 'x', type: 'server', joined: true }],
    isGroupDm: isGroupDmName,
    groupInfo: () => null,
    flags: () => null,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'group');
  assert.equal(rows[0].title, '');
  assert.equal(rows[0].count, 1);
  assert.equal(rows[0].muted, false);
  assert.deepEqual(switcherCandidates({ conversations: null, isGroupDm: isGroupDmName, groupInfo: () => null, flags: () => ({}) }), []);
});

test('switcherCandidates: muted rows carry the flag; a muted unread is not unread', () => {
  const rows = rowsFor([conv('#noise', { unread: 5 })], { mutes: new Set(['#noise']) });
  assert.equal(rows[0].muted, true);
  assert.equal(rows[0].unread, false);
});

// ---------------------------------------------------------------- ranking

const RANK_CONVS = () => [
  conv('#alpha'),
  conv('#beta', { unread: 3 }),
  conv('#gamma'),
  conv('#delta', { mentions: 1 }),
  conv('#gdm-abc'),
  conv('carol'),
];

test('rankCandidates (empty query): unread (mentions first), then recent, then the rest, people last', () => {
  const rows = rowsFor(RANK_CONVS(), { people: ['zed', 'carol'] });
  const recent = new Map([['#gamma', 0], ['carol', 1], ['#alpha', 2], ['zed', 3]]);
  const out = rankCandidates(rows, '', { recent, activeKey: null });
  assert.deepEqual(ids(out), [
    'channel:#delta', // unread with a mention
    'channel:#beta', // unread
    'channel:#gamma', // most recent
    'dm:carol',
    'channel:#alpha',
    'group:#gdm-abc', // the rest, channels / groups / DMs by kind then name
    'person:zed', // people last (a recent entry for a person is ignored)
  ]);
});

test('rankCandidates (empty query): the open conversation goes after the others', () => {
  const rows = rowsFor(RANK_CONVS());
  const recent = new Map([['#gamma', 0], ['#alpha', 1]]);
  const out = rankCandidates(rows, '', { recent, activeKey: '#gamma' });
  assert.equal(out[2].id, 'channel:#alpha');
  assert.ok(ids(out).indexOf('channel:#gamma') > ids(out).indexOf('channel:#alpha'));
  // Even when unread, the open conversation is not first.
  const out2 = rankCandidates(rows, '', { recent, activeKey: '#beta' });
  assert.equal(out2[0].id, 'channel:#delta');
  assert.notEqual(out2[1].id, 'channel:#beta');
});

test('rankCandidates (query): match quality first; unread, then recent break ties', () => {
  const convs = [conv('#dev'), conv('#devops'), conv('#dev-ui', { unread: 1 }), conv('#web-dev'), conv('#design'), conv('#ops')];
  const rows = rowsFor(convs);
  assert.deepEqual(ids(rankCandidates(rows, 'dev')), ['channel:#dev', 'channel:#dev-ui', 'channel:#devops', 'channel:#web-dev']);
  // Same score: unread wins; then recent.
  const tie = rowsFor([conv('#aa1'), conv('#aa2', { unread: 1 }), conv('#aa3')]);
  assert.deepEqual(ids(rankCandidates(tie, 'aa', { recent: new Map([['#aa3', 0]]) })), ['channel:#aa2', 'channel:#aa3', 'channel:#aa1']);
  // A leading '#' matches the bare name too.
  assert.equal(rankCandidates(rows, '#ops')[0].id, 'channel:#ops');
  // Nothing matches.
  assert.deepEqual(rankCandidates(rows, 'zzzz'), []);
});

test('rankCandidates: group DMs by display name and participants; @ and # filters; limit', () => {
  const rows = rowsFor([conv('#gdm-abc'), conv('#gdm-def'), conv('#launch'), conv('dave')], { people: ['davina'] });
  assert.deepEqual(ids(rankCandidates(rows, 'launch')), ['channel:#launch', 'group:#gdm-abc']);
  assert.deepEqual(ids(rankCandidates(rows, '@launch')), ['group:#gdm-abc']);
  assert.deepEqual(ids(rankCandidates(rows, '#launch')), ['channel:#launch']);
  // Participants: the group by name 'carol, dave' and bob's group.
  assert.equal(rankCandidates(rows, 'bob')[0].id, 'group:#gdm-abc');
  const dave = ids(rankCandidates(rows, 'dave'));
  assert.equal(dave[0], 'dm:dave');
  assert.ok(dave.includes('group:#gdm-def'));
  assert.ok(!dave.includes('person:davina'));
  assert.deepEqual(ids(rankCandidates(rows, 'dav')).slice(0, 2), ['dm:dave', 'person:davina']);
  assert.equal(rankCandidates(rows, '', { limit: 2 }).length, 2);
  // '@' alone lists people-shaped rows only.
  assert.ok(rankCandidates(rows, '@').every((r) => r.kind !== 'channel'));
});

test('moveSelection wraps both ways', () => {
  assert.equal(moveSelection(0, 1, 3), 1);
  assert.equal(moveSelection(2, 1, 3), 0);
  assert.equal(moveSelection(0, -1, 3), 2);
  assert.equal(moveSelection(-1, 1, 3), 0);
  assert.equal(moveSelection(undefined, -1, 3), 2);
  assert.equal(moveSelection(0, 1, 0), -1);
});

test('createVisits: most recent first, bounded, forget and clear', () => {
  const v = createVisits({ max: 3 });
  v.visit('#a');
  v.visit('#b');
  v.visit('#a');
  v.visit(null);
  assert.deepEqual(v.list(), ['#a', '#b']);
  v.visit('#c');
  v.visit('#d');
  assert.deepEqual(v.list(), ['#d', '#c', '#a']);
  assert.deepEqual([...v.ranks()], [['#d', 0], ['#c', 1], ['#a', 2]]);
  v.forget('#c');
  assert.deepEqual(v.list(), ['#d', '#a']);
  v.clear();
  assert.deepEqual(v.list(), []);
  assert.equal(createVisits().ranks().size, 0);
});

// ---------------------------------------------------------------- unread cycling

const ORDER = [
  { key: '#a', unread: false, muted: false },
  { key: '#b', unread: true, muted: false },
  { key: '#c', unread: true, muted: true },
  { key: 'dan', unread: false, muted: false },
  { key: 'eve', unread: true, muted: false },
];

test('nextUnread: next / previous in sidebar order, wrapping, muted skipped', () => {
  assert.equal(nextUnread(ORDER, '#a', 1), '#b');
  assert.equal(nextUnread(ORDER, '#b', 1), 'eve'); // #c is muted
  assert.equal(nextUnread(ORDER, 'eve', 1), '#b'); // wraps
  assert.equal(nextUnread(ORDER, '#b', -1), 'eve'); // wraps backwards
  assert.equal(nextUnread(ORDER, 'dan', -1), '#b');
  // No active conversation (or not in the list): from the top / bottom.
  assert.equal(nextUnread(ORDER, null, 1), '#b');
  assert.equal(nextUnread(ORDER, null, -1), 'eve');
  assert.equal(nextUnread(ORDER, 'gone', 1), '#b');
});

test('nextUnread: none, only the active one, and empty lists', () => {
  const one = [{ key: '#a', unread: true, muted: false }, { key: '#b', unread: false, muted: false }];
  assert.equal(nextUnread(one, '#a', 1), null); // on screen: already being read
  assert.equal(nextUnread(one, '#a', 1, { activeSeen: false }), '#a'); // behind Unreads / Activity
  assert.equal(nextUnread(one, '#b', 1), '#a');
  assert.equal(nextUnread([{ key: '#m', unread: true, muted: true }], null, 1), null);
  assert.equal(nextUnread([], null, 1), null);
});

// ---------------------------------------------------------------- shortcuts

const key = (k, mods = {}) => ({ key: k, code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

test('shortcutFor maps Ctrl/Cmd+K, Ctrl/Cmd+/, Alt+Shift+Up/Down and nothing else', () => {
  assert.equal(shortcutFor(key('k', { ctrlKey: true })), 'switcher');
  assert.equal(shortcutFor(key('K', { metaKey: true })), 'switcher');
  assert.equal(shortcutFor(key('л', { ctrlKey: true, code: 'KeyK' })), 'switcher'); // other layouts
  assert.equal(shortcutFor(key('k', { ctrlKey: true, shiftKey: true })), null);
  assert.equal(shortcutFor(key('k', { ctrlKey: true, altKey: true })), null);
  assert.equal(shortcutFor(key('k')), null);
  assert.equal(shortcutFor(key('/', { ctrlKey: true })), 'shortcuts');
  assert.equal(shortcutFor(key('?', { metaKey: true, shiftKey: true })), 'shortcuts');
  assert.equal(shortcutFor(key('x', { ctrlKey: true, code: 'Slash' })), 'shortcuts');
  assert.equal(shortcutFor(key('/', { ctrlKey: true, altKey: true })), null);
  assert.equal(shortcutFor(key('/')), null);
  assert.equal(shortcutFor(key('ArrowUp', { altKey: true, shiftKey: true })), 'unread-prev');
  assert.equal(shortcutFor(key('ArrowDown', { altKey: true, shiftKey: true })), 'unread-next');
  assert.equal(shortcutFor(key('ArrowDown', { altKey: true })), null);
  assert.equal(shortcutFor(key('ArrowDown', { altKey: true, shiftKey: true, ctrlKey: true })), null);
  assert.equal(shortcutFor(key('ArrowLeft', { altKey: true, shiftKey: true })), null);
  // Composer formatting shortcuts are untouched.
  for (const k of ['b', 'i', 'e']) assert.equal(shortcutFor(key(k, { ctrlKey: true })), null);
  assert.equal(shortcutFor(key('k', { ctrlKey: true, isComposing: true })), null);
  assert.equal(shortcutFor(null), null);
  assert.equal(shortcutFor({}), null);
});

test('shortcutAllowed: never on the login screen or over another modal', () => {
  assert.equal(shortcutAllowed('switcher', { signedIn: false }), false);
  assert.equal(shortcutAllowed(null, { signedIn: true }), false);
  assert.equal(shortcutAllowed('switcher', { signedIn: true }), true);
  assert.equal(shortcutAllowed('unread-next', { signedIn: true, openDialogs: [] }), true);
  for (const d of ['dm-dialog', 'confirm-dialog', 'action-sheet', 'schedule-dialog']) {
    for (const a of ['switcher', 'shortcuts', 'unread-prev']) assert.equal(shortcutAllowed(a, { signedIn: true, openDialogs: [d] }), false, `${a} over ${d}`);
  }
  // Each dialog's own shortcut toggles it; nothing else runs while it is open.
  assert.equal(shortcutAllowed('switcher', { signedIn: true, openDialogs: ['switcher'] }), true);
  assert.equal(shortcutAllowed('unread-next', { signedIn: true, openDialogs: ['switcher'] }), false);
  assert.equal(shortcutAllowed('shortcuts', { signedIn: true, openDialogs: ['switcher'] }), false);
  assert.equal(shortcutAllowed('shortcuts', { signedIn: true, openDialogs: ['shortcuts-dialog'] }), true);
  assert.equal(shortcutAllowed('switcher', { signedIn: true, openDialogs: ['shortcuts-dialog'] }), false);
  assert.equal(shortcutAllowed('switcher', { signedIn: true, openDialogs: ['switcher', 'dm-dialog'] }), false);
});

test('isApple and shortcutList: ⌘ / ⌥ on Apple, Ctrl / Alt elsewhere', () => {
  assert.equal(isApple('MacIntel'), true);
  assert.equal(isApple('iPhone'), true);
  assert.equal(isApple('macOS'), true);
  assert.equal(isApple('Win32'), false);
  assert.equal(isApple(), false);
  const mac = shortcutList(true);
  const pc = shortcutList(false);
  const find = (list, id) => list.flatMap((s) => s.items).find((i) => i.id === id);
  assert.deepEqual(find(mac, 'switcher').keys, [['⌘', 'K']]);
  assert.deepEqual(find(pc, 'switcher').keys, [['Ctrl', 'K']]);
  assert.deepEqual(find(mac, 'unread-next').keys, [['⌥', 'Shift', '↓']]);
  assert.deepEqual(find(pc, 'unread-prev').keys, [['Alt', 'Shift', '↑']]);
  assert.deepEqual(find(pc, 'shortcuts').keys, [['Ctrl', '/']]);
  assert.deepEqual(pc.map((s) => s.section), ['Navigation', 'Composer']);
  for (const id of ['send', 'newline', 'bold', 'italic', 'strike', 'code', 'quote', 'escape']) assert.ok(find(pc, id), id);
});

// ---------------------------------------------------------------- UI (mini DOM)

let uninstall;
before(() => {
  uninstall = installMiniDom();
});
after(() => uninstall());

/** A <dialog> stand-in: showModal / close, `open`, and a close event. */
function fakeDialog(testid) {
  const d = document.createElement('dialog');
  d.dataset.testid = testid;
  d.open = false;
  d.showModal = () => {
    d.open = true;
  };
  d.close = () => {
    if (!d.open) return;
    d.open = false;
    d.dispatch('close');
  };
  document.body.appendChild(d);
  return d;
}

function mountSwitcher(rows, { query = null } = {}) {
  const dialog = fakeDialog('switcher');
  const input = document.createElement('input');
  input.value = '';
  const list = document.createElement('ul');
  const empty = document.createElement('p');
  dialog.appendChild(input);
  dialog.appendChild(list);
  dialog.appendChild(empty);
  const picks = [];
  const sw = createSwitcher({
    dialog,
    input,
    list,
    empty,
    getRows: (q) => (query ? query(q) : rankCandidates(rows, q)),
    presence: () => 'presence away',
    onPick: (r) => picks.push(r),
  });
  const items = () => list.byTestid('switcher-item');
  const selectedConv = () => items().find((el) => el.getAttribute('aria-selected') === 'true')?.dataset.conv;
  const type = (text) => {
    input.value = text;
    input.dispatch('input');
  };
  const press = (k) => input.dispatch('keydown', { key: k });
  return { sw, dialog, input, list, empty, picks, items, selectedConv, type, press };
}

test('switcher UI: open, rows with data-conv / data-kind / aria-selected, arrows wrap, Enter picks', () => {
  const rows = rowsFor([conv('#general', { unread: 1 }), conv('#gdm-abc'), conv('alice')], { people: ['bob'] });
  const m = mountSwitcher(rows);
  const opener = document.createElement('button');
  document.body.appendChild(opener);
  opener.focus();
  m.sw.open();
  assert.equal(m.sw.isOpen(), true);
  assert.equal(document.activeElement, m.input);
  assert.deepEqual(m.items().map((e) => [e.dataset.conv, e.dataset.kind]), [
    ['#general', 'channel'],
    ['#gdm-abc', 'group'],
    ['@alice', 'dm'],
    ['@bob', 'person'],
  ]);
  // Group rows show the label, never the raw name.
  assert.equal(m.items()[1].textContent.includes('Launch crew'), true);
  assert.equal(m.items()[1].textContent.includes('gdm'), false);
  assert.equal(m.items()[0].textContent.startsWith('#'), true);
  assert.equal(m.selectedConv(), '#general');
  assert.equal(m.input.getAttribute('aria-activedescendant'), 'switcher-opt-0');
  assert.equal(m.empty.hidden, true);
  m.press('ArrowUp');
  assert.equal(m.selectedConv(), '@bob');
  m.press('ArrowDown');
  m.press('ArrowDown');
  assert.equal(m.selectedConv(), '#gdm-abc');
  m.press('Tab'); // ignored
  m.input.dispatch('keydown', { key: 'Enter', isComposing: true }); // IME: ignored
  assert.equal(m.sw.isOpen(), true);
  m.press('Enter');
  assert.equal(m.sw.isOpen(), false);
  assert.equal(m.picks.length, 1);
  assert.equal(m.picks[0].id, 'group:#gdm-abc');
  // A pick leaves focus to the caller.
  assert.equal(document.activeElement, m.input);
  assert.equal(m.items().length, 0);
});

test('switcher UI: typing filters, empty state, Escape restores focus, click and hover pick', () => {
  const rows = rowsFor([conv('#general'), conv('#random'), conv('alice')], { people: ['bob'] });
  const m = mountSwitcher(rows);
  const opener = document.createElement('button');
  document.body.appendChild(opener);
  opener.focus();
  m.sw.open();
  m.sw.open(); // already open: no-op
  m.type('ran');
  assert.deepEqual(m.items().map((e) => e.dataset.conv), ['#random']);
  m.type('zzz');
  assert.equal(m.items().length, 0);
  assert.equal(m.empty.hidden, false);
  assert.match(m.empty.textContent, /No conversations or people match/);
  assert.equal(m.input.getAttribute('aria-activedescendant'), null);
  m.press('ArrowDown'); // nothing to move to
  m.press('Enter'); // nothing to pick
  assert.equal(m.sw.isOpen(), true);
  // Escape: the dialog's cancel closes it; focus goes back.
  m.sw.close();
  assert.equal(m.picks.length, 0);
  assert.equal(document.activeElement, opener);
  m.sw.close(); // already closed: no-op

  m.sw.toggle();
  assert.equal(m.sw.isOpen(), true);
  assert.equal(m.input.value, '', 'reopening starts with an empty query');
  const bob = m.items().find((e) => e.dataset.conv === '@bob');
  assert.equal(bob.dispatch('mousedown').defaultPrevented, true);
  bob.dispatch('mousemove');
  assert.equal(m.selectedConv(), '@bob');
  bob.dispatch('mousemove'); // already selected
  bob.click();
  assert.equal(m.picks.at(-1).id, 'person:bob');
  assert.equal(m.sw.isOpen(), false);
  m.sw.toggle();
  m.sw.toggle();
  assert.equal(m.sw.isOpen(), false);
});

test('switcher UI: refresh keeps the selected row; empty list text; nothing while closed', () => {
  let rows = rowsFor([conv('#a'), conv('#b'), conv('#c')]);
  const m = mountSwitcher(null, { query: (q) => rankCandidates(rows, q) });
  m.sw.refresh(); // closed: nothing
  assert.equal(m.items().length, 0);
  m.sw.open();
  m.press('ArrowDown');
  assert.equal(m.selectedConv(), '#b');
  rows = rowsFor([conv('#a', { unread: 1 }), conv('#b'), conv('#c')]);
  m.sw.refresh();
  assert.equal(m.items()[0].dataset.conv, '#a');
  assert.equal(m.items()[0].dataset.unread, 'true');
  assert.equal(m.selectedConv(), '#b', 'selection follows the row, not the index');
  rows = rowsFor([conv('#c')]);
  m.sw.refresh();
  assert.equal(m.selectedConv(), '#c');
  rows = [];
  m.sw.refresh();
  assert.match(m.empty.textContent, /Nothing to jump to yet/);
  m.sw.close();
});

test('switcher UI: Escape with a detached previous focus does not throw', () => {
  const m = mountSwitcher(rowsFor([conv('#a')]));
  const gone = document.createElement('button');
  gone.focus(); // never attached
  m.sw.open();
  m.sw.close();
  assert.equal(document.activeElement, m.input);
});

test('shortcuts dialog: lists the shortcuts, closes with its button, restores focus', () => {
  const dialog = fakeDialog('shortcuts-dialog');
  const body = document.createElement('div');
  const closeButton = document.createElement('button');
  dialog.appendChild(closeButton);
  dialog.appendChild(body);
  const d = createShortcutsDialog({ dialog, body, closeButton, sections: shortcutList(false) });
  const opener = document.createElement('button');
  document.body.appendChild(opener);
  opener.focus();
  d.open();
  d.open();
  assert.equal(d.isOpen(), true);
  assert.equal(document.activeElement, closeButton);
  const keys = body.byTestid('shortcut-keys');
  const sw = keys.find((k) => k.dataset.shortcut === 'switcher');
  assert.equal(sw.textContent, 'Ctrl+K');
  assert.equal(keys.find((k) => k.dataset.shortcut === 'unread-next').textContent, 'Alt+Shift+↓');
  assert.equal(keys.find((k) => k.dataset.shortcut === 'suggest').textContent, '@ : /');
  closeButton.click();
  assert.equal(d.isOpen(), false);
  assert.equal(document.activeElement, opener);
  d.toggle();
  assert.equal(d.isOpen(), true);
  d.toggle();
  d.close();
  assert.equal(d.isOpen(), false);
});
