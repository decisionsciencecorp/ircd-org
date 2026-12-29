// Conversation bookmarks: titled links in a bar under a conversation's tabs
// (sidecar GET / POST /v1/bookmarks, DELETE /v1/bookmarks/{id}).
//
// The sidecar validates every URL (http/https with a real host); the client
// checks again before it renders a link, so a bad row from anywhere is shown
// as plain text, never as a `javascript:` or `data:` href. Nothing here
// touches the DOM.
//
// The store follows one conversation at a time (the open one). The bar is
// shown only once that conversation's list has loaded: with the sidecar off
// or down, an older sidecar without the route (404), or a conversation the
// sidecar will not show (404), it stays hidden.

import { errorText } from './api.js';

export const MAX_BOOKMARK_TITLE = 120;
export const MAX_BOOKMARK_URL = 2048;
export const MAX_BOOKMARKS = 50;

export const BOOKMARK_ERRORS = Object.freeze({
  title: `Give the bookmark a title of up to ${MAX_BOOKMARK_TITLE} characters.`,
  url: 'Enter a web address that starts with http:// or https://.',
  full: `This conversation already has ${MAX_BOOKMARKS} bookmarks. Remove one first.`,
  unavailable: 'Bookmarks are not available right now.',
  forbidden: 'Only whoever added a bookmark, or a channel operator, can remove it.',
});

