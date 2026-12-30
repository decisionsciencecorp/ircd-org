// 1:1 audio calls (core/calls.js) with a fake RTCPeerConnection, a fake
// microphone, a fake sidecar API, and a manual clock. No browser needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CALL_LINE_TEXT,
  CALL_TAG,
  CALL_TEXT,
  callIdOf,
  callLineText,
  createCalls,
  endedText,
  formatClock,
  formatDuration,
  micErrorText,
} from '../public/js/core/calls.js';
import { createApi } from '../public/js/core/api.js';
import { createClient } from '../public/js/core/client.js';
import { getConversation } from '../public/js/core/state.js';
import { memoryStorage } from '../public/js/core/storage.js';
import { createFakeClock, socketFactory } from './helpers/fakes.mjs';

const ID = 'c'.repeat(32);
const ID2 = 'd'.repeat(32);
const ICE = [{ urls: ['turn:turn.example:3478?transport=udp'], username: '1800000000:alice', credential: 'test-only' }];

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

function apiError(status, message) {
  return Object.assign(new Error(message), { name: 'ApiError', status });
}

function callObj(over = {}) {
  return {
    id: ID,
    conv: '@bob',
    caller: 'alice',
    callee: 'bob',
    direction: 'outgoing',
    state: 'ringing',
    reason: null,
    created: '2026-12-30T12:00:00.000Z',
    answered: null,
    ended: null,
    duration_secs: null,
    version: 1,
    mine: true,
    ...over,
  };
}

class FakePC {
  constructor(cfg) {
    this.cfg = cfg;
    this.tracks = [];
    this.localDescription = null;
    this.remoteDescription = null;
    this.added = [];
    this.closed = false;
    this.restarted = 0;
    this.offers = [];
    this.iceConnectionState = 'new';
    FakePC.all.push(this);
  }
  addTrack(track, stream) {
    this.tracks.push({ track, stream });
  }
  async createOffer(opts = {}) {
    this.offers.push(opts);
    return { type: 'offer', sdp: opts.iceRestart ? 'offer-restart' : 'offer-sdp' };
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'answer-sdp' };
  }
  async setLocalDescription(d) {
    this.localDescription = d;
  }
  async setRemoteDescription(d) {
    this.remoteDescription = d;
  }
  async addIceCandidate(c) {
    this.added.push(c);
  }
  restartIce() {
    this.restarted += 1;
  }
  close() {
    this.closed = true;
  }
  ice(state) {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }
}
FakePC.all = [];

function fakeStream() {
  const track = { kind: 'audio', enabled: true, stopped: false, stop() { this.stopped = true; } };
  return { track, getTracks: () => [track], getAudioTracks: () => [track] };
}

function fakeApi() {
  const log = [];
  const polls = [];
  const api = {
    log,
    polls,
    live: [],
    records: {},
    startResult: { call: callObj(), ice_servers: ICE },
    startError: null,
    answerResult: null,
    answerError: null,
    configError: null,
    async callsConfig() {
      log.push(['config']);
      if (api.configError) throw api.configError;
      return { enabled: true, ring_secs: 45, turn: true };
    },
    async calls() {
      log.push(['calls']);
      return { calls: api.live };
    },
    async call(id) {
      log.push(['call', id]);
      if (api.records[id]) return api.records[id];
      throw apiError(404, 'not found');
    },
    async startCall(conv) {
      log.push(['start', conv]);
      if (api.startError) throw api.startError;
      return api.startResult;
    },
    async answerCall(id) {
      log.push(['answer', id]);
      if (api.answerError) throw api.answerError;
      return api.answerResult;
    },
    async declineCall(id) {
      log.push(['decline', id]);
      return { call: callObj({ id, state: 'ended', reason: 'declined', direction: 'incoming' }) };
    },
    async leaveCall(id, body) {
      log.push(['leave', id, body]);
      return { call: callObj({ id, state: 'ended', reason: 'cancelled' }) };
    },
    async sendCallSignal(id, type, data) {
      log.push(['signal', id, type, data]);
      if (api.signalError) throw api.signalError;
      return { seq: 1 };
    },
    pollCallSignal(id, opts) {
      log.push(['poll', id, { after: opts.after, v: opts.v, wait: opts.wait }]);
      return new Promise((resolve, reject) => {
        const p = { id, opts, resolve, reject };
        polls.push(p);
        opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError', status: 0 })));
      });
    },
  };
  return api;
}

