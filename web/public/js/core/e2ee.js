// End-to-end encrypted 1:1 DMs, slice 1 (docs/dev/e2ee-design.md).
//
// WebCrypto and IndexedDB only: no dependencies, no build step. Everything
// here takes `subtle` (crypto.subtle) and a key store, so node:test runs it
// with Node's WebCrypto and an in-memory store.
//
// Keys (all P-256):
// - account key (ECDSA): signs the account's device list. Copied to each
//   linked device (so it is extractable), never sent anywhere except
//   encrypted to a new device of the same account.
// - device keys: one ECDH pair (receives message keys) and one ECDSA pair
//   (signs every message the device sends). Private halves are created
//   non-extractable: page script can use them but cannot read their bytes.
// - message key (AES-256-GCM): random per message, wrapped once per
//   recipient device with a key derived by HKDF from ECDH(ephemeral, device).
//
// Wire text of an encrypted PRIVMSG (tagged +dsc/e2e=1):
//   [encrypted message, open Toight to read] dsce1.<base64url envelope>
// Envelope bytes, in order:
//   version (1) | sender device id (12) | ephemeral public key (65) |
//   n (1) | n x (device id (12) | wrapped message key (48)) | nonce (12) |
//   AES-GCM ciphertext (plaintext + 16) | ECDSA signature (64)
// The context "toight-e2ee-v1\ndm\n<sender>\n<recipient>\n" is the
// associated data of the ciphertext and of every wrap, and is signed with
// the envelope, so an envelope cannot be replayed into another DM.
// Plaintext: JSON {v: 1, t: text, id: <random id>, e?: <id of the message
// an edit replaces>}.
//
// The server can always cause a warning (it can drop or swap keys), but it
// cannot read a message or add a device to someone's account: devices are
// trusted only through the account key a client pinned.

export const E2E_TAG = '+dsc/e2e';
export const STATE_TAG = '+dsc/e2e-state';
export const PREFIX = '[encrypted message, open Toight to read] ';
export const MARK = 'dsce1.';
export const VERSION = 1;
/** Largest plaintext JSON, in bytes: keeps one envelope inside one IRC line. */
export const MAX_PLAINTEXT_BYTES = 4096;
/** Most devices per account (the sidecar's `[e2ee] max_devices` cap). */
export const MAX_DEVICES = 10;
/** A cached device list older than this is refreshed before sending. */
export const KEYS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DEVICE_ID_BYTES = 12;

const ID_LEN = DEVICE_ID_BYTES;
const POINT_LEN = 65;
const WRAP_LEN = 48;
const NONCE_LEN = 12;
const SIG_LEN = 64;
const TAG_LEN = 16;
const HEADER_FIXED = 1 + ID_LEN + POINT_LEN + 1;

const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };

/** Reasons a message cannot be read, with the words the UI shows. */
export const REASONS = Object.freeze({
  'not-for-device': 'This message was not encrypted for this device (sent before it was added, or after it was removed).',
  damaged: 'The encrypted message is damaged or incomplete.',
  signature: 'The message signature does not check, so it is not shown.',
  version: 'This message uses an encryption version this app does not know.',
  'unknown-sender': "The sender's device is not in their verified device list.",
  'no-keys': 'Encryption is not set up on this device.',
  'key-changed': "The sender's security key changed. Review the change to read new messages.",
  context: 'This message belongs to another conversation.',
});

export const CANNOT_READ = 'This message cannot be read on this device';

export class E2eeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'E2eeError';
    this.code = code;
  }
}

// ---------------------------------------------------------------- bytes

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

export const utf8 = (s) => enc.encode(String(s));