// Zero-width and bidi formatting characters (invisible; can disguise a link).
const INVISIBLE_RE = /[\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/u;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/**
 * The URL (trimmed) when it is safe to use as a link: http or https, a
 * host, no userinfo, no whitespace, control, invisible characters, or
 * backslashes, at most MAX_BOOKMARK_URL bytes. Otherwise null.
 */
export function safeBookmarkUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || new TextEncoder().encode(s).length > MAX_BOOKMARK_URL) return null;
  if (/\s/u.test(s) || CONTROL_RE.test(s) || INVISIBLE_RE.test(s) || s.includes('\\')) return null;
  if (!/^https?:\/\//i.test(s)) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname || u.username || u.password) return null;
  // `@` before the path is userinfo even when URL parsing drops it.
  const authority = s.replace(/^https?:\/\//i, '').split(/[/?#]/, 1)[0];
  if (authority.includes('@')) return null;
  return s;
}

/** Host of a safe URL for a tooltip, or ''. */
export function bookmarkHost(url) {
  const safe = safeBookmarkUrl(url);
  return safe ? new URL(safe).hostname : '';
}

/**
 * Check the add dialog's fields. A URL without a scheme gets `https://`; an
 * empty title becomes the link's host.
 * -> {ok: true, title, url} | {ok: false, field: 'title' | 'url', error}
 */
export function validateBookmark({ title = '', url = '' } = {}) {
  let u = String(url ?? '').trim();
  if (u && !SCHEME_RE.test(u)) u = `https://${u}`;
  const safe = safeBookmarkUrl(u);
  if (!safe) return { ok: false, field: 'url', error: BOOKMARK_ERRORS.url };
  let t = String(title ?? '').trim();
  if (!t) t = new URL(safe).hostname;
  if ([...t].length > MAX_BOOKMARK_TITLE || CONTROL_RE.test(t) || INVISIBLE_RE.test(t)) {
    return { ok: false, field: 'title', error: BOOKMARK_ERRORS.title };
  }
  return { ok: true, title: t, url: safe };
}

/** A bookmark from the sidecar, with `href` (null when not a safe link). */
export function normalizeBookmark(b) {
  if (!b || typeof b !== 'object' || !Number.isSafeInteger(b.id) || typeof b.title !== 'string' || typeof b.url !== 'string') return null;
  return {
    id: b.id,
    title: b.title,
    url: b.url,
    href: safeBookmarkUrl(b.url),
    addedBy: typeof b.added_by === 'string' ? b.added_by : '',
    createdAt: typeof b.created_at === 'string' ? b.created_at : '',
    canDelete: b.can_delete === true,
  };
}

function normalizeList(list) {
  return (Array.isArray(list) ? list : []).map(normalizeBookmark).filter(Boolean);
}

/** Readable text for a failed add. */
export function addErrorText(e) {
  if (e && e.status === 409) return { field: null, error: BOOKMARK_ERRORS.full };
  if (e && e.status === 400) {
    const title = /title/i.test(e.message || '');
    return { field: title ? 'title' : 'url', error: title ? BOOKMARK_ERRORS.title : BOOKMARK_ERRORS.url };
  }
  if (e && e.status === 404) return { field: null, error: BOOKMARK_ERRORS.unavailable };
  return { field: null, error: errorText(e) };
}

/**
 * The open conversation's bookmarks.
 *
 * - `api`: {bookmarks(conv), addBookmark({conv, title, url}), deleteBookmark(id)}, or null (off).
 * - `isOk()`: the sidecar session is up.
 * - `ready(target)`: resolves true once the sidecar can answer for the
 *   conversation (a channel join it has ingested); false hides the bar.
 * - `onChange()`: the list or its visibility changed.
 * - `onError(e)`: a request failed with something other than 403/404/409/400.
 *
 * A target is {key, label, name, channel}.
 */
export function createBookmarks({ api = null, isOk = () => true, ready = async () => true, onChange = () => {}, onError = () => {} } = {}) {
  let cur = null; // {target, items, status: 'loading' | 'ok' | 'hidden'}
  let gen = 0; // bumps when the followed conversation changes or on reset
  let changes = 0; // bumps on each local add/remove: an older list response is dropped

  function set(next) {
    cur = next;
    onChange();
  }

  function patch(fields) {
    set({ ...cur, ...fields });
  }

  async function load() {
    if (!cur) return false;
    const g = gen;
    const c = changes;
    const target = cur.target;
    if (!api || !isOk()) return false;
    let data;
    try {
      if (!(await ready(target))) {
        if (g === gen && cur.status === 'loading') patch({ status: 'hidden' });
        return false;
      }
      if (g !== gen) return false;
      data = await api.bookmarks(target.label);
    } catch (e) {
      if (g !== gen) return false;
      if (e && (e.status === 404 || e.status === 403)) {
        // An older sidecar, or a conversation it will not show (yet).
        if (cur.status !== 'hidden' || cur.items.length) patch({ status: 'hidden', items: [] });
      } else {
        onError(e);
      }
      return false;
    }
    if (g !== gen || c !== changes) return false;
    patch({ status: 'ok', items: normalizeList(data?.bookmarks) });
    return true;
  }

  function sameTarget(a, b) {
    return a && b && a.key === b.key && a.label === b.label;
  }

  return {
    /** The followed conversation's key, or null. */
    get key() {
      return cur ? cur.target.key : null;
    },
    /** 'loading' | 'ok' | 'hidden', or null when following nothing. */
    get status() {
      return cur ? cur.status : null;
    },
    get items() {
      return cur ? cur.items : [];
    },
    /** The bar for conversation `key`: {items, full} when it should show, else null. */
    view(key) {
      if (!cur || cur.target.key !== key || cur.status !== 'ok' || !api || !isOk()) return null;
      return { items: cur.items, full: cur.items.length >= MAX_BOOKMARKS };
    },
    /** Follow `target` (null: nothing) and load its list. Same target: refresh. */
    open(target) {
      if (!target) {
        if (cur) {
          gen++;
          set(null);
        }
        return Promise.resolve(false);
      }
      if (sameTarget(cur?.target, target)) return load();
      gen++;
      set({ target: { ...target }, items: [], status: 'loading' });
      return load();
    },
    /** The followed channel was renamed: keep its list under the new name. */
    rename(from, to, name) {
      if (!cur || cur.target.key !== from) return false;
      gen++; // an answer for the earlier name is dropped
      patch({ target: { ...cur.target, key: to, label: to, name } });
      return true;
    },
    /** Reload the followed conversation quietly (the reconcile poll). */
    refresh() {
      return load();
    },
    /** -> {ok: true, bookmark} | {ok: false, field, error} */
    async add(title, url) {
      const v = validateBookmark({ title, url });
      if (!v.ok) return v;
      if (!cur || cur.status !== 'ok' || !api || !isOk()) return { ok: false, field: null, error: BOOKMARK_ERRORS.unavailable };
      if (cur.items.length >= MAX_BOOKMARKS) return { ok: false, field: null, error: BOOKMARK_ERRORS.full };
      const g = gen;
      changes++;
      let res;
      try {
        res = await api.addBookmark({ conv: cur.target.label, title: v.title, url: v.url });
      } catch (e) {
        if (!e || e.status === 0 || e.status >= 500) onError(e);
        return { ok: false, ...addErrorText(e) };
      }
      const b = normalizeBookmark(res);
      if (g === gen && b && !cur.items.some((x) => x.id === b.id)) patch({ items: [...cur.items, b] });
      return { ok: true, bookmark: b };
    },
    /** -> {ok: true} | {ok: false, error}. Already gone (404) counts as done. */
    async remove(id) {
      if (!cur || !api || !isOk()) return { ok: false, error: BOOKMARK_ERRORS.unavailable };
      const g = gen;
      changes++;
      try {
        await api.deleteBookmark(id);
      } catch (e) {
        if (e && e.status === 403) return { ok: false, error: BOOKMARK_ERRORS.forbidden };
        if (!(e && e.status === 404)) {
          if (!e || e.status === 0 || e.status >= 500) onError(e);
          return { ok: false, error: errorText(e) };
        }
      }
      if (g === gen && cur.items.some((x) => x.id === id)) patch({ items: cur.items.filter((x) => x.id !== id) });
      return { ok: true };
    },
    /** Forget everything (sign-out, sidecar session stop). */
    reset() {
      gen++;
      changes++;
      if (cur) set(null);
    },
  };
}
