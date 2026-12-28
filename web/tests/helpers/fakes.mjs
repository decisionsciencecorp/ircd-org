// Test doubles: a manual clock and a WebSocket-like fake.

export function createFakeClock(start = Date.parse('2026-12-28T12:00:00.000Z')) {
  let t = start;
  let nextId = 1;
  const timers = new Map(); // id -> {at, fn}
  const clock = {
    now: () => t,
    setTimeout(fn, ms = 0) {
      const id = nextId++;
      timers.set(id, { at: t + Math.max(0, ms), fn, seq: id });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    /** Advance time, firing due timers in order (including ones they schedule). */
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [id, tm] of timers) {
          if (tm.at <= end && (!next || tm.at < next.tm.at || (tm.at === next.tm.at && tm.seq < next.tm.seq))) {
            next = { id, tm };
          }
        }
        if (!next) break;
        timers.delete(next.id);
        t = Math.max(t, next.tm.at);
        next.tm.fn();
      }
      t = end;
    },
    pending: () => timers.size,
  };
  return clock;
}

export class FakeSocket {
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.sent = [];
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
  }

  send(line) {
    if (this.closed) throw new Error('send on closed socket');
    this.sent.push(line);
  }

  close() {
    this.closed = true;
  }

  // ---- test-side controls
  open() {
    this.onopen?.({});
  }

  recv(...lines) {
    for (const l of lines) this.onmessage?.({ data: l });
  }

  serverClose() {
    this.closed = true;
    this.onclose?.({ code: 1006, reason: '' });
  }

  last() {
    return this.sent[this.sent.length - 1];
  }

  /** Lines sent since the given index. */
  since(i) {
    return this.sent.slice(i);
  }
}

export function socketFactory() {
  const sockets = [];
  const create = (url, protocols) => {
    const s = new FakeSocket(url, protocols);
    sockets.push(s);
    return s;
  };
  return { sockets, create };
}
