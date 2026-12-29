// Outbound line pacing. ircd closes a connection that sends more than
// flood_lines_per_window (default 30) lines per flood_window_secs (default 10).
// We keep a sliding window strictly below that.

export const DEFAULT_LIMIT = 24;
export const DEFAULT_WINDOW_MS = 10_000;

/**
 * createPacer({send, now, setTimeout, clearTimeout, limit, windowMs})
 *  - send(line): actually writes a line
 *  - enqueue(line): queue a line (FIFO)
 *  - enqueueGroup(lines): queue lines that go out back to back as one unit
 *    and count once against the window (a multiline BATCH: ircd counts the
 *    opening BATCH and not the lines it collects)
 *  - enqueueUrgent(line): put a line at the head of the queue (PONG)
 *  - enqueueBackground(line): queue a line behind user traffic; these leave
 *    part of the window free so a typed message is not held up
 *  - clear(): drop queued lines and cancel the timer
 *  - pending(): number of queued lines
 */
export function createPacer({
  send,
  now = () => Date.now(),
  setTimeout: setT = globalThis.setTimeout,
  clearTimeout: clearT = globalThis.clearTimeout,
  limit = DEFAULT_LIMIT,
  windowMs = DEFAULT_WINDOW_MS,
}) {
  if (!(limit > 0)) throw new Error('limit must be positive');
  const queue = [];
  const background = [];
  const backgroundLimit = Math.max(1, limit - Math.floor(limit / 3));
  const sentAt = [];
  let timer = null;
  let pumping = false;

  function prune(t) {
    while (sentAt.length && t - sentAt[0] >= windowMs) sentAt.shift();
  }

  function pump() {
    if (timer !== null) clearT(timer);
    timer = null;
    if (pumping) return; // re-entrant send(): the outer loop drains the queue
    pumping = true;
    try {
      drain();
    } finally {
      pumping = false;
    }
  }

  function drain() {
    let t = now();
    prune(t);
    for (;;) {
      let line;
      if (queue.length) {
        if (sentAt.length >= limit) break;
        line = queue.shift();
      } else if (background.length && sentAt.length < backgroundLimit) {
        line = background.shift();
      } else break;
      sentAt.push(t);
      if (Array.isArray(line)) for (const l of line) send(l);
      else send(line);
      t = now();
      prune(t);
    }
    if ((queue.length || background.length) && timer === null) {
      const wait = Math.max(1, sentAt[0] + windowMs - t);
      timer = setT(pump, wait);
    }
  }

  function clear() {
    queue.length = 0;
    background.length = 0;
    if (timer !== null) clearT(timer);
    timer = null;
  }

  return {
    enqueue(line) {
      queue.push(line);
      if (!pumping && (timer === null || background.length)) pump();
    },
    enqueueGroup(lines) {
      if (!lines || !lines.length) return;
      queue.push([...lines]);
      if (!pumping && (timer === null || background.length)) pump();
    },
    enqueueUrgent(line) {
      queue.unshift(line);
      if (!pumping && (timer === null || background.length)) pump();
    },
    enqueueBackground(line) {
      background.push(line);
      if (timer === null && !pumping) pump();
    },
    clear,
    reset() {
      clear();
      sentAt.length = 0;
    },
    pending() {
      return queue.length + background.length;
    },
    pendingForeground() {
      return queue.length;
    },
  };
}
