// Link previews (sidecar docs/API.md "Link previews").
//
// The sidecar fetches previews for links in new messages, behind its SSRF
// guard, and serves the preview images itself: the browser never contacts
// the linked site for a card. Message objects carry `previews`; a
// `previews` change on the change feed says a conversation's previews are
// ready, and the caller refetches its messages.
//
// - normalizePreviews: the sidecar's list -> [{url, title, description,
//   siteName, imageId, host}], dropping anything malformed (never trusted
//   for markup: the UI renders text with textContent only).
// - previewsShown / canRemovePreviews: what a message shows and offers.
// - createPreviewPrefs: the per-account "Show link previews" setting,
//   stored on the sidecar (GET / PUT /v1/preferences/link-previews), so it
//   follows the account to every device. An older sidecar (404) has no
//   previews at all: `available` turns false and the setting is hidden.
//
// No DOM. Injected: api, onChange.

export const MAX_PREVIEWS = 3;
export const PREVIEW_IMAGE_ID_RE = /^[0-9a-f]{32}$/;
const MAX_URL = 2048;

export const PREVIEW_NOTICES = Object.freeze({
  removed: 'Link previews removed.',
  removeFailed: 'Could not remove the link previews.',
  notAuthor: 'Only the author can remove link previews.',
  saveFailed: 'Could not save the link preview setting.',
});

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

/** The host of an http(s) URL without a leading `www.`, or ''. */
export function hostOf(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

/** One sidecar preview -> view fields, or null when unusable. */
export function normalizePreview(p) {
  if (!p || typeof p !== 'object' || typeof p.url !== 'string' || p.url.length > MAX_URL) return null;
  const host = hostOf(p.url);
  if (!host) return null;
  const title = str(p.title, 300).trim();
  const description = str(p.description, 600).trim();
  if (!title && !description) return null;
  return {
    url: p.url,
    title,
    description,
    siteName: str(p.site_name, 150).trim(),
    imageId: typeof p.image_id === 'string' && PREVIEW_IMAGE_ID_RE.test(p.image_id) ? p.image_id : null,
    host,
  };
}

/** The sidecar's `previews` -> at most MAX_PREVIEWS view entries (distinct URLs). */
export function normalizePreviews(list) {
  const out = [];
  for (const p of Array.isArray(list) ? list : []) {
    const v = normalizePreview(p);
    if (v && !out.some((x) => x.url === v.url)) out.push(v);
    if (out.length === MAX_PREVIEWS) break;
  }
  return out;
}

/** The previews a message shows: none while previews are off or for deleted, pending, or failed lines. */
export function previewsShown(msg, { enabled = true } = {}) {
  if (!enabled || !msg || msg.deleted || msg.pending || msg.failed) return [];
  return Array.isArray(msg.previews) ? msg.previews : [];
}

/** "Remove link previews" applies to the author's own sent message that has some. */
export function canRemovePreviews(msg, own) {
  return Boolean(own && msg && msg.msgid && !msg.deleted && Array.isArray(msg.previews) && msg.previews.length > 0);
}

/** The text a card shows under its title: site name, else host. */
export function previewSource(p) {
  return (p && (p.siteName || p.host)) || '';
}

/**
 * The per-account setting.
 *   load()          GET; a 404 (older sidecar) sets available = false
 *   set(enabled)    PUT; optimistic, reverted on failure -> {ok, error?}
 *   shown           whether to render previews (unknown availability: yes)
 *   enabled, available (null until loaded), loaded, saving, reset()
 */
export function createPreviewPrefs({ api = null, onChange = () => {} } = {}) {
  let enabled = true;
  let available = null;
  let loaded = false;
  let saving = false;
  let gen = 0;

  function apply(data) {
    if (data && typeof data.enabled === 'boolean') enabled = data.enabled;
    if (data && typeof data.available === 'boolean') available = data.available;
  }

  return {
    get enabled() {
      return enabled;
    },
    get available() {
      return available;
    },
    get loaded() {
      return loaded;
    },
    get saving() {
      return saving;
    },
    get shown() {
      return enabled && available !== false;
    },
    async load() {
      if (!api || typeof api.linkPreviewPrefs !== 'function') return false;
      const mine = ++gen;
      try {
        const data = await api.linkPreviewPrefs();
        if (mine !== gen) return false;
        apply(data);
        loaded = true;
        onChange();
        return true;
      } catch (e) {
        if (mine !== gen) return false;
        if (e && e.status === 404) {
          available = false;
          loaded = true;
          onChange();
        }
        return false;
      }
    },
    async set(value) {
      const want = Boolean(value);
      if (!api || typeof api.putLinkPreviewPrefs !== 'function') return { ok: false, error: PREVIEW_NOTICES.saveFailed };
      const before = enabled;
      const mine = ++gen;
      enabled = want;
      saving = true;
      onChange();
      try {
        const data = await api.putLinkPreviewPrefs(want);
        if (mine === gen) apply(data);
        return { ok: true };
      } catch {
        if (mine === gen) enabled = before;
        return { ok: false, error: PREVIEW_NOTICES.saveFailed };
      } finally {
        if (mine === gen) saving = false;
        onChange();
      }
    },
    reset() {
      gen += 1;
      enabled = true;
      available = null;
      loaded = false;
      saving = false;
    },
  };
}
