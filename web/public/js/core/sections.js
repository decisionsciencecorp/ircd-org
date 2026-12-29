// Custom sidebar sections (sidecar GET / PUT /v1/sidebar/sections).
//
// Each account keeps an ordered list of named sections, each holding an
// ordered list of conversation labels (`#chan`, `@peer`; a group DM is its
// `#gdm-` channel). The sidecar stores the whole list; the client changes a
// copy and PUTs the full list after every change.
//
// - Pure list operations (create, rename, delete, collapse, move) return
//   {ok, list} or {ok: false, error}, and mirror the sidecar's limits so a
//   bad change never leaves the browser.
// - layoutSidebar() splits the sidebar's channels and DM rows into custom
//   sections and the default lists. A conversation in a section shows only
//   there; a collapsed section still shows its unread and active rows.
//   Labels for conversations the user is not in are skipped (kept stored).
// - createSectionStore() owns the list: optimistic changes, one PUT at a
//   time (later changes coalesce into the next PUT, so they cannot land out
//   of order), and a rollback to the last stored list when a PUT fails.

import { casefold } from './irc.js';
import { renameInSections } from './rename.js';

export const MAX_SECTIONS = 30;
export const MAX_SECTION_NAME = 60;
export const MAX_SECTION_CONVS = 200;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

export const SECTION_ERRORS = {
  name: `Section names are 1 to ${MAX_SECTION_NAME} characters.`,
  taken: 'There is already a section with that name.',
  tooMany: `You can have up to ${MAX_SECTIONS} sections.`,
  full: `A section holds up to ${MAX_SECTION_CONVS} conversations.`,
  missing: 'That section no longer exists.',
  unavailable: 'Sidebar sections need the history service, which is not available right now.',
};

/** Matching key for a conversation label ("#Lab" and "#lab" are the same). */
export function labelKey(label) {
  return casefold(String(label || ''));
}

