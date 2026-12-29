// Custom sidebar sections (core/sections.js): validation, the pure list
// operations, the sidebar layout (moved rows, collapsed sections, the
// DMs-only mode), display order for unread cycling, and the store
// (load, optimistic changes, serialized PUTs, rollback, older sidecars),
// plus the API client against the fake sidecar.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../public/js/core/api.js';
import {
  addSection,
  cleanSectionName,
  createSectionStore,
  displayOrder,
  labelKey,
  layoutSidebar,
  MAX_SECTION_CONVS,
  MAX_SECTIONS,
  moveConv,
  newSectionId,
  normalizeSections,
  removeSection,
  renameSection,
  SECTION_ERRORS,
  sectionOf,
  sectionsBody,
  setCollapsed,
  validLabel,
} from '../public/js/core/sections.js';
import { nextUnread } from '../public/js/core/switcher.js';
import { createFakeSidecar } from './helpers/fake-sidecar.mjs';

const sec = (id, name, convs = [], collapsed = false) => ({ id, name, collapsed, convs });

test('labels and names are validated like the sidecar does', () => {
  for (const ok of ['#lab', '@bob', '#gdm-abc', '#Lab']) assert.equal(validLabel(ok), true, ok);
  for (const bad of ['', '#', 'lab', '@a@b', '@a#b', '@a!b', '#a b', '#a,b', '#a\u0007', null, undefined, `#${'x'.repeat(257)}`]) {
    assert.equal(validLabel(bad), false, String(bad));
  }
  assert.equal(cleanSectionName('  Work '), 'Work');
  assert.equal(cleanSectionName('é'.repeat(60)), 'é'.repeat(60));
  for (const bad of ['', '   ', 'x'.repeat(61), 'a\nb', null, undefined]) assert.equal(cleanSectionName(bad), null, String(bad));
  assert.equal(labelKey('#Lab'), labelKey('#lab'));
  assert.equal(labelKey(null), '');
});

test('new ids are short, valid, and use the random source', () => {
  assert.equal(newSectionId(() => 0), 's-0000000000');
  assert.match(newSectionId(), /^s-[0-9a-z]{10}$/);
});

test('normalize drops bad, repeated, and over-limit entries', () => {
  const raw = [
    sec('a', ' Work ', ['#lab', '@bob', 'junk', '#LAB'], true),
    null,
    'x',
    sec('bad id', 'X'),
    sec('a', 'Again'),
    sec('b', 'work'),
    sec('c', ''),
    { id: 'd', name: 'Later', collapsed: 'yes', convs: 'nope' },
    sec('e', 'Dup conv', ['@BOB', '#ops']),
  ];
  assert.deepEqual(normalizeSections(raw), [
    sec('a', 'Work', ['#lab', '@bob'], true),
    sec('d', 'Later'),
    sec('e', 'Dup conv', ['#ops']),
  ]);
  assert.deepEqual(normalizeSections(null), []);
  const many = Array.from({ length: MAX_SECTIONS + 5 }, (_, i) => sec(`s${i}`, `n${i}`));
  assert.equal(normalizeSections(many).length, MAX_SECTIONS);
  const full = [sec('a', 'A', Array.from({ length: MAX_SECTION_CONVS + 3 }, (_, i) => `#c${i}`))];
  assert.equal(normalizeSections(full)[0].convs.length, MAX_SECTION_CONVS);
  assert.deepEqual(sectionsBody([sec('a', 'A', ['#x'], 1)]), { sections: [{ id: 'a', name: 'A', collapsed: true, convs: ['#x'] }] });
});

