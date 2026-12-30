// Call chrome: the ringing banner, the call bar, and the DM line of a call
// (core/calls.js has the logic). The banner and the bar sit above the app
// and never take focus from the composer; the bar stays while the person
// moves around the app.

import { callIdOf, callLineText, formatClock } from '../core/calls.js';
import { h } from './dom.js';
import { icon } from './icons.js';

const PHASE_TEXT = {
  calling: 'Calling…',
  connecting: 'Connecting…',
  reconnecting: 'Reconnecting…',
};

/** Signature of what the call area shows (re-render only when it changes). */
export function callAreaSig(view, name = (x) => x) {
  if (!view) return '';
  const c = view.current;
  return JSON.stringify([
    view.incoming.map((x) => [x.id, name(x.peer)]),
    c ? [c.id, name(c.peer), c.phase, c.muted, c.phase === 'connected' ? Math.floor(c.elapsedMs / 1000) : 0] : null,
    view.notice,
  ]);
}

/**
 * Fill `container` with the ringing banner(s), the call bar, and the last
 * call notice. `name(account)` is the display name; handlers get call ids.
 */
export function renderCallArea(container, view, { name = (x) => x, onAnswer, onDecline, onHangUp, onMute, onOpen } = {}) {
  const nodes = [];
  for (const r of view?.incoming || []) {
    nodes.push(
      h(
        'div',
        { class: 'call-ring', role: 'alert', dataset: { testid: 'call-ring', callId: r.id } },
        h('span', { class: 'call-icon' }, icon('phone', { size: 18 })),
        h(
          'button',
          { type: 'button', class: 'call-who link-btn', title: `Open your conversation with ${name(r.peer)}`, onclick: () => onOpen?.(r.peer) },
          `${name(r.peer)} is calling`,
        ),
        h('span', { class: 'call-spacer' }),
        h('button', { type: 'button', class: 'btn btn-small btn-primary call-answer', dataset: { testid: 'call-answer' }, onclick: () => onAnswer?.(r.id) }, 'Answer'),
        h('button', { type: 'button', class: 'btn btn-small call-decline', dataset: { testid: 'call-decline' }, onclick: () => onDecline?.(r.id) }, 'Decline'),
      ),
    );
  }
  const c = view?.current;
  if (c) {
    const status = c.phase === 'connected' ? formatClock(c.elapsedMs) : PHASE_TEXT[c.phase] || '';
    nodes.push(
      h(
        'div',
        { class: `call-bar phase-${c.phase}`, role: 'region', 'aria-label': 'Call', dataset: { testid: 'call-bar', callId: c.id, phase: c.phase } },
        h('span', { class: 'call-icon' }, icon('phone', { size: 16 })),
        h('button', { type: 'button', class: 'call-who link-btn', title: `Open your conversation with ${name(c.peer)}`, onclick: () => onOpen?.(c.peer) }, name(c.peer)),
        h('span', { class: 'call-status', dataset: { testid: 'call-status' }, 'aria-live': 'polite' }, status),
        h('span', { class: 'call-spacer' }),
        h(
          'button',
          {
            type: 'button',
            class: c.muted ? 'btn btn-small call-mute on' : 'btn btn-small call-mute',
            'aria-pressed': String(Boolean(c.muted)),
            dataset: { testid: 'call-mute' },
            onclick: () => onMute?.(),
          },
          c.muted ? 'Unmute' : 'Mute',
        ),
        h('button', { type: 'button', class: 'btn btn-small btn-danger call-hangup', dataset: { testid: 'call-hangup' }, onclick: () => onHangUp?.() }, 'Hang up'),
      ),
    );
  }
  if (view?.notice) {
    nodes.push(h('div', { class: 'call-notice', role: 'status', dataset: { testid: 'call-notice' } }, view.notice));
  }
  container.replaceChildren(...nodes);
  container.hidden = nodes.length === 0;
}

/**
 * The body of a message tagged `+dsc/call`, or null for any other message.
 * `calls` is core/calls.js (lookup is cached and fetched once).
 */
export function callLineNode(msg, calls, { onAnswer } = {}) {
  const id = callIdOf(msg?.tags);
  if (!id || !calls || msg.deleted) return null;
  const call = calls.lookup(id);
  if (call === false) return null; // unreadable (calls off, or not ours): the plain text shows
  const ringingForMe = call && call.state === 'ringing' && call.direction === 'incoming' && !call.mine;
  return h(
    'div',
    { class: `msg-text call-line${call && call.state !== 'ended' ? ' live' : ''}`, dataset: { testid: 'call-line', callId: id, state: call ? call.state : 'loading' } },
    h('span', { class: 'call-icon' }, icon('phone', { size: 14 })),
    h('span', {}, call ? callLineText(call) : 'Call'),
    ringingForMe && onAnswer
      ? h('button', { type: 'button', class: 'btn btn-small call-line-answer', dataset: { testid: 'call-line-answer' }, onclick: () => onAnswer(id) }, 'Answer')
      : null,
  );
}

/**
 * A soft ring while a call rings for me. Browsers may block audio until the
 * page was used; then the banner and the tab title carry the ring alone.
 */
export function createRinger({ AudioContext: AC = globalThis.AudioContext || globalThis.webkitAudioContext, setInterval: setI = globalThis.setInterval?.bind(globalThis), clearInterval: clearI = globalThis.clearInterval?.bind(globalThis) } = {}) {
  let ctx = null;
  let timer = null;
  function beep() {
    try {
      if (!ctx && AC) ctx = new AC();
      if (!ctx || ctx.state === 'suspended') {
        ctx?.resume?.().catch(() => {});
        return;
      }
      const t = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 440;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.08, t + 0.05);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.8);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.85);
    } catch {
      // autoplay blocked or no audio: the banner still shows
    }
  }
  return {
    set(on) {
      if (on && !timer && setI) {
        beep();
        timer = setI(beep, 2_500);
      } else if (!on && timer) {
        clearI?.(timer);
        timer = null;
      }
    },
    get ringing() {
      return timer !== null;
    },
  };
}