/** A valid conversation label: `#chan` or `@peer`, like the sidecar's `conv`. */
export function validLabel(label) {
  const s = String(label ?? '');
  if (s.length < 2 || s.length > 257 || /[\s,]/.test(s) || CONTROL_RE.test(s)) return false;
  if (s[0] === '#') return true;
  return s[0] === '@' && !/[@#!]/.test(s.slice(1));
}

/** The trimmed name when it is 1 to 60 characters without control characters, else null. */
export function cleanSectionName(name) {
  const t = String(name ?? '').trim();
  const n = [...t].length;
  return n >= 1 && n <= MAX_SECTION_NAME && !CONTROL_RE.test(t) ? t : null;
}

/** A fresh section id (`s-` + 10 base-36 characters). */
export function newSectionId(random = Math.random) {
  let s = '';
  while (s.length < 10) s += Math.floor(random() * 36).toString(36);
  return `s-${s}`;
}

/**
 * A server list made safe to use: bad entries dropped, repeated ids or
 * names dropped, each conversation kept only in its first section.
 */
export function normalizeSections(raw) {
  const out = [];
  const ids = new Set();
  const names = new Set();
  const seen = new Set();
  for (const s of Array.isArray(raw) ? raw : []) {
    if (!s || typeof s !== 'object' || !ID_RE.test(String(s.id)) || ids.has(s.id)) continue;
    const name = cleanSectionName(s.name);
    if (!name || names.has(name.toLowerCase())) continue;
    ids.add(s.id);
    names.add(name.toLowerCase());
    const convs = [];
    for (const c of Array.isArray(s.convs) ? s.convs : []) {
      const k = labelKey(c);
      if (!validLabel(c) || seen.has(k) || convs.length >= MAX_SECTION_CONVS) continue;
      seen.add(k);
      convs.push(String(c));
    }
    out.push({ id: s.id, name, collapsed: s.collapsed === true, convs });
    if (out.length >= MAX_SECTIONS) break;
  }
  return out;
}

/** The PUT body for `list`. */
export function sectionsBody(list) {
  return { sections: list.map((s) => ({ id: s.id, name: s.name, collapsed: Boolean(s.collapsed), convs: [...s.convs] })) };
}

function nameTaken(list, name, exceptId = null) {
  const k = name.toLowerCase();
  return list.some((s) => s.id !== exceptId && s.name.toLowerCase() === k);
}

/** The section holding `label`, or null. */
export function sectionOf(list, label) {
  const k = labelKey(label);
  return list.find((s) => s.convs.some((c) => labelKey(c) === k)) || null;
}

/** Add a section named `name` at the end (optionally moving `label` into it). */
export function addSection(list, name, { id, label = null } = {}) {
  const clean = cleanSectionName(name);
  if (!clean) return { ok: false, error: SECTION_ERRORS.name };
  if (nameTaken(list, clean)) return { ok: false, error: SECTION_ERRORS.taken };
  if (list.length >= MAX_SECTIONS) return { ok: false, error: SECTION_ERRORS.tooMany };
  let next = [...list, { id, name: clean, collapsed: false, convs: [] }];
  if (label) next = moveConv(next, label, id).list;
  return { ok: true, list: next, id };
}

export function renameSection(list, id, name) {
  const clean = cleanSectionName(name);
  if (!clean) return { ok: false, error: SECTION_ERRORS.name };
  if (!list.some((s) => s.id === id)) return { ok: false, error: SECTION_ERRORS.missing };
  if (nameTaken(list, clean, id)) return { ok: false, error: SECTION_ERRORS.taken };
  return { ok: true, list: list.map((s) => (s.id === id ? { ...s, name: clean } : s)) };
}

/** Remove a section; its conversations go back to the default lists. */
export function removeSection(list, id) {
  if (!list.some((s) => s.id === id)) return { ok: false, error: SECTION_ERRORS.missing };
  return { ok: true, list: list.filter((s) => s.id !== id) };
}

export function setCollapsed(list, id, collapsed) {
  if (!list.some((s) => s.id === id)) return { ok: false, error: SECTION_ERRORS.missing };
  return { ok: true, list: list.map((s) => (s.id === id ? { ...s, collapsed: Boolean(collapsed) } : s)) };
}

/**
 * Move `label` to the end of section `targetId`, or (null) out of every
 * section back to its default list.
 */
export function moveConv(list, label, targetId) {
  if (!validLabel(label)) return { ok: false, error: 'That conversation cannot be moved.' };
  const target = targetId == null ? null : list.find((s) => s.id === targetId);
  if (targetId != null && !target) return { ok: false, error: SECTION_ERRORS.missing };
  const k = labelKey(label);
  if (target && target.convs.some((c) => labelKey(c) === k)) return { ok: true, list };
  if (target && target.convs.length >= MAX_SECTION_CONVS) return { ok: false, error: SECTION_ERRORS.full };
  const next = list.map((s) => {
    const convs = s.convs.filter((c) => labelKey(c) !== k);
    if (s.id === targetId) convs.push(String(label));
    return convs.length === s.convs.length && s.id !== targetId ? s : { ...s, convs };
  });
  return { ok: true, list: next };
}

/**
 * Split the sidebar into custom sections and the default lists.
 *
 * - `chans`: channel conversations; `rows`: DM and group-DM rows
 *   ({conv, info?}), each already in default order.
 * - `labelOf(conv)`: the conversation's sidecar label.
 * - `isUnread(conv)`: shown as unread (mutes applied).
 * - `mode`: 'home' shows sections; 'dms' (the DMs-only sidebar) shows no
 *   sections and every DM row.
 *
 * Returns {custom: [{section, items: [{conv, info?}], hidden}], chans, rows};
 * `hidden` counts rows a collapsed section is not showing.
 */
export function layoutSidebar({ sections = [], chans = [], rows = [], labelOf, isUnread = () => false, activeKey = null, mode = 'home' }) {
  if (mode === 'dms') return { custom: [], chans, rows };
  const byLabel = new Map();
  for (const c of chans) byLabel.set(labelKey(labelOf(c)), { conv: c });
  for (const r of rows) byLabel.set(labelKey(labelOf(r.conv)), r);
  const moved = new Set();
  const custom = sections.map((section) => {
    const all = [];
    for (const label of section.convs) {
      const item = byLabel.get(labelKey(label));
      if (!item || moved.has(item.conv.key)) continue;
      moved.add(item.conv.key);
      all.push(item);
    }
    const items = section.collapsed ? all.filter((it) => it.conv.key === activeKey || isUnread(it.conv)) : all;
    return { section, items, hidden: all.length - items.length };
  });
  return {
    custom,
    chans: chans.filter((c) => !moved.has(c.key)),
    rows: rows.filter((r) => !moved.has(r.conv.key)),
  };
}

/** Conversations in the order the (home) sidebar shows them. */
export function displayOrder(layout) {
  return [...layout.custom.flatMap((g) => g.items.map((it) => it.conv)), ...layout.chans, ...layout.rows.map((r) => r.conv)];
}

/**
 * The account's sections: load, optimistic changes, serialized PUTs.
 *
 * - `api`: {sidebarSections(), putSidebarSections(body)} (or null: off).
 * - `canWrite()`: the sidecar is up; changes are refused otherwise.
 * - `onChange()`: the list (or availability) changed.
 * - `onError(e)`: a PUT failed and the list was rolled back.
 * - `newId()`: id for a new section.
 */
export function createSectionStore({ api, canWrite = () => true, onChange = () => {}, onError = () => {}, onLoadError = () => {}, newId = () => newSectionId() } = {}) {
  let list = [];
  let confirmed = [];
  let available = null; // null: unknown, true: sidecar has the routes, false: off / older sidecar
  let gen = 0;
  let inflight = false;
  let dirty = false;

  function set(next) {
    list = next;
    onChange();
  }

  async function load() {
    if (!api) {
      available = false;
      return false;
    }
    const g = gen;
    let data;
    try {
      data = await api.sidebarSections();
    } catch (e) {
      if (g !== gen) return false;
      if (e && e.status === 404) {
        available = false;
        onChange();
      } else onLoadError(e);
      return false;
    }
    if (g !== gen) return false;
    available = true;
    // A change made while loading wins; it goes out with its own PUT.
    if (inflight || dirty) return true;
    confirmed = normalizeSections(data?.sections);
    set(confirmed);
    return true;
  }

  let pending = Promise.resolve();

  /** PUT the current list, unless a PUT is already in flight (it sends again when done). */
  function flush() {
    if (inflight) {
      dirty = true;
      return pending;
    }
    inflight = true;
    pending = run(gen);
    return pending;
  }

  async function run(g) {
    try {
      for (;;) {
        dirty = false;
        const sent = list;
        let res;
        try {
          res = await api.putSidebarSections(sectionsBody(sent));
        } catch (e) {
          if (g !== gen) return;
          dirty = false;
          set(confirmed);
          onError(e);
          return;
        }
        if (g !== gen) return;
        confirmed = res && Array.isArray(res.sections) ? normalizeSections(res.sections) : sent;
        if (!dirty) {
          set(confirmed);
          return;
        }
      }
    } finally {
      if (g === gen) inflight = false;
    }
  }

  /** Apply a pure change; on success show it at once and PUT it. */
  function change(result) {
    if (!result.ok) return result;
    if (result.list === list) return result;
    set(result.list);
    flush();
    return result;
  }

  function guard() {
    return api && available === true && canWrite() ? null : { ok: false, error: SECTION_ERRORS.unavailable };
  }

  return {
    get list() {
      return list;
    },
    /** True once the sidecar answered the GET; false when off or too old. */
    get available() {
      return available === true;
    },
    /** A PUT is in flight or queued. */
    get saving() {
      return inflight || dirty;
    },
    load,
    /** Forget everything (sign-out); late answers of the old session are dropped. */
    reset() {
      gen += 1;
      list = [];
      confirmed = [];
      available = null;
      inflight = false;
      dirty = false;
    },
    sectionOf: (label) => sectionOf(list, label),
    create(name, { label = null } = {}) {
      return guard() || change(addSection(list, name, { id: newId(), label }));
    },
    rename(id, name) {
      return guard() || change(renameSection(list, id, name));
    },
    remove(id) {
      return guard() || change(removeSection(list, id));
    },
    setCollapsed(id, collapsed) {
      return guard() || change(setCollapsed(list, id, collapsed));
    },
    toggle(id) {
      const s = list.find((x) => x.id === id);
      return this.setCollapsed(id, !(s && s.collapsed));
    },
    /**
     * A channel was renamed: its label moves in place. No PUT: the sidecar
     * rewrites its stored copy when it ingests the rename.
     */
    renameConv(fromLabel, toLabel) {
      const next = renameInSections(list, fromLabel, toLabel);
      confirmed = renameInSections(confirmed, fromLabel, toLabel);
      if (next === list) return false;
      set(next);
      return true;
    },
    /** Move `label` into section `id`, or (null) back to the default lists. */
    move(label, id) {
      return guard() || change(moveConv(list, label, id));
    },
    /** Resolves when the PUTs started so far are done. */
    idle: () => pending,
  };
}