function setup({ mic = null, noMedia = false } = {}) {
  FakePC.all = [];
  const clock = createFakeClock();
  const api = fakeApi();
  const lines = [];
  const streams = [];
  const remote = [];
  let changes = 0;
  const calls = createCalls({
    api,
    getUserMedia: noMedia
      ? null
      : async (constraints) => {
          assert.deepEqual(constraints, { audio: true, video: false }, 'audio only, never the camera');
          if (mic) throw mic;
          const s = fakeStream();
          streams.push(s);
          return s;
        },
    RTCPeerConnection: FakePC,
    sendLine: (peer, id) => lines.push([peer, id]),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onChange: () => {
      changes += 1;
    },
    onRemoteStream: (s) => remote.push(s),
  });
  /** Answer the oldest waiting signal poll. */
  async function deliver(res) {
    await flush();
    const p = api.polls.shift();
    assert.ok(p, 'a signal poll is waiting');
    p.resolve(res);
    await flush();
  }
  const sent = (type) => api.log.filter((e) => e[0] === 'signal' && e[2] === type);
  return { clock, api, calls, lines, streams, remote, deliver, sent, changes: () => changes };
}

async function loaded(opts) {
  const t = setup(opts);
  await t.calls.ensureLoaded();
  assert.equal(t.calls.available, true);
  return t;
}

// ---------------------------------------------------------------- helpers

test('calls: tags, durations, clock, and texts', () => {
  assert.equal(CALL_TAG, '+dsc/call');
  assert.equal(callIdOf({ '+dsc/call': ID }), ID);
  assert.equal(callIdOf({ '+dsc/call': 'nope' }), null);
  assert.equal(callIdOf(null), null);
  assert.equal(formatDuration(42), '42 s');
  assert.equal(formatDuration(12 * 60 + 10), '12 min');
  assert.equal(formatDuration(3 * 3600 + 5 * 60), '3 h 5 min');
  assert.equal(formatClock(65_000), '1:05');
  assert.equal(formatClock(3_725_000), '1:02:05');
  assert.equal(callLineText(callObj({ state: 'ended', reason: 'completed', duration_secs: 720 })), 'Call · 12 min');
  assert.equal(callLineText(callObj({ state: 'ended', reason: 'missed' })), 'Missed call');
  assert.equal(callLineText(callObj({ state: 'ended', reason: 'cancelled' })), 'Missed call');
  assert.equal(callLineText(callObj({ state: 'ended', reason: 'declined' })), 'Declined');
  assert.equal(callLineText(callObj({ state: 'ended', reason: 'failed' })), 'Call failed');
  assert.equal(callLineText(callObj({ state: 'ringing' })), 'Calling…');
  assert.equal(callLineText(callObj({ state: 'active' })), 'Call in progress');
  assert.equal(callLineText(null), CALL_LINE_TEXT);
  assert.equal(endedText(callObj({ state: 'ended', reason: 'missed' })), 'No answer.');
  assert.equal(endedText(callObj({ state: 'ended', reason: 'missed', direction: 'incoming', conv: '@alice' })), 'Missed call.');
  assert.equal(endedText(callObj({ state: 'ended', reason: 'declined' })), 'bob declined.');
  assert.equal(endedText(callObj({ state: 'ended', reason: 'lost' })), CALL_TEXT.lost);
  assert.equal(endedText(callObj({ state: 'ended', reason: 'failed' })), CALL_TEXT.failed);
  assert.equal(endedText(callObj({ state: 'ended', reason: 'completed', duration_secs: 90 })), 'Call ended · 2 min.');
  assert.equal(micErrorText({ name: 'NotAllowedError' }), CALL_TEXT.denied);
  assert.equal(micErrorText({ name: 'NotFoundError' }), CALL_TEXT.noMic);
  assert.equal(micErrorText({ name: 'NotReadableError' }), CALL_TEXT.micBusy);
  assert.equal(micErrorText({ name: 'Weird' }), CALL_TEXT.micFailed);
});

