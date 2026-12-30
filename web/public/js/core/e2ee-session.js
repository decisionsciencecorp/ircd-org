// Encrypted DMs for one signed-in account: keys in the key store, the
// sidecar's public directory (/v1/e2ee/...), pinning, each DM's state, and
// device linking. core/e2ee.js does the cryptography.
//
// Injected: api (core/api.js), store (core/e2ee.js key store), subtle, now,
// and onChange (the UI re-renders). Nothing here sends IRC lines; the
// client asks `modeFor` / `sealFor` / `openFor` (core/client.js).
//
// Rules this module keeps:
// - Never a silent fallback: a DM with encryption on either encrypts or
//   refuses to send, with the reason.
// - Devices are trusted only through the pinned account key; a device list
//   older than one already seen is refused; a changed account key pauses
//   sending until the person accepts it.
// - A device list older than a day is fetched again before sending.
// - Private keys stay in the key store; only the account key leaves, and
//   only encrypted to a new device of the same account.

import {
  acceptPin,
  CANNOT_READ,
  checkPin,
  E2eeError,
  generateAccountKey,
  generateDevice,
  isEnvelopeText,
  KEYS_MAX_AGE_MS,
  linkCode,
  listStatement,
  makePayload,
  MAX_PLAINTEXT_BYTES,
  open,
  openAccountKey,
  plaintextBytes,
  REASONS,
  rootId,
  seal,
  sealAccountKey,
  securityCode,
  signedDevice,
  signText,
  storeKeys,
  verifyKeys,
} from './e2ee.js';

export const TEXT = Object.freeze({
  notSetUp: 'Encryption is not set up on this device yet, so this encrypted conversation cannot send. Open Settings > Encryption.',
  keyChanged: (peer) =>
    `${peer}'s security key changed. This happens when ${peer} resets encryption or loses all their devices. It could also mean someone is interfering.`,
  paused: (peer) => `${peer}'s security key changed. Review the change before sending.`,
  noDevices: (peer) => `${peer} has no devices that can read encrypted messages.`,
  notSetUpPeer: (peer) => `${peer} has not set up encryption yet.`,
  tryLater: 'Encryption keys could not be checked. Try again later.',
  rollback: (peer) => `${peer}'s device list is older than one this device already saw. Sending is paused.`,
  tooLong: 'This message is too long to send encrypted. Split it up.',
  turnedOn: (who, peer) => `${who} turned on encryption. New messages are readable only on your and ${peer}'s devices.`,
  turnedOff: (who) => `${who} turned off encryption. New messages can be read by the server.`,
  noFiles: 'Files cannot be sent encrypted yet.',
  noForward: 'Encrypted messages cannot be forwarded.',
  noForwardInto: 'Forwarding into an encrypted conversation is not available yet.',
  noSchedule: 'Scheduled messages cannot be sent encrypted yet.',
  plainEdit: 'This message was sent before encryption was turned on. Editing it would let the server read the new text.',
  searchNote: 'Encrypted messages are not searched.',
  beforeDevice: 'Encrypted before this device was added.',
  honest:
    "Encrypted messages can be read only on your devices and the other person's devices. The server stores them but cannot read them. The server can still see who you message and when. If you lose all your devices, you lose your encrypted messages. Encryption protects against someone reading the server's data. It cannot protect you if the server's operator changes the app itself.",
});

/** The words for a message that cannot be read, with its reason. */
export function cannotReadText(reason) {
  if (reason === 'not-for-device') return `🔒 ${TEXT.beforeDevice}`;
  return `🔒 ${CANNOT_READ}`;
}

export function reasonText(reason) {
  return REASONS[reason] || REASONS.damaged;
}

const lc = (s) => String(s || '').toLowerCase();

/**
 * Walk a JSON value and call `fn(obj)` for every object whose `text` is an
 * envelope. Returns the promises.
 */
function collect(value, fn, out = [], depth = 0) {
  if (depth > 12 || value === null || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const v of value) collect(v, fn, out, depth + 1);
    return out;
  }
  if (isEnvelopeText(value.text)) out.push(fn(value));
  for (const k of Object.keys(value)) {
    const v = value[k];
    if (v && typeof v === 'object') collect(v, fn, out, depth + 1);
  }
  return out;
}