export function b64url(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < b.length; i++) bin += String.fromCharCode(b[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decode unpadded base64url; null for anything else. */
export function unb64url(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return b64url(out) === s ? out : null;
  } catch {
    return null;
  }
}

function concat(...parts) {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}

function equalBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

export function byteLength(s) {
  return utf8(s).length;
}

function randomBytes(n, rand) {
  const b = new Uint8Array(n);
  (rand || globalThis.crypto).getRandomValues(b);
  return b;
}

/** A device id: 16 base64url characters (12 random bytes). */
export function isDeviceId(s) {
  return typeof s === 'string' && /^[A-Za-z0-9_-]{16}$/.test(s);
}

/** A public key as published: base64url of a 65-byte uncompressed point. */
export function isPublicKey(s) {
  const b = unb64url(s);
  return Boolean(b && b.length === POINT_LEN && b[0] === 4);
}

// ---------------------------------------------------------------- statements

/** The bytes the account key signs for one device (sidecar e2ee.rs). */
export function deviceStatement(account, generation, id, ecdh, sign) {
  return `toight-e2ee-device-v1\n${String(account).toLowerCase()}\n${generation}\n${id}\n${ecdh}\n${sign}`;
}

/** The bytes the account key signs for a device list (ids sorted). */
export function listStatement(account, generation, version, accountKey, ids) {
  const sorted = [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `toight-e2ee-list-v1\n${String(account).toLowerCase()}\n${generation}\n${version}\n${accountKey}\n${sorted.join(',')}`;
}

/** Associated data that binds an envelope to one DM, both ways named. */
export function dmContext(sender, recipient) {
  return utf8(`toight-e2ee-v1\ndm\n${String(sender).toLowerCase()}\n${String(recipient).toLowerCase()}\n`);
}

// ---------------------------------------------------------------- keys

export async function exportPublic(subtle, key) {
  return b64url(new Uint8Array(await subtle.exportKey('raw', key)));
}

export async function importVerifyKey(subtle, b64) {
  const raw = unb64url(b64);
  if (!raw || raw.length !== POINT_LEN) throw new E2eeError('damaged', 'bad public key');
  return subtle.importKey('raw', raw, ECDSA, true, ['verify']);
}

export async function importEcdhKey(subtle, b64) {
  const raw = typeof b64 === 'string' ? unb64url(b64) : b64;
  if (!raw || raw.length !== POINT_LEN) throw new E2eeError('damaged', 'bad public key');
  return subtle.importKey('raw', raw, ECDH, true, []);
}

/** This device's keys. Private halves are not extractable. */
export async function generateDevice(subtle, { rand = null, label = '' } = {}) {
  const ecdh = await subtle.generateKey(ECDH, false, ['deriveBits']);
  const sign = await subtle.generateKey(ECDSA, false, ['sign', 'verify']);
  return {
    id: b64url(randomBytes(DEVICE_ID_BYTES, rand)),
    ecdh,
    sign,
    ecdhPub: await exportPublic(subtle, ecdh.publicKey),
    signPub: await exportPublic(subtle, sign.publicKey),
    label: String(label || '').slice(0, 64),
  };
}

/** A new account key (extractable: linking copies it to new devices). */
export async function generateAccountKey(subtle) {
  const pair = await subtle.generateKey(ECDSA, true, ['sign', 'verify']);
  return { privateKey: pair.privateKey, publicKey: await exportPublic(subtle, pair.publicKey) };
}

export async function signText(subtle, privateKey, text) {
  return b64url(new Uint8Array(await subtle.sign(SIGN, privateKey, utf8(text))));
}

export async function verifyText(subtle, publicB64, text, sigB64) {
  const sig = unb64url(sigB64);
  if (!sig || sig.length !== SIG_LEN) return false;
  try {
    const key = await importVerifyKey(subtle, publicB64);
    return await subtle.verify(SIGN, key, sig, utf8(text));
  } catch {
    return false;
  }
}

/** The public half (base64url) of an extractable ECDSA private key. */
export async function publicOfPrivate(subtle, privateKey) {
  const jwk = await subtle.exportKey('jwk', privateKey);
  const x = unb64url(jwk.x);
  const y = unb64url(jwk.y);
  if (!x || !y || x.length !== 32 || y.length !== 32) throw new E2eeError('damaged', 'bad account key');
  return b64url(concat(new Uint8Array([4]), x, y));
}

/** A device entry signed by the account key, as `PUT /v1/e2ee/identity` and `POST /v1/e2ee/devices` take it. */
export async function signedDevice(subtle, { account, generation, accountPriv, device }) {
  const id = device.id;
  const ecdh = device.ecdhPub ?? device.ecdh;
  const sign = device.signPub ?? device.sign;
  const sig = await signText(subtle, accountPriv, deviceStatement(account, generation, id, ecdh, sign));
  return { id, ecdh, sign, label: String(device.label || ''), sig };
}

/**
 * Check a `GET /v1/e2ee/keys/{account}` answer: every device is signed by
 * the account key, and the list signature covers exactly those devices.
 * {ok: true, account, accountKey, generation, listVersion, devices} or
 * {ok: false, reason: 'none' | 'damaged' | 'signature'}.
 */
export async function verifyKeys(subtle, keys, account = null) {
  const name = String(account ?? keys?.account ?? '').toLowerCase();
  if (!keys || !keys.account_key) return { ok: false, reason: 'none' };
  if (!name || String(keys.account || '').toLowerCase() !== name) return { ok: false, reason: 'damaged' };
  const accountKey = keys.account_key;
  const generation = Number(keys.generation);
  const listVersion = Number(keys.list_version);
  if (!isPublicKey(accountKey) || !Number.isSafeInteger(generation) || !Number.isSafeInteger(listVersion)) {
    return { ok: false, reason: 'damaged' };
  }
  const devices = [];
  for (const d of Array.isArray(keys.devices) ? keys.devices : []) {
    if (!d || !isDeviceId(d.id) || !isPublicKey(d.ecdh) || !isPublicKey(d.sign)) return { ok: false, reason: 'damaged' };
    const ok = await verifyText(subtle, accountKey, deviceStatement(name, generation, d.id, d.ecdh, d.sign), d.sig);
    if (!ok) return { ok: false, reason: 'signature' };
    devices.push({ id: d.id, ecdh: d.ecdh, sign: d.sign, label: String(d.label || ''), createdAt: Number(d.created_at) || 0 });
  }
  if (devices.length > MAX_DEVICES) return { ok: false, reason: 'damaged' };
  const ids = devices.map((d) => d.id);
  const listOk = await verifyText(subtle, accountKey, listStatement(name, generation, listVersion, accountKey, ids), keys.list_sig);
  if (!listOk) return { ok: false, reason: 'signature' };
  return { ok: true, account: name, accountKey, generation, listVersion, devices };
}

// ---------------------------------------------------------------- pinning

/**
 * Trust on first use. Compare verified keys with the stored pin:
 * - 'new': nothing pinned yet; `pin` is the pin to store.
 * - 'same': same account key, list not older than the newest seen; `pin` updated.
 * - 'rollback': same key, but an older device list than one already seen
 *   (a restored backup or a replay): refuse it, keep the pin.
 * - 'changed': a different account key: pause until the person accepts.
 */
export function checkPin(pin, verified, now = Date.now()) {
  if (!verified || !verified.ok) return { status: 'invalid', pin };
  if (!pin || !pin.accountKey) {
    return {
      status: 'new',
      pin: { accountKey: verified.accountKey, generation: verified.generation, listVersion: verified.listVersion, verified: false, pinnedAt: now },
    };
  }
  if (pin.accountKey !== verified.accountKey) return { status: 'changed', pin };
  if (verified.listVersion < (pin.listVersion || 0)) return { status: 'rollback', pin };
  return { status: 'same', pin: { ...pin, listVersion: Math.max(pin.listVersion || 0, verified.listVersion) } };
}

/** Accept a changed key: the new key is pinned, unverified. */
export function acceptPin(verified, now = Date.now()) {
  return { accountKey: verified.accountKey, generation: verified.generation, listVersion: verified.listVersion, verified: false, pinnedAt: now };
}

// ---------------------------------------------------------------- codes

async function digest(subtle, text) {
  return new Uint8Array(await subtle.digest('SHA-256', utf8(text)));
}

function digits(bytes, n) {
  let v = 0n;
  for (const b of bytes.slice(0, 8)) v = (v << 8n) | BigInt(b);
  return (v % 10n ** BigInt(n)).toString().padStart(n, '0');
}

/**
 * The security code of a DM: 12 digits from both account keys, the same on
 * both sides. People who compare it in person can mark the DM verified.
 */
export async function securityCode(subtle, a, aKey, b, bKey) {
  const parts = [`${String(a).toLowerCase()}:${aKey}`, `${String(b).toLowerCase()}:${bKey}`].sort();
  const d = digits(await digest(subtle, `toight-e2ee-safety-v1\n${parts.join('\n')}`), 12);
  return `${d.slice(0, 4)} ${d.slice(4, 8)} ${d.slice(8)}`;
}

/**
 * The link code both devices show: from the new device's public keys and
 * the account key each side sees. If the server swapped either, they differ.
 */
export async function linkCode(subtle, account, accountKey, deviceId, ecdh, sign) {
  const d = digits(
    await digest(subtle, `toight-e2ee-link-v1\n${String(account).toLowerCase()}\n${accountKey}\n${deviceId}\n${ecdh}\n${sign}`),
    6,
  );
  return `${d.slice(0, 3)} ${d.slice(3)}`;
}

// ---------------------------------------------------------------- envelope

async function wrapKey(subtle, ephPriv, ephPubRaw, deviceEcdhPub, deviceId) {
  const peer = await importEcdhKey(subtle, deviceEcdhPub);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: peer }, ephPriv, 256);
  return kekFrom(subtle, bits, ephPubRaw, `toight-e2ee-v1 wrap ${deviceId}`);
}