// ---------------------------------------------------------------- feature detection

test('calls: a sidecar without [calls] (404) leaves calls off and never rings', async () => {
  const t = setup();
  t.api.configError = apiError(404, 'not found');
  await t.calls.ensureLoaded();
  assert.equal(t.calls.available, false);
  assert.deepEqual(t.api.log, [['config']], 'no list request when off');
  const r = await t.calls.start('bob');
  assert.equal(r.ok, false);
  assert.equal(t.streams.length, 0, 'the microphone is never opened');
  assert.equal(t.calls.lookup(ID), false, 'DM lines show their plain text');
  // Once known, not asked again.
  await t.calls.ensureLoaded();
  assert.equal(t.api.log.filter((e) => e[0] === 'config').length, 1);
});

test('calls: a network error on the config probe is retried later', async () => {
  const t = setup();
  t.api.configError = apiError(0, 'network error');
  await t.calls.ensureLoaded();
  assert.equal(t.calls.available, null);
  t.api.configError = null;
  await t.calls.ensureLoaded();
  assert.equal(t.calls.available, true);
});

// ---------------------------------------------------------------- the microphone first

for (const [name, text] of [
  ['NotAllowedError', CALL_TEXT.denied],
  ['NotFoundError', CALL_TEXT.noMic],
  ['NotReadableError', CALL_TEXT.micBusy],
]) {
  test(`calls: microphone ${name} is caught before anyone rings`, async () => {
    const t = await loaded({ mic: Object.assign(new Error('x'), { name }) });
    const r = await t.calls.start('bob');
    assert.deepEqual(r, { ok: false, text });
    assert.equal(t.api.log.filter((e) => e[0] === 'start').length, 0, 'no POST /v1/calls');
    assert.equal(t.calls.view().notice, text);
    assert.equal(t.calls.view().current, null);
  });
}

test('calls: no WebRTC (an in-app browser) explains where calls work', async () => {
  const t = await loaded({ noMedia: true });
  assert.equal(t.calls.supported, false);
  const r = await t.calls.start('bob');
  assert.deepEqual(r, { ok: false, text: CALL_TEXT.noMedia });
  assert.equal(t.api.log.filter((e) => e[0] === 'start').length, 0);
});

// ---------------------------------------------------------------- caller

test('calls: caller rings, sends the DM line once, offers after the answer, trickles candidates', async () => {
  const t = await loaded();
  const r = await t.calls.start('bob');
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(t.api.log.find((e) => e[0] === 'start'), ['start', '@bob']);
  assert.deepEqual(t.lines, [['bob', ID]], 'one tagged DM line from the caller');
  const pc = FakePC.all[0];
  assert.deepEqual(pc.cfg, { iceServers: ICE }, 'only the sidecar ICE servers, no public STUN');
  assert.equal(pc.tracks.length, 1);
  assert.equal(t.calls.view().current.phase, 'calling');
  assert.equal(t.sent('offer').length, 0, 'no offer while ringing');
  // The first poll asks from cursor 0 with the call version.
  await flush();
  assert.deepEqual(t.api.log.filter((e) => e[0] === 'poll')[0][2], { after: 0, v: 1, wait: 25 });

  // Bob answers: the call becomes active; the caller makes the offer.
  await t.deliver({ call: callObj({ state: 'active', version: 2 }), signals: [], cursor: 0 });
  assert.equal(t.sent('offer').length, 1);
  assert.deepEqual(t.sent('offer')[0][3], { type: 'offer', sdp: 'offer-sdp' });
  assert.equal(t.calls.view().current.phase, 'connecting');

  // Local candidates go to the sidecar; the end-of-candidates null does not.
  pc.onicecandidate({ candidate: { candidate: 'candidate:1 udp', sdpMid: '0', sdpMLineIndex: 0 } });
  pc.onicecandidate({ candidate: null });
  await flush();
  assert.equal(t.sent('candidate').length, 1);
  assert.equal(t.sent('candidate')[0][3].candidate, 'candidate:1 udp');

  // Bob's answer and candidate arrive.
  await t.deliver({
    call: callObj({ state: 'active', version: 2 }),
    signals: [
      { seq: 1, type: 'answer', data: { type: 'answer', sdp: 'their-answer' } },
      { seq: 2, type: 'candidate', data: { candidate: 'candidate:9 udp' } },
    ],
    cursor: 2,
  });
  assert.deepEqual(pc.remoteDescription, { type: 'answer', sdp: 'their-answer' });
  assert.deepEqual(pc.added, [{ candidate: 'candidate:9 udp' }]);
  await flush();
  assert.deepEqual(t.api.log.filter((e) => e[0] === 'poll').at(-1)[2], { after: 2, v: 2, wait: 25 });

  // Connected: the timer runs.
  pc.ontrack({ streams: ['remote-stream'], track: {} });
  assert.deepEqual(t.remote, ['remote-stream']);
  pc.ice('connected');
  assert.equal(t.calls.view().current.phase, 'connected');
  t.clock.advance(65_000);
  assert.equal(t.calls.view().current.elapsedMs, 65_000);
  assert.equal(t.sent('offer').length, 1, 'no second offer');
});

