// File helpers: sizes, image types, upload names, and a cache of blob URLs
// for files fetched with the bearer token. URL.createObjectURL and
// revokeObjectURL are injected so this runs under node:test.

export const INLINE_IMAGE_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** True for the image types the sidecar serves inline. */
export function isInlineImage(file) {
  return Boolean(file && INLINE_IMAGE_TYPES.includes(String(file.mime || '').toLowerCase()));
}

/** "1.4 MB"-style size. */
export function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

const EXT_BY_TYPE = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/** A name for an upload: the file's own name, or one made up for a pasted image. */
export function uploadName(file, now = Date.now()) {
  const name = String(file?.name || '').trim();
  if (name && name !== 'image.png') return name.slice(0, 200);
  const ext = EXT_BY_TYPE[String(file?.type || '').toLowerCase()] || 'png';
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  return `pasted-${stamp}.${ext}`;
}

/** Absolute URL for a file message's text (other clients see a link). */
export function fileMessageUrl(apiUrl, file, location) {
  const base = `${location.protocol}//${location.host}/`;
  const path = String(apiUrl || '/api').replace(/\/+$/, '') + file.url;
  return new URL(path, base).href;
}

/**
 * Cache of object URLs per file id.
 *   get(id) -> url | null (and starts loading when `load` is true)
 *   ensure(id) -> Promise<url>
 *   revokeAll() on sign-out
 */
export function createBlobCache({ fetchBlob, createObjectURL, revokeObjectURL, onChange = () => {} }) {
  const urls = new Map(); // id -> url
  const loading = new Map(); // id -> promise
  const failed = new Set();
  let generation = 0;

  function ensure(id) {
    if (urls.has(id)) return Promise.resolve(urls.get(id));
    if (loading.has(id)) return loading.get(id);
    const gen = generation;
    const p = (async () => {
      try {
        const blob = await fetchBlob(id);
        if (gen !== generation) throw new Error('signed out');
        const u = createObjectURL(blob);
        urls.set(id, u);
        failed.delete(id);
        return u;
      } catch (e) {
        if (gen === generation) failed.add(id);
        throw e;
      } finally {
        if (gen === generation) {
          loading.delete(id);
          onChange();
        }
      }
    })();
    loading.set(id, p);
    p.catch(() => {});
    return p;
  }

  return {
    ensure,
    get(id, { load = true } = {}) {
      if (urls.has(id)) return urls.get(id);
      if (load && !failed.has(id)) ensure(id);
      return null;
    },
    failed: (id) => failed.has(id),
    /** Forget a failure so the next get() tries again. */
    retry(id) {
      failed.delete(id);
    },
    revokeAll() {
      generation += 1;
      for (const u of urls.values()) revokeObjectURL(u);
      urls.clear();
      loading.clear();
      failed.clear();
    },
    get size() {
      return urls.size;
    },
  };
}
