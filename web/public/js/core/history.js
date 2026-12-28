// CHATHISTORY request queue.
//
// ircd wraps each reply in `BATCH +chathist draft/chathistory` with no target
// parameter, so the client keeps at most one request outstanding and binds the
// next history batch to it.

import { casefold, serializeLine } from './irc.js';

export const HISTORY_PAGE = 50;
export const HISTORY_TIMEOUT_MS = 30_000; // covers pacer delay plus server time
const HISTORY_BATCH_TYPES = new Set(['draft/chathistory', 'chathistory']);

/**
 * createHistoryQueue({send, onResult, setTimeout, clearTimeout, timeoutMs})
 *   onResult({target, kind, limit, ok, lines, error})
 */
export function createHistoryQueue({
  send,
  onResult,
  setTimeout: setT = globalThis.setTimeout,
  clearTimeout: clearT = globalThis.clearTimeout,
  timeoutMs = HISTORY_TIMEOUT_MS,
}) {
  const queue = [];
  let active = null;

  function finish(ok, error = null) {
    const req = active;
    active = null;
    if (req.timer !== null) clearT(req.timer);
    onResult({
      target: req.target,
      kind: req.kind,
      limit: req.limit,
      ok,
      lines: req.lines,
      error,
    });
    next();
  }

  function next() {
    if (active || !queue.length) return;
    active = queue.shift();
    active.lines = [];
    active.ref = null;
    const sel = active.kind === 'latest' ? '*' : active.selector;
    const sub = active.kind === 'latest' ? 'LATEST' : 'BEFORE';
    active.timer = setT(() => {
      if (active) finish(false, 'timeout');
    }, timeoutMs);
    send(serializeLine('CHATHISTORY', [sub, active.target, sel, String(active.limit)]));
  }

  return {
    /** Queue a request. Duplicate (target, kind, selector) requests are ignored. */
    request({ target, kind = 'latest', selector = null, limit = HISTORY_PAGE }) {
      if (kind !== 'latest' && kind !== 'before') throw new Error(`bad kind ${kind}`);
      if (kind === 'before' && !selector) throw new Error('before needs a selector');
      const key = casefold(target);
      const dup = [active, ...queue].some(
        (r) => r && casefold(r.target) === key && r.kind === kind && r.selector === selector,
      );
      if (dup) return false;
      queue.push({ target, kind, selector, limit, timer: null, lines: [], ref: null });
      next();
      return true;
    },

    /** BATCH +ref type ... Returns true when the batch belongs to history. */
    batchStart(ref, type) {
      if (!active || active.ref !== null) return false;
      if (!HISTORY_BATCH_TYPES.has(String(type).toLowerCase())) return false;
      active.ref = ref;
      return true;
    },

    /** Offer a parsed line. Returns true when it was captured as history. */
    capture(msg) {
      const ref = msg.tags && msg.tags.batch;
      if (!ref || !active || active.ref !== ref) return false;
      active.lines.push(msg);
      return true;
    },

    /** BATCH -ref. Returns true when it completed the active request. */
    batchEnd(ref) {
      if (!active || active.ref === null || active.ref !== ref) return false;
      finish(true);
      return true;
    },

    /**
     * An error numeric naming `target` (or no target for 400 CHATHISTORY).
     * Fails the active request when it has not started a batch yet.
     */
    error(target, error) {
      if (!active || active.ref !== null) return false;
      if (target && casefold(target) !== casefold(active.target)) return false;
      finish(false, error);
      return true;
    },

    isLoading(target, kind = null) {
      const key = casefold(target);
      return [active, ...queue].some((r) => r && casefold(r.target) === key && (!kind || r.kind === kind));
    },

    get active() {
      return active ? { target: active.target, kind: active.kind } : null;
    },

    /** Drop everything (disconnect). */
    reset() {
      if (active && active.timer !== null) clearT(active.timer);
      active = null;
      queue.length = 0;
    },
  };
}