/** The peer of a sidecar conversation label `@peer`, else null. */
function peerOfLabel(label) {
  return typeof label === 'string' && label.startsWith('@') ? lc(label.slice(1)) : null;
}

export function createE2ee({ api, store, subtle, now = () => Date.now(), rand = null, label = '', onChange = () => {}, logger = null }) {
  const s = {
    status: 'off', // off | checking | unavailable | needs-link | ready | removed | error
    error: null,
    account: null,
    id: null, // identity record (key store)
    own: null, // verified own keys
    ownAt: 0,
    peers: new Map(), // peer -> {state, verified, pin, at, pending}
    dm: new Map(), // peer -> {on, by, ts}
    links: [], // pending link requests (an existing device sees them)
    linkRequest: null, // {id, code, state, error} (this new device asked)
    inner: new Map(), // msgid -> root inner id
    rev: 0,
  };
  let gen = 0;

  const log = (...a) => logger && logger(...a);
  function changed() {
    s.rev += 1;
    try {
      onChange(s);
    } catch (e) {
      log('e2ee listener', e);
    }
  }

  const ready = () => s.status === 'ready' && Boolean(s.id && s.id.accountPriv);
  const me = () => s.account;

  async function saveIdentity() {
    await store.put(storeKeys.identity(s.account), s.id);
  }

  async function loadPin(peer) {
    return store.get(storeKeys.pin(s.account, peer));
  }

  async function savePin(peer, pin) {
    await store.put(storeKeys.pin(s.account, peer), pin);
  }

  /** Remember every device ever verified under the pinned key, to check old messages' signatures. */
  function rememberDevices(pin, verified) {
    const known = { ...(pin.devices || {}) };
    for (const d of verified.devices) known[d.id] = d.sign;
    return { ...pin, devices: known };
  }

  // ------------------------------------------------------------ own account

  async function fetchKeys(account) {
    return api.e2eeKeys(account);
  }

  async function publishFirst(device) {
    const acct = await generateAccountKey(subtle);
    const generation = 1;
    const signed = await signedDevice(subtle, { account: s.account, generation, accountPriv: acct.privateKey, device });
    const listSig = await signText(subtle, acct.privateKey, listStatement(s.account, generation, 1, acct.publicKey, [device.id]));
    const keys = await api.e2eePutIdentity({ account_key: acct.publicKey, generation, device: signed, list_sig: listSig });
    s.id = { ...s.id, accountPriv: acct.privateKey, accountPub: acct.publicKey, generation };
    await saveIdentity();
    return keys;
  }

  async function ensureLocalDevice() {
    if (s.id && s.id.device) return s.id.device;
    const device = await generateDevice(subtle, { rand, label });
    s.id = { v: 1, account: s.account, device, accountPriv: null, accountPub: null, generation: 0, created: now() };
    await saveIdentity();
    return device;
  }

  async function acceptOwn(keys) {
    const v = await verifyKeys(subtle, keys, s.account);
    if (!v.ok) throw new E2eeError(v.reason, 'Your published keys do not check.');
    const pin = await loadPin(s.account);
    const c = checkPin(pin && pin.accountKey === v.accountKey ? pin : null, v, now());
    if (c.status === 'rollback') throw new E2eeError('rollback', 'Your device list went back in time. Sending is paused.');
    await savePin(s.account, rememberDevices(c.pin, v));
    s.own = v;
    s.ownAt = now();
    return v;
  }

  /** Sign in: find or create this device's keys. */
  async function start(account) {
    const mine = ++gen;
    s.account = lc(account);
    s.status = 'checking';
    s.error = null;
    changed();
    let keys;
    try {
      keys = await fetchKeys(s.account);
    } catch (e) {
      if (mine !== gen) return s.status;
      s.status = e && e.status === 404 ? 'unavailable' : 'error';
      s.error = e && e.status === 404 ? null : TEXT.tryLater;
      changed();
      return s.status;
    }
    try {
      s.id = await store.get(storeKeys.identity(s.account));
      await ensureLocalDevice();
      if (!keys.account_key) {
        // First device of this account: create the account key.
        keys = await publishFirst(s.id.device);
      } else if (!s.id.accountPriv || s.id.accountPub !== keys.account_key) {
        if (mine !== gen) return s.status;
        s.status = 'needs-link';
        changed();
        return s.status;
      }
      const v = await acceptOwn(keys);
      if (mine !== gen) return s.status;
      s.status = v.devices.some((d) => d.id === s.id.device.id) ? 'ready' : 'removed';
    } catch (e) {
      log('e2ee start failed', e);
      if (mine !== gen) return s.status;
      s.status = 'error';
      s.error = e instanceof E2eeError ? e.message : TEXT.tryLater;
    }
    changed();
    return s.status;
  }

  async function ownFresh() {
    if (!s.own || now() - s.ownAt > KEYS_MAX_AGE_MS) {
      try {
        await acceptOwn(await fetchKeys(s.account));
      } catch (e) {
        if (!s.own || now() - s.ownAt > KEYS_MAX_AGE_MS) throw new E2eeError('stale', TEXT.tryLater);
      }
    }
    return s.own;
  }

  /** Fetch this account's keys again (a change was published): ready or removed. */
  async function refreshOwn() {
    if (!s.account || !['ready', 'removed'].includes(s.status)) return s.status;
    const mine = gen;
    try {
      const v = await acceptOwn(await fetchKeys(s.account));
      if (mine !== gen) return s.status;
      const keyOk = s.id && s.id.accountPub === v.accountKey;
      const listed = keyOk && v.devices.some((d) => d.id === s.id.device.id);
      const next = listed ? 'ready' : keyOk ? 'removed' : 'needs-link';
      if (next !== s.status) {
        s.status = next;
        changed();
      }
    } catch (e) {
      log('own keys', e); // kept as it was; the next change or sign-in checks again
    }
    return s.status;
  }

  // ------------------------------------------------------------ peers

  /**
   * The peer's keys, checked and pinned. {state, verified, pin, pending}
   * state: 'ok' | 'none' (no encryption) | 'changed' (paused) |
   * 'rollback' | 'invalid' | 'error' (could not fetch, no usable cache).
   */
  async function peer(name, { force = false } = {}) {
    const p = lc(name);
    if (p === s.account) {
      const v = await ownFresh();
      return { state: 'ok', verified: v, pin: await loadPin(p), pending: null };
    }
    const cached = s.peers.get(p);
    if (cached && !force && now() - cached.at <= KEYS_MAX_AGE_MS && cached.state !== 'error') return cached;
    let keys;
    try {
      keys = await fetchKeys(p);
    } catch (e) {
      if (cached && now() - cached.at <= KEYS_MAX_AGE_MS) return cached;
      const entry = { state: 'error', verified: null, pin: cached?.pin || null, pending: null, at: now() };
      s.peers.set(p, entry);
      return entry;
    }
    const v = await verifyKeys(subtle, keys, p);
    const pin = await loadPin(p);
    let entry;
    if (!v.ok) {
      entry = { state: v.reason === 'none' ? (pin ? 'changed' : 'none') : 'invalid', verified: null, pin, pending: null, at: now() };
    } else {
      const c = checkPin(pin, v, now());
      if (c.status === 'new' || c.status === 'same') {
        const next = rememberDevices(c.pin, v);
        await savePin(p, next);
        entry = { state: 'ok', verified: v, pin: next, pending: null, at: now() };
      } else if (c.status === 'changed') {
        entry = { state: 'changed', verified: null, pin, pending: v, at: now() };
      } else {
        entry = { state: c.status, verified: cached?.verified || null, pin, pending: null, at: now() };
      }
    }
    const before = cached && cached.state;
    s.peers.set(p, entry);
    if (before !== entry.state) changed();
    return entry;
  }

  async function acceptChange(name) {
    const p = lc(name);
    const e = s.peers.get(p);
    if (!e || e.state !== 'changed' || !e.pending) return false;
    const pin = rememberDevices(acceptPin(e.pending, now()), e.pending);
    await savePin(p, pin);
    s.peers.set(p, { state: 'ok', verified: e.pending, pin, pending: null, at: now() });
    changed();
    return true;
  }

  async function setVerified(name, verified) {
    const p = lc(name);
    const pin = await loadPin(p);
    if (!pin) return false;
    const next = { ...pin, verified: Boolean(verified) };
    await savePin(p, next);
    const e = s.peers.get(p);
    if (e) e.pin = next;
    changed();
    return true;
  }

  async function securityCodeFor(name) {
    const e = await peer(name);
    if (e.state !== 'ok' || !s.own) return null;
    return securityCode(subtle, s.account, s.own.accountKey, lc(name), e.verified.accountKey);
  }

  // ------------------------------------------------------------ DM state

  function dmOn(name) {
    const d = s.dm.get(lc(name));
    return Boolean(d && d.on);
  }

  /** Apply a state (from a live line, the sidecar, or this device): the newest wins. */
  async function noteDmState(name, on, { by = null, ts = null, persist = true } = {}) {
    const p = lc(name);
    if (!p || p.startsWith('#')) return;
    const cur = s.dm.get(p);
    const t = ts ? Date.parse(ts) || Number(ts) || 0 : now();
    if (cur && cur.at > t) return;
    const next = { on: Boolean(on), by: by ? lc(by) : null, at: t };
    s.dm.set(p, next);
    if (persist && s.account) await store.put(storeKeys.dm(s.account, p), next);
    changed();
  }

  /** Load a DM's state: this device's record, then the sidecar's latest line. */
  async function loadDm(name) {
    const p = lc(name);
    if (!s.account || !p || p.startsWith('#')) return;
    const local = await store.get(storeKeys.dm(s.account, p));
    if (local && !s.dm.has(p)) s.dm.set(p, local);
    try {
      const r = await api.e2eeDmState(p);
      if (r && r.ts) await noteDmState(p, r.enabled, { by: r.by, ts: r.ts });
    } catch (e) {
      log('dm state', e && e.status);
    }
    changed();
  }

  /**
   * Whether `on` may be set for the DM now: {ok} or {ok: false, error}.
   * Turning it on needs this device ready and the peer to have devices.
   */
  async function canSet(name, on) {
    if (!on) return { ok: true };
    if (!ready()) return { ok: false, error: TEXT.notSetUp };
    const e = await peer(name, { force: true });
    if (e.state === 'none') return { ok: false, error: TEXT.notSetUpPeer(name) };
    if (e.state === 'changed') return { ok: false, error: TEXT.paused(name) };
    if (e.state !== 'ok') return { ok: false, error: TEXT.tryLater };
    if (!e.verified.devices.length) return { ok: false, error: TEXT.noDevices(name) };
    return { ok: true };
  }

  // ------------------------------------------------------------ send and receive

  /**
   * How a new message to `target` goes, synchronously: 'plain' (channels,
   * group DMs, DMs with encryption off, or encryption unavailable),
   * 'encrypt', or {blocked: reason}. Never plain for a DM with encryption on.
   */
  function modeFor(target) {
    const p = lc(target);
    if (!p || p.startsWith('#') || p.startsWith('&')) return 'plain';
    if (!dmOn(p)) return 'plain';
    if (!ready()) return { blocked: TEXT.notSetUp };
    const e = s.peers.get(p);
    if (e && e.state === 'changed') return { blocked: TEXT.paused(target) };
    if (e && e.state === 'rollback') return { blocked: TEXT.rollback(target) };
    return 'encrypt';
  }

  function checkLength(text, { replaces = null } = {}) {
    return plaintextBytes(makePayload(text, { replaces })) <= MAX_PLAINTEXT_BYTES;
  }

  /** Encrypt `text` to the DM with `target`. Returns {text: wire, payload}. Throws E2eeError with words to show. */
  async function sealFor(target, text, { replaces = null } = {}) {
    if (!ready()) throw new E2eeError('no-keys', TEXT.notSetUp);
    const p = lc(target);
    const payload = makePayload(text, { replaces, rand });
    if (plaintextBytes(payload) > MAX_PLAINTEXT_BYTES) throw new E2eeError('too-long', TEXT.tooLong);
    const own = await ownFresh();
    const e = await peer(p);
    if (e.state === 'changed') throw new E2eeError('key-changed', TEXT.paused(target));
    if (e.state === 'none') throw new E2eeError('no-devices', TEXT.noDevices(target));
    if (e.state === 'rollback') throw new E2eeError('rollback', TEXT.rollback(target));
    if (e.state !== 'ok') throw new E2eeError('stale', TEXT.tryLater);
    if (!e.verified.devices.length) throw new E2eeError('no-devices', TEXT.noDevices(target));
    const recipients = [...e.verified.devices, ...own.devices].map((d) => ({ id: d.id, ecdh: d.ecdh }));
    const wire = await seal(subtle, {
      sender: s.account,
      recipient: p,
      device: s.id.device,
      recipients,
      payload,
      rand,
    });
    return { text: wire, payload };
  }

  /** Signing keys of `sender`'s devices this device trusts (current list and remembered ones). */
  async function senderDevices(sender) {
    const p = lc(sender);
    const out = new Map();
    let pin = null;
    if (p === s.account) {
      try {
        await ownFresh();
      } catch {
        // remembered devices below
      }
      for (const d of s.own?.devices || []) out.set(d.id, d.sign);
      pin = await loadPin(p);
    } else {
      const e = await peer(p);
      for (const d of e.verified?.devices || []) out.set(d.id, d.sign);
      // A changed key: read with the new devices, under the warning.
      for (const d of e.pending?.devices || []) out.set(d.id, d.sign);
      pin = e.pin;
    }
    for (const [id, sign] of Object.entries(pin?.devices || {})) if (!out.has(id)) out.set(id, sign);
    return [...out].map(([id, sign]) => ({ id, sign }));
  }

  /**
   * Decrypt wire text from `sender` to `recipient`.
   * {ok: true, text, payload, root} | {ok: false, reason}
   */
  async function openFor({ text, sender, recipient, msgid = null }) {
    if (!s.id || !s.id.device || !s.account) return { ok: false, reason: 'no-keys' };
    const from = lc(sender);
    const to = lc(recipient);
    if (from !== s.account && to !== s.account) return { ok: false, reason: 'context' };
    let devices;
    try {
      devices = await senderDevices(from);
    } catch {
      devices = [];
    }
    const r = await open(subtle, { text, sender: from, recipient: to, device: s.id.device, senderDevices: devices });
    if (!r.ok) return r;
    const root = rootId(r.payload);
    if (msgid && root) s.inner.set(msgid, root);
    return { ok: true, text: r.payload.t, payload: r.payload, root };
  }

  /** Whether an edit (its payload `e`) really replaces message `msgid`. Unknown targets pass (nothing to change here). */
  function editMatches(msgid, payload) {
    if (!payload || !payload.e) return false;
    const known = s.inner.get(msgid);
    return !known || known === payload.e;
  }

  const innerOf = (msgid) => s.inner.get(msgid) || null;
  const noteInner = (msgid, root) => {
    if (msgid && root) s.inner.set(msgid, root);
  };

  /**
   * Decrypt every envelope in a sidecar response in place: `text` becomes
   * the plain text (or '' when it cannot be read), and `e2e` is 'ok' or
   * 'fail' with `e2e_reason`. Never leaves an envelope as text.
   */
  async function decryptTree(data) {
    const jobs = collect(data, async (o) => {
      const sender = lc(o.account || o.from || String(o.prefix || '').split('!')[0]);
      let recipient = lc(o.target_account || o.target || '');
      if (!recipient) recipient = sender === s.account ? peerOfLabel(o.conv) || '' : s.account || '';
      let r;
      try {
        r = await openFor({ text: o.text, sender, recipient, msgid: o.msgid || null });
      } catch {
        r = { ok: false, reason: 'damaged' };
      }
      if (r.ok) {
        o.text = r.text;
        o.e2e = 'ok';
      } else {
        o.text = '';
        o.e2e = 'fail';
        o.e2e_reason = r.reason;
      }
    });
    if (jobs.length) await Promise.all(jobs);
    return data;
  }

  // ------------------------------------------------------------ devices

  async function nextList(ids) {
    const own = s.own;
    const version = own.listVersion + 1;
    const sig = await signText(subtle, s.id.accountPriv, listStatement(s.account, own.generation, version, own.accountKey, ids));
    return { version, sig };
  }

  async function revoke(deviceId) {
    if (!ready()) throw new E2eeError('no-keys', TEXT.notSetUp);
    const own = await acceptOwn(await fetchKeys(s.account));
    const ids = own.devices.map((d) => d.id).filter((id) => id !== deviceId);
    const { version, sig } = await nextList(ids);
    await acceptOwn(await api.e2eeRevoke(deviceId, { list_version: version, list_sig: sig }));
    if (deviceId === s.id.device.id) s.status = 'removed';
    changed();
  }

  /** Reset: a new account key, this device only. Older encrypted messages stay unreadable. */
  async function reset() {
    const device = await ensureLocalDevice();
    let generation = 1;
    try {
      const k = await fetchKeys(s.account);
      if (k.account_key) generation = Number(k.generation) + 1;
    } catch (e) {
      throw new E2eeError('stale', TEXT.tryLater);
    }
    const acct = await generateAccountKey(subtle);
    const signed = await signedDevice(subtle, { account: s.account, generation, accountPriv: acct.privateKey, device });
    const listSig = await signText(subtle, acct.privateKey, listStatement(s.account, generation, 1, acct.publicKey, [device.id]));
    const keys = await api.e2eePutIdentity({
      account_key: acct.publicKey,
      generation,
      device: signed,
      list_sig: listSig,
      reset: generation > 1,
    });
    s.id = { ...s.id, accountPriv: acct.privateKey, accountPub: acct.publicKey, generation };
    await saveIdentity();
    await store.delete(storeKeys.pin(s.account, s.account));
    await acceptOwn(keys);
    s.status = 'ready';
    s.linkRequest = null;
    changed();
  }

  /** Add this device again after it was removed (it still holds the account key). */
  async function rejoin() {
    if (!s.id || !s.id.accountPriv) throw new E2eeError('no-keys', TEXT.notSetUp);
    const device = await generateDevice(subtle, { rand, label });
    const own = await acceptOwn(await fetchKeys(s.account));
    const signed = await signedDevice(subtle, { account: s.account, generation: own.generation, accountPriv: s.id.accountPriv, device });
    const { version, sig } = await nextList([...own.devices.map((d) => d.id), device.id]);
    const keys = await api.e2eeAddDevice({ device: signed, list_version: version, list_sig: sig });
    s.id = { ...s.id, device };
    await saveIdentity();
    await acceptOwn(keys);
    s.status = 'ready';
    changed();
  }

  // ------------------------------------------------------------ linking

  /** New device: ask to be linked. Shows `linkRequest.code`. */
  async function requestLink() {
    const device = await ensureLocalDevice();
    const keys = await fetchKeys(s.account);
    if (!keys.account_key) throw new E2eeError('no-keys', 'This account has no encryption key yet.');
    const r = await api.e2eeCreateLink({ device_id: device.id, ecdh: device.ecdhPub, sign: device.signPub, label: device.label || label });
    const code = await linkCode(subtle, s.account, keys.account_key, device.id, device.ecdhPub, device.signPub);
    s.linkRequest = { id: r.id, code, accountKey: keys.account_key, state: 'pending', error: null, expiresAt: now() + (Number(r.expires_in) || 600) * 1000 };
    changed();
    return s.linkRequest;
  }

  /** New device: check whether the request was answered; take the account key when it was. */
  async function checkLink() {
    const lr = s.linkRequest;
    if (!lr || lr.state !== 'pending') return lr;
    let r;
    try {
      r = await api.e2eeLink(lr.id);
    } catch (e) {
      if (e && e.status === 404) {
        lr.state = 'expired';
        changed();
      }
      return lr;
    }
    if (r.state !== 'approved' || !r.blob) return lr;
    try {
      const priv = await openAccountKey(subtle, { blob: r.blob, account: s.account, accountKey: lr.accountKey, device: s.id.device });
      const keys = await fetchKeys(s.account);
      if (keys.account_key !== lr.accountKey) throw new E2eeError('mismatch', 'Your account key changed while linking.');
      s.id = { ...s.id, accountPriv: priv, accountPub: lr.accountKey, generation: Number(keys.generation) };
      await saveIdentity();
      const v = await acceptOwn(keys);
      s.status = v.devices.some((d) => d.id === s.id.device.id) ? 'ready' : 'removed';
      lr.state = 'done';
    } catch (e) {
      lr.state = 'failed';
      lr.error = e instanceof E2eeError ? e.message : 'Linking failed.';
    }
    changed();
    return lr;
  }

  /** Existing device: pending link requests, each with its link code. */
  async function refreshLinks() {
    if (!ready()) {
      s.links = [];
      return s.links;
    }
    try {
      const r = await api.e2eeLinks();
      const out = [];
      for (const l of r?.links || []) {
        out.push({ ...l, code: await linkCode(subtle, s.account, s.id.accountPub, l.device_id, l.ecdh, l.sign) });
      }
      s.links = out;
    } catch (e) {
      log('links', e && e.status);
    }
    changed();
    return s.links;
  }

  /** Existing device: approve a request whose code the person checked. */
  async function approve(link) {
    if (!ready()) throw new E2eeError('no-keys', TEXT.notSetUp);
    const own = await acceptOwn(await fetchKeys(s.account));
    const device = { id: link.device_id, ecdhPub: link.ecdh, signPub: link.sign, label: link.label };
    const signed = await signedDevice(subtle, { account: s.account, generation: own.generation, accountPriv: s.id.accountPriv, device });
    const { version, sig } = await nextList([...own.devices.map((d) => d.id), link.device_id]);
    await acceptOwn(await api.e2eeAddDevice({ device: signed, list_version: version, list_sig: sig, link: link.id }));
    const blob = await sealAccountKey(subtle, {
      account: s.account,
      accountKey: s.id.accountPub,
      accountPriv: s.id.accountPriv,
      deviceId: link.device_id,
      deviceEcdh: link.ecdh,
      rand,
    });
    await api.e2eeApproveLink(link.id, blob);
    s.links = s.links.filter((l) => l.id !== link.id);
    changed();
  }

  // ------------------------------------------------------------ sign-out

  /** Remove every key and record of this account from this device. */
  async function forget() {
    const account = s.account;
    stop();
    if (!account) return;
    const [idKey, pinPrefix, dmPrefix] = storeKeys.prefix(account);
    await store.delete(idKey);
    for (const k of [...(await store.keys(pinPrefix)), ...(await store.keys(dmPrefix))]) await store.delete(k);
  }

  /** Signed out: forget memory state (keys stay in the store). */
  function stop() {
    gen += 1;
    s.status = 'off';
    s.account = null;
    s.id = null;
    s.own = null;
    s.peers.clear();
    s.dm.clear();
    s.links = [];
    s.linkRequest = null;
    s.inner.clear();
    changed();
  }

  return {
    state: s,
    start,
    refreshOwn,
    stop,
    forget,
    ready,
    me,
    peer,
    acceptChange,
    setVerified,
    securityCodeFor,
    dmOn,
    noteDmState,
    loadDm,
    canSet,
    modeFor,
    checkLength,
    sealFor,
    openFor,
    editMatches,
    innerOf,
    noteInner,
    decryptTree,
    revoke,
    reset,
    rejoin,
    requestLink,
    checkLink,
    refreshLinks,
    approve,
    /** Whether a DM has the feature on the server at all (not 404). */
    available: () => !['off', 'unavailable'].includes(s.status),
    isEnvelope: isEnvelopeText,
    cannotReadText,
  };
}