test('create, rename, delete, collapse', () => {
  let r = addSection([], ' Work ', { id: 's1' });
  assert.deepEqual(r, { ok: true, list: [sec('s1', 'Work')], id: 's1' });
  let list = r.list;
  assert.deepEqual(addSection(list, 'work', { id: 's2' }), { ok: false, error: SECTION_ERRORS.taken });
  assert.deepEqual(addSection(list, '  ', { id: 's2' }), { ok: false, error: SECTION_ERRORS.name });
  const many = Array.from({ length: MAX_SECTIONS }, (_, i) => sec(`s${i}`, `n${i}`));
  assert.deepEqual(addSection(many, 'One more', { id: 'x' }), { ok: false, error: SECTION_ERRORS.tooMany });
  // Creating from "Move to section" moves the conversation in at once.
  list = addSection(list, 'Fun', { id: 's2', label: '@bob' }).list;
  assert.deepEqual(list[1], sec('s2', 'Fun', ['@bob']));

  assert.deepEqual(renameSection(list, 's1', ' Projects ').list[0].name, 'Projects');
  assert.equal(renameSection(list, 's1', 'WORK').ok, true, 'its own name in another case');
  assert.deepEqual(renameSection(list, 's1', 'fun'), { ok: false, error: SECTION_ERRORS.taken });
  assert.deepEqual(renameSection(list, 's1', ''), { ok: false, error: SECTION_ERRORS.name });
  assert.deepEqual(renameSection(list, 'nope', 'X'), { ok: false, error: SECTION_ERRORS.missing });

  assert.equal(setCollapsed(list, 's2', true).list[1].collapsed, true);
  assert.deepEqual(setCollapsed(list, 'nope', true), { ok: false, error: SECTION_ERRORS.missing });

  assert.deepEqual(removeSection(list, 's2').list, [sec('s1', 'Work')]);
  assert.deepEqual(removeSection(list, 'nope'), { ok: false, error: SECTION_ERRORS.missing });
});

test('move: into a section, between sections, out, and the limits', () => {
  let list = [sec('a', 'A', ['#lab']), sec('b', 'B')];
  assert.equal(sectionOf(list, '#LAB').id, 'a');
  assert.equal(sectionOf(list, '@bob'), null);
  list = moveConv(list, '@bob', 'a').list;
  assert.deepEqual(list[0].convs, ['#lab', '@bob']);
  const same = moveConv(list, '@BOB', 'a');
  assert.equal(same.list, list, 'already there: no change');
  list = moveConv(list, '#lab', 'b').list;
  assert.deepEqual(list.map((s) => s.convs), [['@bob'], ['#lab']], 'a conversation is in one section only');
  list = moveConv(list, '#lab', null).list;
  assert.deepEqual(list.map((s) => s.convs), [['@bob'], []]);
  assert.deepEqual(moveConv(list, '#x', 'nope'), { ok: false, error: SECTION_ERRORS.missing });
  assert.equal(moveConv(list, 'lab', 'a').ok, false);
  const full = [sec('a', 'A', Array.from({ length: MAX_SECTION_CONVS }, (_, i) => `#c${i}`))];
  assert.deepEqual(moveConv(full, '#new', 'a'), { ok: false, error: SECTION_ERRORS.full });
});

// A small sidebar: channels, a DM, a group DM.
function sidebar() {
  const ch = (name, unread = false) => ({ key: name, name, type: 'channel', unread });
  const lab = ch('#lab', true);
  const ops = ch('#ops');
  const general = ch('#general');
  const bob = { key: 'bob', name: 'bob', type: 'dm', unread: false };
  const carol = { key: 'carol', name: 'carol', type: 'dm', unread: true };
  const gdm = { key: '#gdm-1', name: '#gdm-1', type: 'channel', unread: false };
  const label = (c) => (c.type === 'channel' ? c.name : `@${c.name}`);
  return {
    chans: [general, lab, ops],
    rows: [{ conv: bob }, { conv: carol }, { conv: gdm, info: { label: 'Group' } }],
    labelOf: label,
    isUnread: (c) => c.unread,
    convs: { lab, ops, general, bob, carol, gdm },
  };
}

