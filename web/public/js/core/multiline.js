// Multi-line messages: IRCv3 `draft/multiline` (ircd org mode).
//
// A client with both `batch` and `draft/multiline` sends one message as
//   @<client tags> BATCH +<ref> draft/multiline <target>
//   @batch=<ref> PRIVMSG <target> :<line>
//   @batch=<ref>;draft/multiline-concat PRIVMSG <target> :<rest of that line>
//   BATCH -<ref>
// The message's value is the lines joined by LF, except that a concat line
// is appended to the one before it with nothing in between. Blank lines are
// kept. Receiving works the same way, also nested inside a CHATHISTORY
// batch (the opening line then carries `@batch=<chathistory ref>`).
// See ircd docs/protocol.md "Multiline messages". Pure functions, no I/O.

import { byteLength, serializeLine } from './irc.js';

export const MULTILINE_CAP = 'draft/multiline';
export const MULTILINE_BATCH = 'draft/multiline';
export const CONCAT_TAG = 'draft/multiline-concat';
/** ircd's advertised defaults (`draft/multiline=max-bytes=16384,max-lines=200`). */
export const DEFAULT_MAX_BYTES = 16384;
export const DEFAULT_MAX_LINES = 200;
/** Text bytes per wire line: the server replays history in 350-byte pieces too. */
export const WIRE_LINE_BYTES = 350;
/** Receive-side guard: an open batch keeps at most this much. */
const RECV_MAX_LINES = 1000;
const RECV_MAX_BYTES = 64 * 1024;

// C0 controls (LF is handled by line splitting first), DEL, and C1 controls.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Limits from the capability value `max-bytes=16384,max-lines=200`.
 * A missing or bad max-bytes falls back to ircd's default; a missing
 * max-lines means no line limit.
 */
export function parseMultilineCap(value) {
  const out = { maxBytes: DEFAULT_MAX_BYTES, maxLines: Infinity };
  for (const part of String(value || '').split(',')) {
    const [k, v] = part.split('=');
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) continue;
    if (k === 'max-bytes') out.maxBytes = n;
    else if (k === 'max-lines') out.maxLines = n;
  }
  return out;
}

/**
 * Composer text as one multi-line value: CR/LF (and the old U+2028
 * encoding) become LF, control characters are dropped, trailing spaces on
 * each line are trimmed, and blank lines at the start and end are removed.
 * Blank lines between paragraphs stay. Whitespace-only text gives ''.
 */
export function normalizeMultiline(text) {
  const joined = String(text ?? '')
    .replace(/\r\n|\r|\u2028/g, '\n')
    .split('\n')
    .map((l) => l.replace(CONTROL_RE, '').replace(/\s+$/u, ''))
    .join('\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '');
  return joined.trim() ? joined : '';
}

/**
 * Split one line into wire pieces of at most `maxBytes` UTF-8 bytes, never
 * inside a code point, preferably after a space in the second half (the
 * space ends the first piece). The pieces join back to exactly `line`.
 * A whitespace-only piece is folded into the one before it, because a
 * concat line may not be blank.
 */
export function splitWireLine(line, maxBytes = WIRE_LINE_BYTES) {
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
    if (j < chars.length && lastSpace > i && lastSpace - i >= (j - i) / 2) j = lastSpace + 1;
    const piece = chars.slice(i, j).join('');
    if (out.length && !piece.trim()) out[out.length - 1] += piece;
    else out.push(piece);
    i = j;
  }
  return out;
}

/**
 * Plan a multi-line send. `text` is normalized first.
 * Returns {text, lines: [{text, concat}], bytes, lineCount, overBytes,
 * overLines, ok, empty}. `text` is the exact value the server will store
 * and echo back.
 */
export function multilinePlan(text, { maxBytes = DEFAULT_MAX_BYTES, maxLines = DEFAULT_MAX_LINES, lineBytes = WIRE_LINE_BYTES } = {}) {
  const value = normalizeMultiline(text);
  const lines = [];
  if (value) {
    for (const seg of value.split('\n')) {
      if (!seg) {
        lines.push({ text: '', concat: false });
        continue;
      }
      splitWireLine(seg, lineBytes).forEach((piece, i) => lines.push({ text: piece, concat: i > 0 }));
    }
  }
  const bytes = byteLength(value);
  const overBytes = Math.max(0, bytes - maxBytes);
  const overLines = Math.max(0, lines.length - maxLines);
  return {
    text: value,
    lines,
    bytes,
    lineCount: lines.length,
    overBytes,
    overLines,
    empty: !value,
    ok: Boolean(value) && !overBytes && !overLines,
  };
}

/** True when `value` (normalized) needs a batch: a line break, or longer than one line. */
export function needsBatch(value, singleLineBytes) {
  return String(value).includes('\n') || byteLength(value) > singleLineBytes;
}

const fmt = (n) => Number(n).toLocaleString('en-US');

