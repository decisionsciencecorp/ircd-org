// Text handling: outgoing sanitizing and splitting, incoming tokenizing
// (links and @mentions). Pure functions; rendering happens in ui/.

import { encodeBlocksForIrc, hasBlockMarkup } from './format_text.js';
import { byteLength, casefold } from './irc.js';

// ---------------------------------------------------------------- outgoing

// C0 controls, DEL, and C1 controls. CR/LF are handled by line splitting first.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** Remove control characters (including IRC formatting codes) from one line. */
export function stripControls(line) {
  return String(line).replace(CONTROL_RE, '');
}

/**
 * Turn composer text into the lines to send: split on CR/LF, strip control
 * characters, and drop empty or whitespace-only lines.
 */
export function composerLines(text) {
  return String(text)
    .split(/\r\n|\r|\n/)
    .map((l) => stripControls(l).replace(/\s+$/u, ''))
    .filter((l) => l.trim().length > 0);
}

/**
 * Bytes of message text that fit a classic 512-byte relayed line:
 * ":nick!user@host PRIVMSG target :text\r\n". The host is unknown to the
 * client, so a 63-byte host is assumed. Never below 64.
 */
export function maxMessageBytes({ nick = '', user = '', target = '', hostBytes = 63 } = {}) {
  const overhead =
    1 + byteLength(nick) + 1 + byteLength(user || nick) + 1 + hostBytes +
    ' PRIVMSG '.length + byteLength(target) + ' :'.length + 2;
  return Math.max(64, 512 - overhead);
}

/**
 * Split a line into chunks of at most maxBytes UTF-8 bytes, never inside a
 * code point. Prefers to break after a space in the second half of a chunk.
 */
export function splitByBytes(line, maxBytes) {
  if (!(maxBytes >= 4)) throw new Error('maxBytes too small');
  const chars = Array.from(String(line));
  const out = [];
  let i = 0;
  while (i < chars.length) {
    let bytes = 0;
    let j = i;
    let lastSpace = -1;
    while (j < chars.length) {
      const b = byteLength(chars[j]);
      if (bytes + b > maxBytes) break;
      bytes += b;
      if (chars[j] === ' ') lastSpace = j;
      j++;
    }
    if (j < chars.length && lastSpace > i && lastSpace - i >= (j - i) / 2) {
      j = lastSpace + 1; // keep the space at the end of this chunk
    }
    const chunk = chars.slice(i, j).join('').replace(/ +$/, '');
    if (chunk) out.push(chunk);
    i = j;
  }
  return out;
}

/** Composer text -> PRIVMSG payloads (one per line, split to fit).
 *  Fences, quotes, and lists stay one payload so block markup survives IRC. */
export function outgoingMessages(text, maxBytes) {
  if (hasBlockMarkup(text)) {
    const encoded = encodeBlocksForIrc(text);
    if (!encoded.trim()) return [];
    return splitByBytes(encoded, maxBytes);
  }
  const out = [];
  for (const line of composerLines(text)) out.push(...splitByBytes(line, maxBytes));
  return out;
}

// ---------------------------------------------------------------- names

const NICK_CHAR_RE = /[A-Za-z0-9_-]/;

/** Coerce an account name into the ircd nick charset ([A-Za-z0-9_-]). */
export function sanitizeNick(account, maxLen = 30) {
  let n = String(account || '').replace(/[^A-Za-z0-9_-]/g, '_');
  n = n.slice(0, Math.max(1, maxLen));
  return n || 'user';
}

/** True when `nick` uses only the ircd nick charset and is non-empty. */
export function isValidNick(nick, maxLen = 30) {
  return typeof nick === 'string' && nick.length > 0 && nick.length <= maxLen && /^[A-Za-z0-9_-]+$/.test(nick);
}

/**
 * Normalize user input into a channel name: add '#', turn whitespace into '-',
 * drop commas, control characters and extra '#'. Returns '' if nothing is left.
 */
export function normalizeChannelName(input, maxLen = 50) {
  let s = stripControls(String(input || '')).trim();
  s = s.replace(/^#+/, '').replace(/[\s,]+/g, '-').replace(/[#:]/g, '');
  s = s.replace(/^-+|-+$/g, '');
  if (!s) return '';
  return `#${s}`.slice(0, maxLen);
}

// ---------------------------------------------------------------- incoming

/** Remove mIRC formatting codes and other controls from received text. */
export function stripFormatting(text) {
  return String(text)
    .replace(/\u0003(\d{1,2}(,\d{1,2})?)?/g, '')
    .replace(/\u0004[0-9a-fA-F]{6}(,[0-9a-fA-F]{6})?/g, '')
    .replace(CONTROL_RE, '');
}

/** Parse a CTCP ACTION ("\x01ACTION text\x01"). Returns the text or null. */
export function parseAction(text) {
  const m = /^\u0001ACTION(?: (.*?))?\u0001?$/.exec(String(text));
  return m ? m[1] || '' : null;
}

/** True for any other CTCP payload (which the client ignores). */
export function isCtcp(text) {
  return String(text).startsWith('\u0001');
}

function isMentionBoundary(ch) {
  if (ch === undefined) return true;
  if (/\s/u.test(ch)) return true;
  if (NICK_CHAR_RE.test(ch) || ch === '@' || ch === '.') return false;
  return /[\p{P}\p{S}]/u.test(ch);
}

/**
 * Find @mentions: an '@' at the start or after whitespace/punctuation,
 * followed by nick characters [A-Za-z0-9_-]. Email addresses (word@host) and
 * handles like @a@b are not mentions.
 * Returns [{nick, start, end}] where text.slice(start, end) === '@' + nick.
 */
export function findMentions(text) {
  const s = String(text);
  const out = [];
  const re = /@([A-Za-z0-9_-]{1,50})/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (!isMentionBoundary(s[start - 1])) continue;
    const next = s[end];
    if (next === '@') continue;
    if (next !== undefined && NICK_CHAR_RE.test(next)) continue; // over-long nick
    out.push({ nick: m[1], start, end });
  }
  return out;
}