async function kekFrom(subtle, bits, salt, info) {
  const ikm = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: utf8(info) },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Whether `text` is an envelope on the wire (prefix + mark). */
export function isEnvelopeText(text) {
  return typeof text === 'string' && text.startsWith(PREFIX + MARK);
}

export function plaintextBytes(payload) {
  return byteLength(JSON.stringify(payload));
}

/**
 * Encrypt `payload` (an object) for `recipients` ([{id, ecdh}], every
 * device of both accounts) and sign it with `device` ({id, sign: {privateKey}}).
 * Returns the wire text.
 */
export async function seal(subtle, { sender, recipient, device, recipients, payload, rand = null }) {
  const plain = utf8(JSON.stringify(payload));
  if (plain.length > MAX_PLAINTEXT_BYTES) throw new E2eeError('too-long', 'This message is too long to send encrypted. Split it up.');
  const list = [];
  const seen = new Set();
  for (const r of recipients || []) {
    if (!r || !isDeviceId(r.id) || seen.has(r.id)) continue;
    seen.add(r.id);
    list.push(r);
  }
  if (!list.length || list.length > 2 * MAX_DEVICES) throw new E2eeError('no-devices', 'No devices can read this message.');
  const context = dmContext(sender, recipient);
  const eph = await subtle.generateKey(ECDH, false, ['deriveBits']);
  const ephPub = new Uint8Array(await subtle.exportKey('raw', eph.publicKey));
  const msgKeyRaw = randomBytes(32, rand);
  const wraps = [];
  for (const r of list) {
    const kek = await wrapKey(subtle, eph.privateKey, ephPub, r.ecdh, r.id);
    const wrapped = new Uint8Array(
      await subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(NONCE_LEN), additionalData: context }, kek, msgKeyRaw),
    );
    wraps.push(concat(unb64url(r.id), wrapped));
  }
  const nonce = randomBytes(NONCE_LEN, rand);
  const header = concat(new Uint8Array([VERSION]), unb64url(device.id), ephPub, new Uint8Array([list.length]), ...wraps, nonce);
  const msgKey = await subtle.importKey('raw', msgKeyRaw, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(
    await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: concat(context, header) }, msgKey, plain),
  );
  msgKeyRaw.fill(0);
  const body = concat(header, ct);
  const sig = new Uint8Array(await subtle.sign(SIGN, device.sign.privateKey, concat(context, body)));
  return PREFIX + MARK + b64url(concat(body, sig));
}

