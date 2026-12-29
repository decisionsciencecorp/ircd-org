// IRC line parsing and serialization (IRCv3 message-tags aware).
// Pure functions: no DOM, no I/O.

/** ASCII casefold (ircd advertises CASEMAPPING=ascii). */
export function casefold(s) {
  return String(s).replace(/[A-Z]/g, (c) => c.toLowerCase());
}

export function isChannelName(name) {
  return typeof name === 'string' && name.startsWith('#');
}

const UNESCAPE = { ':': ';', s: ' ', '\\': '\\', r: '\r', n: '\n' };

/** Unescape an IRCv3 tag value. A lone trailing backslash is dropped. */
export function unescapeTagValue(v) {
  let out = '';
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (c !== '\\') {
      out += c;
      continue;
    }
    i++;
    if (i >= v.length) break; // lone trailing backslash
    const n = v[i];
    out += Object.prototype.hasOwnProperty.call(UNESCAPE, n) ? UNESCAPE[n] : n;
  }
  return out;
}

/** Escape a tag value for the wire. */
export function escapeTagValue(v) {
  return String(v).replace(/[\\; \r\n]/g, (c) => {
    switch (c) {
      case '\\': return '\\\\';
      case ';': return '\\:';
      case ' ': return '\\s';
      case '\r': return '\\r';
      default: return '\\n';
    }
  });
}

/** Parse "nick!user@host" or "server.name". */
export function parsePrefix(prefix) {
  if (!prefix) return { nick: null, user: null, host: null, server: null };
  const bang = prefix.indexOf('!');
  const at = prefix.indexOf('@');
  if (bang === -1 && at === -1) {
    // Bare server name or bare nick. A dot means server.
    if (prefix.includes('.')) return { nick: null, user: null, host: null, server: prefix };
    return { nick: prefix, user: null, host: null, server: null };
  }
  const nickEnd = bang !== -1 ? bang : at;
  const nick = prefix.slice(0, nickEnd);
  let user = null;
  let host = null;
  if (bang !== -1) {
    user = at > bang ? prefix.slice(bang + 1, at) : prefix.slice(bang + 1);
  }
  if (at !== -1) host = prefix.slice(at + 1);
  return { nick, user, host, server: null };
}

function parseTags(block) {
  const tags = {};
  if (!block) return tags;
  for (const part of block.split(';')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq === -1) {
      tags[part] = '';
    } else {
      const key = part.slice(0, eq);
      if (!key) continue;
      tags[key] = unescapeTagValue(part.slice(eq + 1));
    }
  }
  return tags;
}

/**
 * Parse one IRC line (without CRLF). Returns null for an empty or malformed line.
 * Result: {tags, prefix, nick, user, host, server, command, params}
 */
export function parseLine(raw) {
  if (typeof raw !== 'string') return null;
  let line = raw.replace(/[\r\n]+$/, '');
  let i = 0;
  const skipSpaces = () => {
    while (line[i] === ' ') i++;
  };
  let tags = {};
  if (line[i] === '@') {
    const sp = line.indexOf(' ', i);
    if (sp === -1) return null;
    tags = parseTags(line.slice(i + 1, sp));
    i = sp;
    skipSpaces();
  }
  let prefix = null;
  if (line[i] === ':') {
    const sp = line.indexOf(' ', i);
    if (sp === -1) return null;
    prefix = line.slice(i + 1, sp);
    i = sp;
    skipSpaces();
  }
  let sp = line.indexOf(' ', i);
  const command = (sp === -1 ? line.slice(i) : line.slice(i, sp)).toUpperCase();
  if (!command) return null;
  const params = [];
  if (sp !== -1) {
    i = sp;
    for (;;) {
      skipSpaces();
      if (i >= line.length) break;
      if (line[i] === ':') {
        params.push(line.slice(i + 1));
        break;
      }
      sp = line.indexOf(' ', i);
      if (sp === -1) {
        params.push(line.slice(i));
        break;
      }
      params.push(line.slice(i, sp));
      i = sp;
    }
  }
  const p = parsePrefix(prefix);
  return { tags, prefix, nick: p.nick, user: p.user, host: p.host, server: p.server, command, params };
}

/** Split a WebSocket text frame into IRC lines. */
export function splitFrame(text) {
  return String(text)
    .split(/\r\n|\r|\n/)
    .filter((l) => l.length > 0);
}

/**
 * Build a wire line (without CRLF). Throws if a parameter would be unsafe.
 * The last parameter gets a ':' prefix when it needs one (or when `trailing` is set).
 */
export function serializeLine(command, params = [], tags = null, { trailing = false } = {}) {
  if (!/^[A-Za-z]+$|^\d{3}$/.test(command)) throw new Error(`bad command: ${command}`);
  let out = '';
  if (tags && Object.keys(tags).length) {
    const parts = [];
    for (const [k, v] of Object.entries(tags)) {
      if (!/^\+?[A-Za-z0-9\-./]+$/.test(k)) throw new Error(`bad tag key: ${k}`);
      parts.push(v === '' || v === true || v == null ? k : `${k}=${escapeTagValue(v)}`);
    }
    out += `@${parts.join(';')} `;
  }
  out += command;
  params.forEach((raw, idx) => {
    const p = String(raw);
    if (/[\r\n\0]/.test(p)) throw new Error('parameter contains CR, LF, or NUL');
    const last = idx === params.length - 1;
    if (!last) {
      if (p === '' || p.includes(' ') || p.startsWith(':')) {
        throw new Error(`bad middle parameter: ${JSON.stringify(p)}`);
      }
      out += ` ${p}`;
    } else if (trailing || p === '' || p.includes(' ') || p.startsWith(':')) {
      out += ` :${p}`;
    } else {
      out += ` ${p}`;
    }
  });
  return out;
}

/** Parse ISUPPORT tokens from a 005 params list (excluding nick and trailing text). */
export function parseIsupport(params, into = {}) {
  let tokens = params.slice(1, -1);
  // dsc-ircd packs every token into the one trailing param:
  // `005 me :CASEMAPPING=ascii CHANMODES=b,,,ntiA :are supported by this server`.
  const packed = params.length === 2 ? /^([A-Z][A-Z0-9_]*=.*?) :/.exec(params[1]) : null;
  // Only CHANMODES (needed to detect +A archive support) is taken from that
  // form, so the other defaults this client has always used stay in place.
  if (packed) tokens = packed[1].split(' ').filter((t) => t.startsWith('CHANMODES='));
  for (const tok of tokens) {
    if (tok.startsWith('-')) {
      delete into[tok.slice(1)];
      continue;
    }
    const eq = tok.indexOf('=');
    if (eq === -1) into[tok] = true;
    else into[tok.slice(0, eq)] = tok.slice(eq + 1);
  }
  return into;
}

/** UTF-8 byte length of a string. */
export function byteLength(s) {
  let n = 0;
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

/** Parse an IRCv3 server-time value to epoch ms, or null. */
export function parseServerTime(v) {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}