test('calls: both pressed Call at once: the second caller ends up answering, and sends no DM line', async () => {
  const t = await loaded();
  t.api.startResult = {
    call: callObj({ direction: 'incoming', conv: '@bob', caller: 'bob', callee: 'alice', state: 'active', mine: true }),
    ice_servers: ICE,
  };
  assert.equal((await t.calls.start('bob')).ok, true);
  assert.deepEqual(t.lines, [], 'only the original caller sends the line');
  await t.deliver({ call: callObj({ direction: 'incoming', state: 'active', version: 2 }), signals: [{ seq: 1, type: 'offer', data: { type: 'offer', sdp: 'o' } }], cursor: 1 });
  assert.equal(t.sent('offer').length, 0, 'the callee never offers');
  assert.equal(t.sent('answer').length, 1);
});

test('calls: busy and other refusals at start', async () => {
  const t = await loaded();
  t.api.startError = apiError(409, 'peer is on another call');
  const r = await t.calls.start('bob');
  assert.deepEqual(r, { ok: false, text: 'bob is on another call.' });
  assert.equal(t.streams[0].track.stopped, true, 'the microphone is released');
  assert.equal(t.calls.view().current, null);
  assert.deepEqual(t.lines, []);
  t.api.startError = apiError(409, 'you are already in a call');
  assert.equal((await t.calls.start('bob')).text, CALL_TEXT.busySelf);
});

for (const [reason, text] of [
  ['declined', 'bob declined.'],
  ['missed', 'No answer.'],
  ['lost', CALL_TEXT.lost],
  ['restart', CALL_TEXT.restart],
]) {
  test(`calls: the call ends with ${reason}: media stops and the bar says so`, async () => {
    const t = await loaded();
    await t.calls.start('bob');
    const pc = FakePC.all[0];
    await t.deliver({ call: callObj({ state: 'ended', reason, version: 3 }), signals: [], cursor: 0 });
    const v = t.calls.view();
    assert.equal(v.current, null);
    assert.equal(v.notice, text);
    assert.equal(pc.closed, true);
    assert.equal(t.streams[0].track.stopped, true);
    assert.equal(t.api.polls.length, 0, 'polling stopped');
    assert.equal(t.remote.at(-1), null, 'remote audio detached');
    // The notice fades.
    t.clock.advance(10_000);
    assert.equal(t.calls.view().notice, null);
  });
}

test('calls: mute toggles the track; hang up leaves, stops tracks, closes the connection, aborts the poll', async () => {
  const t = await loaded();
  await t.calls.start('bob');
  await t.deliver({ call: callObj({ state: 'active', version: 2 }), signals: [], cursor: 0 });
  assert.equal(t.calls.toggleMute(), true);
  assert.equal(t.streams[0].track.enabled, false);
  assert.equal(t.calls.view().current.muted, true);
  assert.equal(t.calls.toggleMute(), false);
  assert.equal(t.streams[0].track.enabled, true);
  await flush();
  const waiting = t.api.polls.length;
  assert.equal(waiting, 1);
  await t.calls.hangUp();
  await flush();
  assert.deepEqual(t.api.log.find((e) => e[0] === 'leave'), ['leave', ID, {}]);
  assert.equal(t.streams[0].track.stopped, true);
  assert.equal(FakePC.all[0].closed, true);
  assert.equal(t.calls.view().current, null);
  assert.equal(t.api.log.filter((e) => e[0] === 'poll').length, 2, 'no poll after hanging up');
  assert.equal(t.calls.toggleMute(), false, 'nothing to mute');
});