/** True when `text` mentions `nick` (ASCII case-insensitive). */
export function mentionsNick(text, nick) {
  if (!nick) return false;
  const key = casefold(nick);
  return findMentions(text).some((m) => casefold(m.nick) === key);
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'\u0000-\u001f]+/gi;

function trimUrl(raw) {
  let url = raw;
  for (;;) {
    const last = url[url.length - 1];
    if (/[.,;:!?'"*]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')' || last === ']' || last === '}') {
      const open = { ')': '(', ']': '[', '}': '{' }[last];
      const opens = url.split(open).length - 1;
      const closes = url.split(last).length - 1;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    return url;
  }
}

/** Return a safe absolute http(s) href or null. */
export function safeHref(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    return u.href;
  } catch {
    return null;
  }
}

/** Find http(s) URLs: [{href, start, end}]. */
export function findLinks(text) {
  const s = String(text);
  const out = [];
  URL_RE.lastIndex = 0;
  let m;
  while ((m = URL_RE.exec(s)) !== null) {
    const raw = trimUrl(m[0]);
    const href = safeHref(raw);
    if (href) {
      out.push({ href, start: m.index, end: m.index + raw.length });
    }
  }
  return out;
}

/**
 * Tokenize message text for rendering.
 * Returns [{type:'text', text} | {type:'link', text, href} |
 *          {type:'mention', text, nick, self}].
 */
export function tokenize(text, selfNick = null) {
  const s = stripFormatting(text);
  const selfKey = selfNick ? casefold(selfNick) : null;
  const links = findLinks(s);
  const out = [];
  const pushText = (chunk) => {
    if (!chunk) return;
    let pos = 0;
    for (const m of findMentions(chunk)) {
      if (m.start > pos) out.push({ type: 'text', text: chunk.slice(pos, m.start) });
      out.push({
        type: 'mention',
        text: chunk.slice(m.start, m.end),
        nick: m.nick,
        self: selfKey !== null && casefold(m.nick) === selfKey,
      });
      pos = m.end;
    }
    if (pos < chunk.length) out.push({ type: 'text', text: chunk.slice(pos) });
  };
  let pos = 0;
  for (const l of links) {
    pushText(s.slice(pos, l.start));
    out.push({ type: 'link', text: s.slice(l.start, l.end), href: l.href });
    pos = l.end;
  }
  pushText(s.slice(pos));
  return out;
}

// ---------------------------------------------------------------- composer @mention

/**
 * If the caret is inside an "@partial" token, return {start, query} where
 * start is the index of '@'. Otherwise null.
 */
export function activeMentionQuery(text, caret) {
  const s = String(text);
  let i = Math.min(caret, s.length);
  while (i > 0 && NICK_CHAR_RE.test(s[i - 1])) i--;
  if (i === 0 || s[i - 1] !== '@') return null;
  const at = i - 1;
  if (!isMentionBoundary(s[at - 1])) return null;
  return { start: at, query: s.slice(i, caret) };
}

/**
 * Filter candidate nicks by a query: prefix matches first, then substring
 * matches, each alphabetical. Case-insensitive.
 */
export function filterMentionCandidates(nicks, query, limit = 8) {
  const q = casefold(query || '');
  const uniq = [...new Map(nicks.map((n) => [casefold(n), n])).values()];
  const prefix = [];
  const contains = [];
  for (const n of uniq) {
    const k = casefold(n);
    if (k.startsWith(q)) prefix.push(n);
    else if (q && k.includes(q)) contains.push(n);
  }
  const byName = (a, b) => casefold(a).localeCompare(casefold(b));
  return [...prefix.sort(byName), ...contains.sort(byName)].slice(0, limit);
}

/** Replace the "@partial" token [start, caret) with "@nick ". */
export function applyMention(text, caret, start, nick) {
  const s = String(text);
  let end = caret;
  while (end < s.length && NICK_CHAR_RE.test(s[end])) end++;
  const insert = `@${nick} `;
  const rest = s.slice(end).replace(/^ /, '');
  return { text: s.slice(0, start) + insert + rest, caret: start + insert.length };
}
