// Call chrome (ui/calls-ui.js): ringing banner, call bar, DM line (mini DOM).

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { callAreaSig, callLineNode, createRinger, renderCallArea } from '../public/js/ui/calls-ui.js';
import { installMiniDom } from './helpers/mini-dom.mjs';

let uninstall;
before(() => {
  uninstall = installMiniDom();
});
after(() => uninstall());

const ID = 'c'.repeat(32);

function byTestId(root, id) {
  const out = [];
  const walk = (n) => {
    if (n.dataset && n.dataset.testid === id) out.push(n);
    for (const c of n.childNodes || []) walk(c);
  };
  walk(root);
  return out;
}

test('call area: ringing banner with Answer / Decline, the call bar, the notice', () => {
  const area = document.createElement('div');
  const got = [];
  const handlers = {
    name: (a) => (a === 'bob' ? 'Bob B' : a),
    onAnswer: (id) => got.push(['answer', id]),
    onDecline: (id) => got.push(['decline', id]),
    onHangUp: () => got.push(['hangup']),
    onMute: () => got.push(['mute']),
    onOpen: (p) => got.push(['open', p]),
  };
  renderCallArea(area, { incoming: [{ id: ID, peer: 'bob' }], current: null, notice: null }, handlers);
  assert.equal(area.hidden, false);
  const ring = byTestId(area, 'call-ring')[0];
  assert.match(ring.textContent, /Bob B is calling/);
  byTestId(area, 'call-answer')[0].click();
  byTestId(area, 'call-decline')[0].click();
  assert.deepEqual(got, [['answer', ID], ['decline', ID]]);

  const cur = { id: ID, peer: 'bob', direction: 'outgoing', phase: 'connected', muted: true, elapsedMs: 75_000 };
  renderCallArea(area, { incoming: [], current: cur, notice: null }, handlers);
  assert.equal(byTestId(area, 'call-status')[0].textContent, '1:15');
  assert.equal(byTestId(area, 'call-mute')[0].textContent, 'Unmute');
  byTestId(area, 'call-mute')[0].click();
  byTestId(area, 'call-hangup')[0].click();
  assert.deepEqual(got.slice(2), [['mute'], ['hangup']]);
  renderCallArea(area, { incoming: [], current: { ...cur, phase: 'calling', muted: false }, notice: null }, handlers);
  assert.equal(byTestId(area, 'call-status')[0].textContent, 'Calling…');

  renderCallArea(area, { incoming: [], current: null, notice: 'No answer.' }, handlers);
  assert.equal(byTestId(area, 'call-notice')[0].textContent, 'No answer.');
  renderCallArea(area, { incoming: [], current: null, notice: null }, handlers);
  assert.equal(area.hidden, true);
  renderCallArea(area, null, handlers);
  assert.equal(area.hidden, true);
});

test('call area signature changes with the timer second, not every millisecond', () => {
  const v = (ms) => ({ incoming: [], current: { id: ID, peer: 'bob', phase: 'connected', muted: false, elapsedMs: ms }, notice: null });
  assert.equal(callAreaSig(v(1000)), callAreaSig(v(1500)));
  assert.notEqual(callAreaSig(v(1000)), callAreaSig(v(2000)));
  assert.equal(callAreaSig(null), '');
});

test('DM line: state from the sidecar, Answer while it rings for me, plain text when unreadable', () => {
  const records = new Map();
  const calls = { lookup: (id) => (records.has(id) ? records.get(id) : null) };
  const msg = { tags: { '+dsc/call': ID }, deleted: false };
  assert.equal(callLineNode({ tags: {} }, calls), null);
  assert.equal(callLineNode({ ...msg, deleted: true }, calls), null);
  assert.equal(callLineNode(msg, calls).dataset.state, 'loading');
  records.set(ID, { id: ID, state: 'ended', reason: 'completed', duration_secs: 720, direction: 'outgoing' });
  assert.match(callLineNode(msg, calls).textContent, /Call · 12 min/);
  records.set(ID, { id: ID, state: 'ringing', direction: 'incoming', mine: false });
  const answered = [];
  const node = callLineNode(msg, calls, { onAnswer: (id) => answered.push(id) });
  byTestId(node, 'call-line-answer')[0].click();
  assert.deepEqual(answered, [ID]);
  records.set(ID, false);
  assert.equal(callLineNode(msg, calls), null);
});

test('ringer: rings on an interval, tolerates no audio, stops', () => {
  let timer = null;
  const r = createRinger({
    AudioContext: null,
    setInterval: (fn) => (timer = fn),
    clearInterval: () => (timer = null),
  });
  r.set(true);
  assert.equal(r.ringing, true);
  assert.equal(typeof timer, 'function');
  timer();
  r.set(false);
  assert.equal(r.ringing, false);
  const blocked = createRinger({
    AudioContext: class {
      constructor() {
        throw new Error('autoplay');
      }
    },
    setInterval: () => 1,
    clearInterval: () => {},
  });
  blocked.set(true);
  assert.equal(blocked.ringing, true);
});