test('layout: moved conversations show only in their section, in stored order', () => {
  const sb = sidebar();
  const sections = [sec('a', 'Work', ['@carol', '#OPS', '#gone', '#gdm-1']), sec('b', 'Empty')];
  const out = layoutSidebar({ sections, ...sb });
  assert.deepEqual(out.custom.map((g) => [g.section.id, g.items.map((it) => it.conv.key), g.hidden]), [
    ['a', ['carol', '#ops', '#gdm-1'], 0],
    ['b', [], 0],
  ]);
  assert.equal(out.custom[0].items[2].info.label, 'Group', 'group DM rows keep their info');
  assert.deepEqual(out.chans.map((c) => c.key), ['#general', '#lab']);
  assert.deepEqual(out.rows.map((r) => r.conv.key), ['bob']);
  // Display order: sections first, then channels, then DMs.
  assert.deepEqual(displayOrder(out).map((c) => c.key), ['carol', '#ops', '#gdm-1', '#general', '#lab', 'bob']);
  // A label stored twice (an old server list) shows once.
  const twice = layoutSidebar({ sections: [sec('a', 'A', ['#lab']), sec('b', 'B', ['#lab'])], ...sb });
  assert.deepEqual(twice.custom.map((g) => g.items.length), [1, 0]);
});

test('layout: a collapsed section keeps unread and active rows', () => {
  const sb = sidebar();
  const sections = [sec('a', 'Work', ['#lab', '#ops', '@bob', '@carol'], true)];
  let out = layoutSidebar({ sections, ...sb });
  assert.deepEqual(out.custom[0].items.map((it) => it.conv.key), ['#lab', 'carol']);
  assert.equal(out.custom[0].hidden, 2);
  out = layoutSidebar({ sections, ...sb, activeKey: '#ops' });
  assert.deepEqual(out.custom[0].items.map((it) => it.conv.key), ['#lab', '#ops', 'carol']);
  // Hidden rows are still moved out of the default lists.
  assert.deepEqual(out.chans.map((c) => c.key), ['#general']);
  assert.deepEqual(out.rows.map((r) => r.conv.key), ['#gdm-1']);
});

test('layout: the DMs-only sidebar lists every DM and no sections', () => {
  const sb = sidebar();
  const out = layoutSidebar({ sections: [sec('a', 'A', ['@bob', '#lab'])], ...sb, mode: 'dms' });
  assert.deepEqual(out.custom, []);
  assert.equal(out.rows.length, 3);
  assert.equal(out.chans.length, 3);
  const plain = layoutSidebar({ labelOf: sb.labelOf });
  assert.deepEqual(plain, { custom: [], chans: [], rows: [] });
});

test('Alt+Shift+Down follows the displayed order', () => {
  const sb = sidebar();
  const out = layoutSidebar({ sections: [sec('a', 'Top', ['@carol'])], ...sb });
  const order = displayOrder(out).map((c) => ({ key: c.key, unread: c.unread, muted: false }));
  // carol (in a section, shown first) comes before #lab; without sections #lab is first.
  assert.equal(nextUnread(order, null, 1), 'carol');
  const plain = displayOrder(layoutSidebar({ ...sb })).map((c) => ({ key: c.key, unread: c.unread, muted: false }));
  assert.equal(nextUnread(plain, null, 1), '#lab');
});

// ---------------------------------------------------------------- store

/** A fake API whose PUTs wait until released, in order. */
function fakeApi({ sections = [], getError = null } = {}) {
  const puts = [];
  const api = {
    stored: sections,
    puts,
    sidebarSections: async () => {
      if (getError) throw getError;
      return { sections: api.stored };
    },
    putSidebarSections: (body) =>
      new Promise((resolve, reject) => {
        puts.push({ body, resolve: () => resolve({ sections: (api.stored = body.sections) }), reject });
      }),
  };
  return api;
}

const tick = () => new Promise((r) => setImmediate(r));