/** Split an envelope into its parts, or null when malformed. */
export function parseEnvelope(text) {
  if (!isEnvelopeText(text)) return null;
  const bytes = unb64url(text.slice(PREFIX.length + MARK.length));
  if (!bytes || bytes.length < HEADER_FIXED) return null;
  const version = bytes[0];
  const n = bytes[HEADER_FIXED - 1];
  const wrapsEnd = HEADER_FIXED + n * (ID_LEN + WRAP_LEN);
  const headerEnd = wrapsEnd + NONCE_LEN;
  if (bytes.length < headerEnd + TAG_LEN + SIG_LEN) return { version, bytes, damaged: true };
  const wraps = [];
  for (let i = 0; i < n; i++) {
    const at = HEADER_FIXED + i * (ID_LEN + WRAP_LEN);
    wraps.push({ id: b64url(bytes.slice(at, at + ID_LEN)), wrapped: bytes.slice(at + ID_LEN, at + ID_LEN + WRAP_LEN) });
  }
  return {
    version,
    bytes,
    senderDevice: b64url(bytes.slice(1, 1 + ID_LEN)),
    ephPub: bytes.slice(1 + ID_LEN, 1 + ID_LEN + POINT_LEN),
    wraps,
    header: bytes.slice(0, headerEnd),
    nonce: bytes.slice(wrapsEnd, headerEnd),
    ciphertext: bytes.slice(headerEnd, bytes.length - SIG_LEN),
    signed: bytes.slice(0, bytes.length - SIG_LEN),
    sig: bytes.slice(bytes.length - SIG_LEN),
  };
}