test('calls: ICE failure before connecting leaves with reason failed', async () => {
  const t = await loaded();
  await t.calls.start('bob');
  await t.deliver({ call: callObj({ state: 'active', version: 2 }), signals: [], cursor: 0 });
  FakePC.all[0].ice('failed');
  await flush();
  assert.deepEqual(t.api.log.find((e) => e[0] === 'leave'), ['leave', ID, { reason: 'failed' }]);
  assert.equal(t.calls.view().notice, CALL_TEXT.failed);
  assert.equal(t.streams[0].track.stopped, true);
});

test('calls: a dropped connection restarts ICE and shows Reconnecting…', async () => {
  const t = await loaded();
  await t.calls.start('bob');
  await t.deliver({ call: callObj({ state: 'active', version: 2 }), signals: [], cursor: 0 });
  const pc = FakePC.all[0];
  pc.ice('connected');
  pc.ice('disconnected');
  await flush();
  assert.equal(t.calls.view().current.phase, 'reconnecting');
  assert.equal(pc.restarted, 1);
  assert.deepEqual(t.sent('offer').at(-1)[3], { type: 'offer', sdp: 'offer-restart' });
  pc.ice('connected');
  assert.equal(t.calls.view().current.phase, 'connected');
});

test('calls: a signal poll refused with 403 (another device holds the leg) ends the call here', async () => {
  const t = await loaded();
  await t.calls.start('bob');
  await flush();
  t.api.polls.shift().reject(apiError(403, 'not your call leg'));
  await flush();
  assert.equal(t.calls.view().current, null);
  assert.equal(t.calls.view().notice, CALL_TEXT.otherLeg);
  assert.equal(t.streams[0].track.stopped, true);
});

test('calls: a poll network error is retried with a delay', async () => {
  const t = await loaded();
  await t.calls.start('bob');
  await flush();
  t.api.polls.shift().reject(apiError(0, 'network error'));
  await flush();
  assert.equal(t.api.polls.length, 0, 'waiting before the retry');
  t.clock.advance(1_000);
  await flush();
  assert.equal(t.api.polls.length, 1);
  assert.ok(t.calls.view().current, 'still in the call');
});

// ---------------------------------------------------------------- callee

test('calls: an incoming call rings; answering binds this tab and answers the offer', async () => {
  const t = await loaded();
  const ringing = callObj({ direction: 'incoming', conv: '@carol', caller: 'carol', callee: 'alice', mine: false });
  t.api.live = [ringing];
  await t.calls.onHint();
  assert.deepEqual(t.calls.view().incoming, [{ id: ID, peer: 'carol' }]);
  t.api.answerResult = { call: { ...ringing, state: 'active', mine: true, version: 2 }, ice_servers: ICE };
  assert.deepEqual(await t.calls.answer(ID), { ok: true });
  assert.deepEqual(t.api.log.find((e) => e[0] === 'answer'), ['answer', ID]);
  assert.deepEqual(t.calls.view().incoming, []);
  assert.equal(t.calls.view().current.peer, 'carol');
  assert.deepEqual(t.lines, [], 'the callee sends no DM line');
  const pc = FakePC.all[0];
  // A candidate that arrives before the offer waits for it.
  await t.deliver({
    call: { ...ringing, state: 'active', mine: true, version: 2 },
    signals: [
      { seq: 3, type: 'candidate', data: { candidate: 'early' } },
      { seq: 4, type: 'offer', data: { type: 'offer', sdp: 'their-offer' } },
    ],
    cursor: 4,
  });
  assert.deepEqual(pc.remoteDescription, { type: 'offer', sdp: 'their-offer' });
  assert.deepEqual(pc.added, [{ candidate: 'early' }]);
  assert.deepEqual(t.sent('answer')[0][3], { type: 'answer', sdp: 'answer-sdp' });
  assert.equal(t.sent('offer').length, 0);
});

