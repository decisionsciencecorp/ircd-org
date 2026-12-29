// Slack-style message formatting. Pure parser; rendering is in ui/.
// Does not replace format.js (timestamps and day grouping).
//
// Inline: *bold* or **bold**, _italic_, ~strike~, `code`.
// Blocks: ``` fences, > quotes, "- " / "1. " lists.
// Links and @mentions are applied later to non-code text leaves.
// Formatting is never parsed inside code.

/** IRC cannot carry CR/LF in a PRIVMSG. Block messages flatten breaks to this. */
export const LINE_SEP = '\u2028';

const FENCE_RE = /^```/;
const QUOTE_RE = /^>\s?/;
const UL_RE = /^-\s+/;
const OL_RE = /^\d+\.\s+/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** True when the composer text needs to stay one IRC payload (fences, quotes, lists). */
export function hasBlockMarkup(text) {
  const s = String(text ?? '').replace(/\u2028/g, '\n');
  if (s.includes('```')) return true;
  return s.split(/\r\n|\r|\n/).some((line) => QUOTE_RE.test(line) || UL_RE.test(line) || OL_RE.test(line));
}

/**
 * Flatten a block-markup composer into one PRIVMSG body.
 * Control characters (except the encoded line breaks) are stripped.
 */
export function encodeBlocksForIrc(text) {
  const flat = String(text ?? '').replace(/\r\n|\r|\n/g, LINE_SEP).replace(CONTROL_RE, '');
  return flat.replace(new RegExp(`${LINE_SEP}+$`), '').replace(new RegExp(`^${LINE_SEP}+`), '');
}

function normalizeIncoming(text) {
  // Keep CR/LF (and encoded U+2028). CONTROL_RE would otherwise eat newlines.
  return String(text ?? '')
    .replace(/\u0003(\d{1,2}(,\d{1,2})?)?/g, '')
    .replace(/\u0004[0-9a-fA-F]{6}(,[0-9a-fA-F]{6})?/g, '')
    .replace(/\r\n|\r/g, '\n')
    .replace(/\u2028/g, '\n')
    .replace(/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
}

function isFence(line) {
  return FENCE_RE.test(line);
}

function isQuote(line) {
  return QUOTE_RE.test(line);
}

function isUl(line) {
  return UL_RE.test(line);
}

function isOl(line) {
  return OL_RE.test(line);
}

/**
 * Parse message text into blocks.
 * Returns [{type:'p'|'quote'|'ul'|'ol'|'pre', ...}].
 */
export function parseFormatted(text) {
  const src = normalizeIncoming(text);
  if (!src) return [];
  const lines = src.split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isFence(line)) {
      const body = [];
      i += 1;
      while (i < lines.length && !isFence(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && isFence(lines[i])) i += 1;
      blocks.push({ type: 'pre', text: body.join('\n') });
      continue;
    }
    if (isQuote(line)) {
      const quoted = [];
      while (i < lines.length && isQuote(lines[i])) {
        quoted.push(lines[i].replace(QUOTE_RE, ''));
        i += 1;
      }
      blocks.push({ type: 'quote', text: quoted.join('\n') });
      continue;
    }
    if (isUl(line)) {
      const items = [];
      while (i < lines.length && isUl(lines[i])) {
        items.push(lines[i].replace(UL_RE, ''));
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }
    if (isOl(line)) {
      const items = [];
      while (i < lines.length && isOl(lines[i])) {
        items.push(lines[i].replace(OL_RE, ''));
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }
    const para = [];
    while (
      i < lines.length &&
      !isFence(lines[i]) &&
      !isQuote(lines[i]) &&
      !isUl(lines[i]) &&
      !isOl(lines[i])
    ) {
      para.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'p', text: para.join('\n') });
  }
  return blocks;
}

function takeDelimited(s, start, delim) {
  const n = delim.length;
  if (s.slice(start, start + n) !== delim) return null;
  const from = start + n;
  const end = s.indexOf(delim, from);
  if (end < 0 || end === from) return null;
  return { inner: s.slice(from, end), next: end + n };
}

function italicAt(s, start) {
  if (s[start] !== '_') return null;
  const prev = start === 0 ? '' : s[start - 1];
  if (prev && /[A-Za-z0-9]/u.test(prev)) return null;
  const end = s.indexOf('_', start + 1);
  if (end < 0 || end === start + 1) return null;
  const after = s[end + 1];
  if (after && /[A-Za-z0-9]/u.test(after)) return null;
  return { inner: s.slice(start + 1, end), next: end + 1 };
}

/**
 * Parse inline markup. Code is a leaf. Other leaves are {type:'text'}.
 * Returns [{type, text?, children?}].
 */
export function parseInlines(text) {
  const s = String(text ?? '');
  const out = [];
  let i = 0;
  let buf = '';
  const flush = () => {
    if (!buf) return;
    out.push({ type: 'text', text: buf });
    buf = '';
  };
  while (i < s.length) {
    if (s[i] === '`') {
      const code = takeDelimited(s, i, '`');
      if (code) {
        flush();
        out.push({ type: 'code', text: code.inner });
        i = code.next;
        continue;
      }
    }
    if (s[i] === '*' && s[i + 1] === '*') {
      const bold = takeDelimited(s, i, '**');
      if (bold) {
        flush();
        out.push({ type: 'bold', children: parseInlines(bold.inner) });
        i = bold.next;
        continue;
      }
    }
    if (s[i] === '*') {
      const bold = takeDelimited(s, i, '*');
      if (bold) {
        flush();
        out.push({ type: 'bold', children: parseInlines(bold.inner) });
        i = bold.next;
        continue;
      }
    }
    const ital = italicAt(s, i);
    if (ital) {
      flush();
      out.push({ type: 'italic', children: parseInlines(ital.inner) });
      i = ital.next;
      continue;
    }
    if (s[i] === '~') {
      const strike = takeDelimited(s, i, '~');
      if (strike) {
        flush();
        out.push({ type: 'strike', children: parseInlines(strike.inner) });
        i = strike.next;
        continue;
      }
    }
    buf += s[i];
    i += 1;
  }
  flush();
  return out;
}