test('store: loads, changes optimistically, and PUTs the whole list', async () => {
  const api = fakeApi({ sections: [sec('a', 'Work', ['#lab'])] });
  let changes = 0;
  let ids = 0;
  const store = createSectionStore({ api, onChange: () => changes++, newId: () => `n${++ids}` });
  assert.equal(store.available, false, 'unknown before the GET');
  assert.equal(store.create('X').error, SECTION_ERRORS.unavailable);
  assert.equal(await store.load(), true);
  assert.equal(store.available, true);
  assert.deepEqual(store.list, [sec('a', 'Work', ['#lab'])]);

  const r = store.create('Fun', { label: '@bob' });
  assert.deepEqual(r, { ok: true, list: store.list, id: 'n1' });
  assert.deepEqual(store.list[1], sec('n1', 'Fun', ['@bob']), 'shown at once');
  assert.equal(store.saving, true);
  assert.equal(api.puts.length, 1);
  assert.deepEqual(api.puts[0].body.sections.map((s) => s.id), ['a', 'n1']);
  api.puts[0].resolve();
  await store.idle();
  assert.equal(store.saving, false);
  assert.equal(store.sectionOf('@BOB').id, 'n1');

  // A refused change never leaves the browser.
  assert.equal(store.create('fun').ok, false);
  assert.equal(api.puts.length, 1);
  // Moving to where it already is: no PUT.
  assert.equal(store.move('@bob', 'n1').ok, true);
  assert.equal(api.puts.length, 1);

  for (const step of [() => store.rename('n1', 'Friends'), () => store.toggle('n1'), () => store.move('@bob', null), () => store.remove('a')]) {
    assert.equal(step().ok, true);
    api.puts.at(-1).resolve();
    await store.idle();
  }
  assert.deepEqual(store.list, [sec('n1', 'Friends', [], true)]);
  assert.deepEqual(api.stored, [sec('n1', 'Friends', [], true)]);
  assert.equal(store.toggle('n1').ok, true);
  assert.equal(store.list[0].collapsed, false);
  assert.equal(store.toggle('missing').ok, false);
  assert.ok(changes >= 6);
});

test('store: rapid changes are serialized and coalesced, never out of order', async () => {
  const api = fakeApi();
  let ids = 0;
  const store = createSectionStore({ api, newId: () => `s${++ids}` });
  await store.load();
  store.create('One');
  store.create('Two');
  store.create('Three');
  assert.equal(api.puts.length, 1, 'one PUT in flight at a time');
  assert.deepEqual(store.list.map((s) => s.name), ['One', 'Two', 'Three']);
  api.puts[0].resolve();
  await tick();
  assert.equal(api.puts.length, 2, 'the queued changes go out together');
  assert.deepEqual(api.puts[1].body.sections.map((s) => s.name), ['One', 'Two', 'Three']);
  assert.deepEqual(store.list.map((s) => s.name), ['One', 'Two', 'Three'], 'the first answer does not undo later changes');
  api.puts[1].resolve();
  await store.idle();
  assert.deepEqual(api.stored.map((s) => s.name), ['One', 'Two', 'Three']);
});

test('store: a failed PUT rolls back to the stored list and reports', async () => {
  const api = fakeApi({ sections: [sec('a', 'Work')] });
  const errors = [];
  const store = createSectionStore({ api, onError: (e) => errors.push(e), newId: () => 'b' });
  await store.load();
  store.create('Later');
  store.move('#lab', 'a');
  assert.equal(store.list.length, 2);
  api.puts[0].reject(Object.assign(new Error('nope'), { status: 500 }));
  await store.idle();
  assert.deepEqual(store.list, [sec('a', 'Work')], 'back to what the sidecar has');
  assert.equal(errors.length, 1);
  assert.equal(api.puts.length, 1, 'changes queued behind the failure are dropped too');
  assert.equal(store.saving, false);
  // A server answer without a list keeps what was sent.
  api.putSidebarSections = async () => ({});
  store.rename('a', 'Renamed');
  await store.idle();
  assert.equal(store.list[0].name, 'Renamed');
});