test('calls: answering with the microphone refused does not answer', async () => {
  const t = await loaded({ mic: Object.assign(new Error('x'), { name: 'NotAllowedError' }) });
  t.api.live = [callObj({ direction: 'incoming', conv: '@carol', mine: false })];
  await t.calls.refresh();
  const r = await t.calls.answer(ID);
  assert.equal(r.text, CALL_TEXT.denied);
  assert.equal(t.api.log.filter((e) => e[0] === 'answer').length, 0);
});

test('calls: decline stops the ringing everywhere', async () => {
  const t = await loaded();
  t.api.live = [callObj({ direction: 'incoming', conv: '@carol', mine: false })];
  await t.calls.refresh();
  await t.calls.decline(ID);
  assert.deepEqual(t.api.log.find((e) => e[0] === 'decline'), ['decline', ID]);
  assert.deepEqual(t.calls.view().incoming, []);
});

test('calls: answered on another device stops the ringing here and says so', async () => {
  const t = await loaded();
  const ringing = callObj({ direction: 'incoming', conv: '@carol', mine: false });
  t.api.live = [ringing];
  await t.calls.refresh();
  assert.equal(t.calls.view().incoming.length, 1);
  t.api.live = [{ ...ringing, state: 'active', version: 2 }];
  await t.calls.onHint();
  assert.deepEqual(t.calls.view().incoming, []);
  assert.equal(t.calls.view().notice, CALL_TEXT.elsewhere);
  // Too late on this device: the sidecar refuses.
  t.api.answerError = apiError(409, 'answered on another device');
  const r = await t.calls.answer(ID);
  assert.equal(r.text, CALL_TEXT.elsewhere);
  assert.equal(t.streams[0].track.stopped, true);
});

test('calls: DM line lookups are cached, refreshed on a hint while live, and 404 shows the plain text', async () => {
  const t = await loaded();
  t.api.records[ID] = callObj({ state: 'active' });
  assert.equal(t.calls.lookup(ID), null, 'loading');
  await flush();
  assert.equal(t.calls.lookup(ID).state, 'active');
  assert.equal(t.api.log.filter((e) => e[0] === 'call').length, 1);
  t.api.records[ID] = callObj({ state: 'ended', reason: 'completed', duration_secs: 60 });
  await t.calls.onHint();
  assert.equal(t.calls.lookup(ID), null, 'a live call is fetched again after a hint');
  await flush();
  assert.equal(callLineText(t.calls.lookup(ID)), 'Call · 1 min');
  await t.calls.onHint();
  assert.equal(t.calls.lookup(ID).state, 'ended', 'ended calls stay cached');
  assert.equal(t.calls.lookup(ID2), null);
  await flush();
  assert.equal(t.calls.lookup(ID2), false);
  assert.equal(t.calls.lookup('not-an-id'), false);
});

test('calls: sign-out hangs up and forgets everything', async () => {
  const t = await loaded();
  await t.calls.start('bob');
  t.calls.reset();
  await flush();
  assert.equal(t.calls.available, null);
  assert.equal(t.calls.view().current, null);
  assert.equal(t.streams[0].track.stopped, true);
  assert.ok(t.api.log.some((e) => e[0] === 'leave'));
});

// ---------------------------------------------------------------- the DM line on IRC

test('calls: the caller client sends @+dsc/call=<id> PRIVMSG peer :started a call in Toight', () => {
  const clock = createFakeClock();
  const sf = socketFactory();
  const client = createClient({
    config: { workspace: 'Toight', ircUrl: '/irc', defaultChannels: [], allowInsecure: false },
    location: { protocol: 'https:', host: 'chat.test' },
    createSocket: sf.create,
    storage: memoryStorage(),
    timers: clock,
    now: clock.now,
    random: () => 1,
    pacing: { limit: 10_000 },
  });
  client.signIn('alice', 'pw');
  const s = sf.sockets[0];
  s.open();
  s.recv(':srv CAP * LS :message-tags server-time account-tag batch sasl=PLAIN draft/chathistory echo-message');
  const req = s.sent.find((l) => l.startsWith('CAP REQ'));
  s.recv(`:srv CAP * ACK :${req.slice('CAP REQ :'.length)}`);
  s.recv('AUTHENTICATE +');
  s.recv(':srv 903 * :SASL authentication successful');
  s.recv(':srv 001 alice :Welcome');
  const n = s.sent.length;
  assert.equal(client.sendCallLine('bob', ID), true);
  assert.deepEqual(s.since(n), [`@+dsc/call=${ID} PRIVMSG bob :${CALL_LINE_TEXT}`]);
  const local = getConversation(client.state, 'bob').log.items.at(-1);
  assert.equal(callIdOf(local.tags), ID, 'the local echo carries the tag for rendering');
  assert.equal(client.sendCallLine('#general', ID), false, 'DMs only');
  assert.equal(client.sendCallLine('bob', 'x'), false, 'call ids only');
});

