// Search helpers: modifier hints, and the words to highlight in results.
// Rendering uses the segments as text nodes; nothing here builds HTML.

/** `insert` is what a click on the hint adds to the search box. */
export const SEARCH_HINTS = Object.freeze([
  { token: 'in:#channel', text: 'only that channel', insert: 'in:#' },
  { token: 'in:@person', text: 'only your messages with that person', insert: 'in:@' },
  { token: 'from:@person', text: 'only messages they sent', insert: 'from:@' },
  { token: 'on:YYYY-MM-DD', text: 'sent that day (UTC)', insert: 'on:' },
  { token: 'before:YYYY-MM-DD', text: 'sent before that day', insert: 'before:' },
  { token: 'after:YYYY-MM-DD', text: 'sent after that day', insert: 'after:' },
  { token: 'has:file', text: 'with an attached file', insert: 'has:file ' },
  { token: 'has:link', text: 'with a web link', insert: 'has:link ' },
  { token: 'has:pin', text: 'pinned messages', insert: 'has:pin ' },
  { token: 'has:reaction', text: 'with a reaction', insert: 'has:reaction ' },
].map(Object.freeze));

/** Values the sidecar accepts after `has:`. */
export const HAS_VALUES = Object.freeze(['file', 'link', 'pin', 'reaction']);

/** Longest query the sidecar accepts, in bytes. */
export const MAX_QUERY_BYTES = 1024;

const MODIFIER_RE = /^(in|from|on|before|after|has):/i;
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

/**
 * The `has:` filters of a query: {has: ['link', ...] (deduplicated, in
 * order), unknown: ['image', ...]}. The sidecar answers an unknown value
 * with 400 ("bad search modifier"); quoted text is never a modifier.
 */
export function parseHas(query) {
  const has = [];
  const unknown = [];
  const re = /"[^"]*"?|(\S+)/g;
  const s = String(query || '');
  let m;
  while ((m = re.exec(s)) !== null) {
    const tok = m[1];
    if (!tok || !/^has:/i.test(tok)) continue;
    const v = tok.slice(4).toLowerCase();
    const list = HAS_VALUES.includes(v) ? has : unknown;
    if (!list.includes(v)) list.push(v);
  }
  return { has, unknown };
}

/** A message for a query with an unknown `has:` value, or null. */
export function searchQueryError(query) {
  const { unknown } = parseHas(query);
  if (!unknown.length) return null;
  const bad = unknown[0] ? `has:${unknown[0]}` : 'An empty has:';
  return `${bad} is not a search filter. Use ${HAS_VALUES.map((v) => `has:${v}`).join(', ')}.`;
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