test('store: an older sidecar (404), no API, a failing GET, and canWrite', async () => {
  const old = createSectionStore({ api: fakeApi({ getError: Object.assign(new Error('not found'), { status: 404 }) }) });
  assert.equal(await old.load(), false);
  assert.equal(old.available, false);
  assert.equal(old.move('#lab', null).error, SECTION_ERRORS.unavailable);

  const none = createSectionStore({ api: null });
  assert.equal(await none.load(), false);
  assert.equal(none.available, false);

  const loadErrors = [];
  const down = createSectionStore({ api: fakeApi({ getError: Object.assign(new Error('down'), { status: 0 }) }), onLoadError: (e) => loadErrors.push(e) });
  assert.equal(await down.load(), false);
  assert.equal(loadErrors.length, 1);
  assert.equal(down.available, false);

  let up = true;
  const gated = createSectionStore({ api: fakeApi(), canWrite: () => up });
  await gated.load();
  up = false;
  assert.equal(gated.create('X').error, SECTION_ERRORS.unavailable);
  assert.deepEqual(gated.list, []);
  // Defaults work without options.
  assert.equal(createSectionStore().available, false);
});

test('store: reset drops late answers; a load during a change keeps the change', async () => {
  const api = fakeApi({ sections: [sec('a', 'Work')] });
  const store = createSectionStore({ api, newId: () => 'b' });
  await store.load();
  store.create('Later');
  const loading = store.load();
  await loading;
  assert.deepEqual(store.list.map((s) => s.id), ['a', 'b'], 'the pending change wins over the reload');
  store.reset();
  assert.deepEqual(store.list, []);
  assert.equal(store.available, false);
  api.puts[0].resolve();
  await tick();
  assert.deepEqual(store.list, [], 'a late PUT answer of the old session is dropped');
  // A late failure of an old session is dropped too.
  await store.load();
  store.create('Again');
  store.reset();
  api.puts.at(-1).reject(new Error('late'));
  await tick();
  assert.deepEqual(store.list, []);
  // A late GET answer is dropped.
  const slow = fakeApi({ sections: [sec('z', 'Z')] });
  let release;
  slow.sidebarSections = () => new Promise((r) => (release = () => r({ sections: slow.stored })));
  const s2 = createSectionStore({ api: slow });
  const p = s2.load();
  s2.reset();
  release();
  assert.equal(await p, false);
  assert.deepEqual(s2.list, []);
  const failing = fakeApi();
  let fail;
  failing.sidebarSections = () => new Promise((_, rej) => (fail = () => rej(new Error('x'))));
  const s3 = createSectionStore({ api: failing });
  const p3 = s3.load();
  s3.reset();
  fail();
  assert.equal(await p3, false);
});

test('api: GET and PUT against the fake sidecar, per account', async () => {
  const sc = createFakeSidecar();
  const make = (account, password) => {
    const api = createApi({ baseUrl: '/api', fetch: sc.fetch });
    api.setCredentials(account, password);
    return api;
  };
  const alice = make('alice', 'pw');
  const bob = make('bob', 'pw2');
  await alice.login();
  await bob.login();
  assert.deepEqual(await alice.sidebarSections(), { sections: [] });
  const stored = await alice.putSidebarSections({ sections: [sec('a', ' Work ', ['#Lab', '@Bob'])] });
  assert.deepEqual(stored, { sections: [sec('a', 'Work', ['#lab', '@bob'])] });
  assert.deepEqual(sc.callsTo('PUT', '/v1/sidebar/sections')[0].body, { sections: [sec('a', ' Work ', ['#Lab', '@Bob'])] });
  assert.deepEqual(await bob.sidebarSections(), { sections: [] });
  await assert.rejects(alice.putSidebarSections({ sections: [sec('a', 'A', ['#x']), sec('b', 'B', ['#X'])] }), (e) => e.status === 400);
  assert.deepEqual((await alice.sidebarSections()).sections[0].name, 'Work', 'a refused PUT changes nothing');
  assert.deepEqual(await bob.putSidebarSections(), { sections: [] }, 'no body is the empty list');
  assert.equal((await alice.sidebarSections()).sections.length, 1, "bob's PUT left alice's list alone");
});
