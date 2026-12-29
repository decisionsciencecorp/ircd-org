// Per-account remembered channels. The storage object is injected
// (localStorage in the browser, a Map-backed fake in tests).
// Never store credentials here.

import { casefold } from './irc.js';

const PREFIX = 'ircd-chat:v1:channels:';
const MAX_REMEMBERED = 100;

export function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    get size() {
      return m.size;
    },
    keys: () => [...m.keys()],
  };
}

export function createChannelMemory(storage) {
  const key = (account) => PREFIX + casefold(account);

  function load(account) {
    if (!storage || !account) return [];
    try {
      const raw = storage.getItem(key(account));
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list.filter((c) => typeof c === 'string' && c.startsWith('#')) : [];
    } catch {
      return [];
    }
  }

  function save(account, list) {
    if (!storage || !account) return;
    try {
      storage.setItem(key(account), JSON.stringify(list.slice(0, MAX_REMEMBERED)));
    } catch {
      // Quota or privacy mode: remembering channels is best effort.
    }
  }

  return {
    load,
    add(account, channel) {
      const list = load(account);
      if (list.some((c) => casefold(c) === casefold(channel))) return;
      list.push(channel);
      save(account, list);
    },
    remove(account, channel) {
      const list = load(account).filter((c) => casefold(c) !== casefold(channel));
      save(account, list);
    },
    /** A remembered channel was renamed: keep its place, take the new spelling. */
    rename(account, from, to) {
      const list = [];
      let found = false;
      for (const c of load(account)) {
        if (casefold(c) === casefold(from)) {
          if (!found) list.push(to);
          found = true;
        } else if (casefold(c) !== casefold(to)) list.push(c);
      }
      if (found) save(account, list);
      return found;
    },
  };
}