/** What the composer says when a plan is over the server's limits. */
export function overLimitMessage(plan, { maxBytes = DEFAULT_MAX_BYTES, maxLines = DEFAULT_MAX_LINES } = {}) {
  if (plan.overBytes) {
    // Plain ASCII: a byte is a character, which reads better.
    const unit = plan.bytes === plan.text.length ? 'characters' : 'bytes';
    return `This message is ${fmt(plan.overBytes)} ${unit} over the limit of ${fmt(maxBytes)}. Shorten it to send it.`;
  }
  if (plan.overLines) {
    return `This message is ${fmt(plan.overLines)} ${plan.overLines === 1 ? 'line' : 'lines'} over the limit of ${fmt(maxLines)}. Shorten it to send it.`;
  }
  return '';
}

/**
 * Wire lines for one batch: the opening BATCH (with the message's client
 * tags), one PRIVMSG/NOTICE per planned line, and the closing BATCH.
 */
export function batchLines(ref, command, target, plan, tags = null) {
  const out = [serializeLine('BATCH', [`+${ref}`, MULTILINE_BATCH, target], tags)];
  for (const l of plan.lines) {
    const t = l.concat ? { batch: ref, [CONCAT_TAG]: '' } : { batch: ref };
    out.push(serializeLine(command, [target, l.text], t, { trailing: true }));
  }
  out.push(serializeLine('BATCH', [`-${ref}`]));
  return out;
}

/** Join received batch lines: LF between lines, nothing before a concat line. */
export function combineLines(lines) {
  let out = '';
  lines.forEach((l, i) => {
    out += i === 0 || l.concat ? l.text : `\n${l.text}`;
  });
  return out;
}

const FAIL_TEXT = {
  MULTILINE_MAX_BYTES: (n) => `That message is too long for the server${n ? ` (at most ${fmt(n)} bytes)` : ''}. It was not sent.`,
  MULTILINE_MAX_LINES: (n) => `That message has too many lines for the server${n ? ` (at most ${fmt(n)})` : ''}. It was not sent.`,
};

/**
 * The text for `FAIL BATCH <code> ...` (params after the command), or
 * null when it is not a multiline failure.
 */
export function multilineFailText(params) {
  const code = String(params[1] || '').toUpperCase();
  if (!code.startsWith('MULTILINE_')) return null;
  if (FAIL_TEXT[code]) {
    const n = Number(params[2]);
    return FAIL_TEXT[code](Number.isInteger(n) && n > 0 ? n : 0);
  }
  const reason = String(params[params.length - 1] || '').trim();
  return `The server refused that multi-line message${reason ? `: ${reason}` : ''}. It was not sent.`;
}

/**
 * Reassembles incoming `draft/multiline` batches into one message.
 * feed(msg) takes a parsed line (irc.js parseLine) and returns:
 *   null                      - not part of a multiline batch; handle as usual
 *   {message: null}           - consumed (an opening line or a batch line)
 *   {message}                 - the batch closed: a synthetic PRIVMSG/NOTICE
 *                               with the opening line's tags and prefix and
 *                               the combined text as its last parameter
 */
export function createMultilineAssembler() {
  const open = new Map();

  function start(msg) {
    const ref = msg.params[0].slice(1);
    if (!ref) return null;
    open.set(ref, { head: msg, target: msg.params[2] || '', lines: [], bytes: 0, command: null });
    return { message: null };
  }

  function finish(ref) {
    const b = open.get(ref);
    open.delete(ref);
    if (!b.lines.length || !b.command) return { message: null };
    const h = b.head;
    return {
      message: {
        tags: { ...h.tags },
        prefix: h.prefix,
        nick: h.nick,
        user: h.user,
        host: h.host,
        server: h.server,
        command: b.command,
        params: [b.target, combineLines(b.lines)],
      },
    };
  }

  return {
    feed(msg) {
      if (!msg) return null;
      const p = msg.params || [];
      if (msg.command === 'BATCH') {
        const ref = String(p[0] || '');
        if (ref.startsWith('+') && String(p[1] || '').toLowerCase() === MULTILINE_BATCH) return start(msg);
        if (ref.startsWith('-') && open.has(ref.slice(1))) return finish(ref.slice(1));
        return null;
      }
      const ref = msg.tags && msg.tags.batch;
      if (!ref || !open.has(ref)) return null;
      const b = open.get(ref);
      if (msg.command !== 'PRIVMSG' && msg.command !== 'NOTICE') return { message: null };
      const text = p[1] ?? '';
      if (b.lines.length >= RECV_MAX_LINES || b.bytes + text.length > RECV_MAX_BYTES) return { message: null };
      if (!b.command) b.command = msg.command;
      if (!b.target) b.target = p[0] || '';
      b.lines.push({ text, concat: Object.prototype.hasOwnProperty.call(msg.tags, CONCAT_TAG) });
      b.bytes += text.length;
      return { message: null };
    },
    /** Open batches (for tests). */
    get pending() {
      return open.size;
    },
    /** Drop everything (disconnect). */
    reset() {
      open.clear();
    },
  };
}

/** One line for a list or a notification: line breaks become spaces. */
export function flattenText(text) {
  return String(text ?? '')
    .replace(/[ \t]*(?:\r\n|\r|\n|\u2028)+[ \t]*/g, ' ')
    .trim();
}