/**
 * Decrypt wire text on this device.
 * `device`: {id, ecdh: {privateKey}}; `senderDevices`: [{id, sign}] from the
 * sender's verified device list. Never returns text for a bad signature
 * or a damaged envelope.
 * {ok: true, payload, senderDevice} | {ok: false, reason}
 */
export async function open(subtle, { text, sender, recipient, device, senderDevices }) {
  const env = parseEnvelope(text);
  if (!env) return { ok: false, reason: 'damaged' };
  if (env.version !== VERSION) return { ok: false, reason: 'version' };
  if (env.damaged) return { ok: false, reason: 'damaged' };
  const signer = (senderDevices || []).find((d) => d.id === env.senderDevice);
  if (!signer) return { ok: false, reason: 'unknown-sender' };
  const context = dmContext(sender, recipient);
  let sigOk = false;
  try {
    const key = await importVerifyKey(subtle, signer.sign);
    sigOk = await subtle.verify(SIGN, key, env.sig, concat(context, env.signed));
  } catch {
    sigOk = false;
  }
  // A wrong sender, recipient, or conversation changes the signed context.
  if (!sigOk) return { ok: false, reason: 'signature' };
  const mine = env.wraps.find((w) => w.id === device.id);
  if (!mine) return { ok: false, reason: 'not-for-device' };
  try {
    const ephKey = await importEcdhKey(subtle, env.ephPub);
    const bits = await subtle.deriveBits({ name: 'ECDH', public: ephKey }, device.ecdh.privateKey, 256);
    const kek = await kekFrom(subtle, bits, env.ephPub, `toight-e2ee-v1 wrap ${device.id}`);
    const raw = await subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(NONCE_LEN), additionalData: context }, kek, mine.wrapped);
    const msgKey = await subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    const plain = await subtle.decrypt(
      { name: 'AES-GCM', iv: env.nonce, additionalData: concat(context, env.header) },
      msgKey,
      env.ciphertext,
    );
    const payload = JSON.parse(dec.decode(new Uint8Array(plain)));
    if (!payload || payload.v !== 1 || typeof payload.t !== 'string' || typeof payload.id !== 'string') {
      return { ok: false, reason: 'damaged' };
    }
    if (payload.e !== undefined && typeof payload.e !== 'string') return { ok: false, reason: 'damaged' };
    return { ok: true, payload, senderDevice: env.senderDevice };
  } catch {
    return { ok: false, reason: 'damaged' };
  }
}

/** A random id for a message's plaintext (edits name the one they replace). */
export function innerId(rand = null) {
  return b64url(randomBytes(12, rand));
}

/** The plaintext object of a new message, or of an edit of `replaces`. */
export function makePayload(text, { replaces = null, rand = null } = {}) {
  const p = { v: 1, t: String(text), id: innerId(rand) };
  if (replaces) p.e = replaces;
  return p;
}

/**
 * The id that ties a message to its edits: an original's own `id`, or the
 * `e` an edit carries (an edited message is served as its latest edit).
 */
export const rootId = (payload) => (payload && (payload.e || payload.id)) || null;

// ---------------------------------------------------------------- linking