// ---------------------------------------------------------------- API paths

test('calls: api.js routes and id checks', async () => {
  const seen = [];
  const api = createApi({
    fetch: async (url, init) => {
      seen.push([init.method, url, init.body ?? null]);
      if (url.endsWith('/v1/session')) return { ok: true, status: 200, json: async () => ({ token: 't', account: 'alice' }) };
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  api.setCredentials('alice', 'pw');
  await api.callsConfig();
  await api.calls();
  await api.call(ID);
  await api.startCall('@bob');
  await api.answerCall(ID);
  await api.declineCall(ID);
  await api.leaveCall(ID, { reason: 'failed' });
  await api.sendCallSignal(ID, 'offer', { type: 'offer', sdp: 'x' });
  await api.pollCallSignal(ID, { after: 3, v: 2, wait: 25 });
  const calls = seen.filter((x) => !x[1].endsWith('/v1/session'));
  assert.deepEqual(
    calls.map((x) => `${x[0]} ${x[1]}`),
    [
      'GET /api/v1/calls/config',
      'GET /api/v1/calls?active=1',
      `GET /api/v1/calls/${ID}`,
      'POST /api/v1/calls',
      `POST /api/v1/calls/${ID}/answer`,
      `POST /api/v1/calls/${ID}/decline`,
      `POST /api/v1/calls/${ID}/leave`,
      `POST /api/v1/calls/${ID}/signal`,
      `GET /api/v1/calls/${ID}/signal?after=3&v=2&wait=25`,
    ],
  );
  assert.equal(calls[3][2], JSON.stringify({ conv: '@bob' }));
  assert.equal(calls[6][2], JSON.stringify({ reason: 'failed' }));
  assert.equal(calls[7][2], JSON.stringify({ type: 'offer', data: { type: 'offer', sdp: 'x' } }));
  await assert.rejects(api.call('../x'), { status: 400 });
  await assert.rejects(api.answerCall('nope'), { status: 400 });
  await assert.rejects(api.pollCallSignal('nope'), { status: 400 });
});

test('calls: the callee whose connection fails after it worked hangs up as connection lost', async () => {
  const t = await loaded();
  const ringing = callObj({ direction: 'incoming', conv: '@carol', caller: 'carol', callee: 'alice', mine: false });
  t.api.answerResult = { call: { ...ringing, state: 'active', mine: true, version: 2 }, ice_servers: [] };
  await t.calls.answer(ID);
  const pc = FakePC.all[0];
  assert.deepEqual(pc.cfg, { iceServers: [] }, 'a LAN-only install hands out no ICE servers');
  pc.ice('completed');
  pc.ice('failed');
  await flush();
  assert.deepEqual(t.api.log.find((e) => e[0] === 'leave'), ['leave', ID, {}]);
  assert.equal(t.calls.view().notice, CALL_TEXT.lost);
});

test('calls: a refresh notices a held call that ended between polls', async () => {
  const t = await loaded();
  await t.calls.start('bob');
  await t.deliver({ call: callObj({ state: 'active', version: 2 }), signals: [], cursor: 0 });
  t.api.live = [];
  t.api.records[ID] = callObj({ state: 'ended', reason: 'completed', duration_secs: 30, version: 3 });
  await t.calls.onHint();
  await flush();
  assert.equal(t.calls.view().current, null);
  assert.equal(t.calls.view().notice, 'Call ended · 30 s.');
});
