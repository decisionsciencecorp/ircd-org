// Capability negotiation helpers.

/**
 * Caps this client knows how to use. echo-message is optional (may NAK / be
 * absent). draft/multiline (ircd org mode) needs batch too; it is last so
 * the request is unchanged on servers that do not offer it. draft/channel-rename
 * (org mode) turns a rename into one RENAME line instead of PART + JOIN.
 */
export const WANTED_CAPS = [
  'sasl',
  'message-tags',
  'server-time',
  'account-tag',
  'batch',
  'away-notify',
  'draft/chathistory',
  'echo-message',
  'draft/multiline',
  'draft/channel-rename',
];

/** Parse a CAP LS / ACK value list into Map(name -> value|''). */
export function parseCapList(text) {
  const out = new Map();
  for (const tok of String(text || '').split(' ')) {
    if (!tok) continue;
    const eq = tok.indexOf('=');
    if (eq === -1) out.set(tok, '');
    else out.set(tok.slice(0, eq), tok.slice(eq + 1));
  }
  return out;
}

/** Return the subset of `wanted` that the server advertised, in `wanted` order. */
export function chooseCaps(advertised, wanted = WANTED_CAPS) {
  const adv = advertised instanceof Map ? advertised : parseCapList(advertised);
  const lower = new Map();
  for (const k of adv.keys()) lower.set(k.toLowerCase(), k);
  return wanted.filter((w) => lower.has(w.toLowerCase())).map((w) => lower.get(w.toLowerCase()));
}

/** True when the advertised sasl cap supports PLAIN (no value means unspecified: assume yes). */
export function saslSupportsPlain(advertised) {
  const adv = advertised instanceof Map ? advertised : parseCapList(advertised);
  if (!adv.has('sasl')) return false;
  const v = adv.get('sasl');
  if (!v) return true;
  return v.split(',').some((m) => m.toUpperCase() === 'PLAIN');
}

/**
 * Accumulates CAP LS replies (302 multiline: `CAP * LS * :...` then final `CAP * LS :...`).
 * feed(params) returns the complete Map when the last line arrives, otherwise null.
 */
export function createCapLsCollector() {
  let acc = new Map();
  return {
    feed(params) {
      // params: [target, 'LS', ('*')?, list]
      const more = params.length >= 4 && params[2] === '*';
      const list = params[params.length - 1];
      for (const [k, v] of parseCapList(list)) acc.set(k, v);
      if (more) return null;
      const done = acc;
      acc = new Map();
      return done;
    },
  };
}

/** Apply an ACK list to an enabled set. Leading '-' disables. */
export function applyAck(enabled, list) {
  for (const tok of String(list || '').split(' ')) {
    if (!tok) continue;
    if (tok.startsWith('-')) enabled.delete(tok.slice(1).split('=')[0].toLowerCase());
    else enabled.add(tok.split('=')[0].toLowerCase());
  }
  return enabled;
}