/** Encrypt the account private key to a new device's ECDH key (an opaque blob for the sidecar). */
export async function sealAccountKey(subtle, { account, accountKey, accountPriv, deviceId, deviceEcdh, rand = null }) {
  const pkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', accountPriv));
  const eph = await subtle.generateKey(ECDH, false, ['deriveBits']);
  const ephPub = new Uint8Array(await subtle.exportKey('raw', eph.publicKey));
  const peer = await importEcdhKey(subtle, deviceEcdh);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: peer }, eph.privateKey, 256);
  const kek = await kekFrom(subtle, bits, ephPub, `toight-e2ee-v1 link ${deviceId}`);
  const nonce = randomBytes(NONCE_LEN, rand);
  const ad = utf8(`toight-e2ee-link-v1\n${String(account).toLowerCase()}\n${accountKey}`);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: ad }, kek, pkcs8));
  pkcs8.fill(0);
  return b64url(concat(ephPub, nonce, ct));
}

/**
 * Open a link blob on the new device and check that the key inside is the
 * published account key. Returns the account private key (extractable).
 */
export async function openAccountKey(subtle, { blob, account, accountKey, device }) {
  const bytes = unb64url(blob);
  if (!bytes || bytes.length < POINT_LEN + NONCE_LEN + TAG_LEN + 1) throw new E2eeError('damaged', 'The link answer is damaged.');
  const ephPub = bytes.slice(0, POINT_LEN);
  const nonce = bytes.slice(POINT_LEN, POINT_LEN + NONCE_LEN);
  const ct = bytes.slice(POINT_LEN + NONCE_LEN);
  let priv;
  try {
    const ephKey = await importEcdhKey(subtle, ephPub);
    const bits = await subtle.deriveBits({ name: 'ECDH', public: ephKey }, device.ecdh.privateKey, 256);
    const kek = await kekFrom(subtle, bits, ephPub, `toight-e2ee-v1 link ${device.id}`);
    const ad = utf8(`toight-e2ee-link-v1\n${String(account).toLowerCase()}\n${accountKey}`);
    const pkcs8 = await subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: ad }, kek, ct);
    priv = await subtle.importKey('pkcs8', pkcs8, ECDSA, true, ['sign']);
  } catch {
    throw new E2eeError('damaged', 'The link answer could not be opened on this device.');
  }
  if ((await publicOfPrivate(subtle, priv)) !== accountKey) {
    throw new E2eeError('mismatch', 'The key received does not match your published account key.');
  }
  return priv;
}

// ---------------------------------------------------------------- storage

/** An in-memory key store (tests, and the fallback when IndexedDB is missing). */
export function memoryKeyStore() {
  const m = new Map();
  return {
    kind: 'memory',
    async get(k) {
      return m.has(k) ? m.get(k) : null;
    },
    async put(k, v) {
      m.set(k, v);
    },
    async delete(k) {
      m.delete(k);
    },
    async keys(prefix = '') {
      return [...m.keys()].filter((k) => k.startsWith(prefix));
    },
  };
}

/**
 * The IndexedDB key store: one object store of structured-cloned records.
 * CryptoKey objects are stored as they are (non-extractable keys stay so).
 */
export function indexedDbKeyStore(idb = globalThis.indexedDB, name = 'toight-e2ee') {
  if (!idb) return null;
  let dbp = null;
  const db = () => {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        const req = idb.open(name, 1);
        req.onupgradeneeded = () => req.result.createObjectStore('kv');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbp;
  };
  const run = async (mode, fn) => {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  };
  return {
    kind: 'indexeddb',
    get: async (k) => (await run('readonly', (s) => s.get(k))) ?? null,
    put: (k, v) => run('readwrite', (s) => s.put(v, k)),
    delete: (k) => run('readwrite', (s) => s.delete(k)),
    keys: async (prefix = '') => {
      const all = await run('readonly', (s) => s.getAllKeys());
      return (all || []).map(String).filter((k) => k.startsWith(prefix));
    },
  };
}

/** Store keys, per account (keys never leave their account's records). */
export const storeKeys = Object.freeze({
  identity: (account) => `id:${String(account).toLowerCase()}`,
  pin: (account, peer) => `pin:${String(account).toLowerCase()}:${String(peer).toLowerCase()}`,
  dm: (account, peer) => `dm:${String(account).toLowerCase()}:${String(peer).toLowerCase()}`,
  prefix: (account) => [`id:${String(account).toLowerCase()}`, `pin:${String(account).toLowerCase()}:`, `dm:${String(account).toLowerCase()}:`],
});
