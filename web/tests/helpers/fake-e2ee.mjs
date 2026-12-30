// An in-memory stand-in for the sidecar's encryption directory
// (/v1/e2ee/...), with the same rules the sidecar checks that matter to
// the client: first key, reset with generation + 1, list version + 1 on
// every change, link requests scoped to their account, 404 when off.
// It does not verify signatures (the client does; tests also tamper).

export function createFakeDirectory({ enabled = true } = {}) {
  const accounts = new Map(); // account -> keys object (as GET returns it)
  const links = new Map(); // id -> {account, device_id, ecdh, sign, label, blob}
  const dmState = new Map(); // "a|b" -> {enabled, by, ts}
  let seq = 0;
  let clock = Date.parse('2026-12-30T10:00:00Z');

  const err = (status, message) => Object.assign(new Error(message), { status });
  const lc = (s) => String(s).toLowerCase();
  const copy = (v) => JSON.parse(JSON.stringify(v));
  const empty = (account) => ({ account, account_key: null, generation: 0, list_version: 0, list_sig: null, devices: [] });

  function keysOf(account) {
    return copy(accounts.get(lc(account)) || empty(lc(account)));
  }

  /** The API one signed-in account sees. */
  function apiFor(me) {
    const who = lc(me);
    const on = () => {
      if (!enabled) throw err(404, 'not found');
    };
    return {
      account: who,
      async e2eeKeys(account) {
        on();
        return { ...keysOf(account), max_devices: 10 };
      },
      async e2eePutIdentity(b) {
        on();
        const cur = accounts.get(who);
        if (cur && !b.reset) throw err(409, 'account already has an encryption key');
        if (cur && b.generation !== cur.generation + 1) throw err(409, 'generation');
        if (!cur && b.generation !== 1) throw err(400, 'first generation is 1');
        accounts.set(who, {
          account: who,
          account_key: b.account_key,
          generation: b.generation,
          list_version: 1,
          list_sig: b.list_sig,
          devices: [{ ...b.device, created_at: ++seq }],
        });
        return keysOf(who);
      },
      async e2eeAddDevice(b) {
        on();
        const cur = accounts.get(who);
        if (!cur) throw err(409, 'no key');
        if (b.list_version !== cur.list_version + 1) throw err(409, 'stale list');
        if (b.link) {
          const l = links.get(b.link);
          if (!l || l.account !== who || l.device_id !== b.device.id) throw err(400, 'link mismatch');
        }
        cur.devices.push({ ...b.device, created_at: ++seq });
        cur.list_version = b.list_version;
        cur.list_sig = b.list_sig;
        return keysOf(who);
      },
      async e2eeRevoke(id, b) {
        on();
        const cur = accounts.get(who);
        if (!cur || !cur.devices.some((d) => d.id === id)) throw err(404, 'no such device');
        if (b.list_version !== cur.list_version + 1) throw err(409, 'stale list');
        cur.devices = cur.devices.filter((d) => d.id !== id);
        cur.list_version = b.list_version;
        cur.list_sig = b.list_sig;
        return keysOf(who);
      },
      async e2eeCreateLink(b) {
        on();
        if (!accounts.has(who)) throw err(409, 'no key');
        const id = (++seq).toString(16).padStart(32, '0');
        links.set(id, { account: who, device_id: b.device_id, ecdh: b.ecdh, sign: b.sign, label: b.label || '', blob: null });
        return { id, expires_in: 600 };
      },
      async e2eeLinks() {
        on();
        const out = [];
        for (const [id, l] of links) {
          if (l.account === who && !l.blob) out.push({ id, device_id: l.device_id, ecdh: l.ecdh, sign: l.sign, label: l.label, created_at: 0, expires_at: 0 });
        }
        return { links: out };
      },
      async e2eeApproveLink(id, blob) {
        on();
        const l = links.get(id);
        if (!l || l.account !== who || l.blob) throw err(404, 'no such link');
        l.blob = blob;
        return null;
      },
      async e2eeLink(id) {
        on();
        const l = links.get(id);
        if (!l || l.account !== who) throw err(404, 'no such link');
        return { id, device_id: l.device_id, state: l.blob ? 'approved' : 'pending', expires_in: 600, ...(l.blob ? { blob: l.blob } : {}) };
      },
      async e2eeDmState(peer) {
        on();
        const k = [who, lc(peer)].sort().join('|');
        const v = dmState.get(k);
        return v ? { peer: lc(peer), ...v, msgid: null } : { peer: lc(peer), enabled: false, by: null, msgid: null, ts: null };
      },
    };
  }

  return {
    apiFor,
    accounts,
    links,
    /** Record a DM state line as the sidecar would on ingest. */
    setDmState(a, b, on, by) {
      clock += 1000;
      dmState.set([lc(a), lc(b)].sort().join('|'), { enabled: Boolean(on), by: lc(by), ts: new Date(clock).toISOString() });
    },
    /** Replace an account's published keys (a malicious or restored server). */
    setKeys(account, keys) {
      accounts.set(lc(account), copy(keys));
    },
    keysOf,
  };
}
