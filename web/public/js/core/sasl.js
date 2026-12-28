// SASL PLAIN payload building. Pure; does not keep the password anywhere.

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** UTF-8 encode a string to a Uint8Array without relying on globals. */
export function utf8Encode(str) {
  const out = [];
  for (const ch of String(str)) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 63),
        0x80 | ((cp >> 6) & 63),
        0x80 | (cp & 63),
      );
  }
  return Uint8Array.from(out);
}

/** Standard base64 (with padding) of a byte array. */
export function base64Encode(bytes) {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i] << 16;
    out += `${B64[(n >> 18) & 63]}${B64[(n >> 12) & 63]}==`;
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += `${B64[(n >> 18) & 63]}${B64[(n >> 12) & 63]}${B64[(n >> 6) & 63]}=`;
  }
  return out;
}

/** base64("authzid\0authcid\0password"). authzid is left empty. */
export function plainPayload(account, password) {
  const bytes = utf8Encode(`\0${account}\0${password}`);
  return base64Encode(bytes);
}

/**
 * IRCv3 AUTHENTICATE chunking: 400-byte chunks; if the last chunk is exactly
 * 400 bytes (or the payload is empty) a final "+" is sent.
 */
export function authenticateChunks(payload) {
  const chunks = [];
  for (let i = 0; i < payload.length; i += 400) chunks.push(payload.slice(i, i + 400));
  if (payload.length === 0 || payload.length % 400 === 0) chunks.push('+');
  return chunks;
}

/** Numerics that end a SASL attempt with failure. */
export const SASL_FAILURE_NUMERICS = new Set(['902', '904', '905', '906', '908']);
