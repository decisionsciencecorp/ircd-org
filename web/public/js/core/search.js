// Search helpers: modifier hints, and the words to highlight in results.
// Rendering uses the segments as text nodes; nothing here builds HTML.

export const SEARCH_HINTS = Object.freeze([
  { token: 'in:#channel', text: 'only that channel' },
  { token: 'in:@person', text: 'only your messages with that person' },
  { token: 'from:@person', text: 'only messages they sent' },
  { token: 'on:YYYY-MM-DD', text: 'sent that day (UTC)' },
  { token: 'before:YYYY-MM-DD', text: 'sent before that day' },
  { token: 'after:YYYY-MM-DD', text: 'sent after that day' },
]);

/** Longest query the sidecar accepts, in bytes. */
export const MAX_QUERY_BYTES = 1024;

const MODIFIER_RE = /^(in|from|on|before|after):/i;
const WORD_RE = /[\p{L}\p{N}]+/gu;

/**
 * Words and quoted phrases of a query, without modifiers, for highlighting.
 * Longest first so a longer phrase wins over a word inside it.
 */
export function highlightTerms(query) {
  const terms = new Set();
  const re = /"([^"]*)"?|(\S+)/g;
  let m;
  const s = String(query || '');
  while ((m = re.exec(s)) !== null) {
    if (m[1] !== undefined) {
      const phrase = m[1].trim().replace(/\s+/g, ' ');
      if (/[\p{L}\p{N}]/u.test(phrase)) terms.add(phrase.toLowerCase());
    } else if (!MODIFIER_RE.test(m[2])) {
      for (const w of m[2].match(WORD_RE) || []) terms.add(w.toLowerCase());
    }
  }
  return [...terms].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Split `text` into [{text, match}] segments. Terms match whole words,
 * case-insensitively; spaces inside a phrase match any run of spaces.
 */
export function highlightSegments(text, terms) {
  const s = String(text ?? '');
  if (!terms || !terms.length || !s) return s ? [{ text: s, match: false }] : [];
  const alts = terms.map((t) => escapeRe(t).replace(/ /g, '\\s+'));
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alts.join('|')})(?![\\p{L}\\p{N}])`, 'giu');
  const out = [];
  let pos = 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index > pos) out.push({ text: s.slice(pos, m.index), match: false });
    out.push({ text: m[0], match: true });
    pos = m.index + m[0].length;
  }
  if (pos < s.length) out.push({ text: s.slice(pos), match: false });
  return out;
}

/** True when a query is worth sending (the sidecar rejects blank ones). */
export function isSearchable(query) {
  const q = String(query || '').trim();
  return q.length > 0 && new TextEncoder().encode(q).length <= MAX_QUERY_BYTES;
}

/** "#lab" -> "#lab", "@bob" -> "bob" for display. */
export function convDisplay(label) {
  const s = String(label || '');
  return s.startsWith('@') ? s.slice(1) : s;
}
