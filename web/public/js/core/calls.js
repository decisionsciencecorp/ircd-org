// 1:1 audio calls from a DM (sidecar /v1/calls, docs/dev/calls.md).
//
// The sidecar owns ringing, membership, timeouts, and relaying the WebRTC
// setup messages; this module owns the microphone, the RTCPeerConnection,
// and what the call bar and ringing banner show. Media goes browser to
// browser (relayed by the operator's TURN server when needed). Call setup
// never travels over IRC: the only IRC line is the caller's one DM line
// tagged `+dsc/call=<id>` (sendLine below), so the call shows in history.
//
// - Feature detection: GET /v1/calls/config; 404 means calls are off and
//   the Call button stays hidden.
// - Start: the microphone first (a refusal is caught before anyone rings),
//   then POST /v1/calls, then the signal long poll. The caller makes the
//   offer once the call is answered; the callee answers it. ICE candidates
//   trickle through the sidecar. No public STUN server: only the
//   `ice_servers` the sidecar hands out (the operator's TURN).
// - Incoming: the account-scoped `calls` change hint -> refresh() lists
//   live calls; a ringing incoming call not held by this tab rings.
// - The signal poll keeps this leg alive; a leg that stops polling for about
//   40 s is ended by the sidecar.
//
// No DOM. Injected: api (core/api.js), getUserMedia, RTCPeerConnection,
// sendLine(peer, id), now, setTimeout / clearTimeout, onChange, onRemoteStream.

/** Client tag on the caller's DM line: the call id only. */
export const CALL_TAG = '+dsc/call';
/** Text of the DM line; IRC clients see only this. */
export const CALL_LINE_TEXT = 'started a call in Toight';
/** Seconds one signal poll may wait (the sidecar's maximum). */
export const SIGNAL_WAIT_S = 25;
/** Delays before polling again after a network error. */
export const SIGNAL_RETRY_MS = Object.freeze([1_000, 2_000, 4_000, 8_000]);
/** How long an ended call's message stays in the call bar. */
export const ENDED_SHOW_MS = 6_000;
/** Call ids: 32 lowercase hex characters, like file ids. */
const CALL_ID_RE = /^[0-9a-f]{32}$/;

export const CALL_TEXT = Object.freeze({
  noMedia: 'Open Toight in your browser or the Toight app to make calls.',
  denied: "Toight can't use your microphone. Allow it in your browser's site settings, or reply in chat instead.",
  noMic: 'No microphone found.',
  micBusy: 'Your microphone is in use by another app.',
  micFailed: "Toight can't use your microphone.",
  busySelf: 'You are already in a call.',
  failed: "Couldn't connect the call. Your network may block calls.",
  lost: 'Call ended: connection lost.',
  restart: 'Call ended: the server restarted.',
  elsewhere: 'Answered on another device.',
  otherLeg: 'This call continues on another device.',
  unavailable: 'Calls are not available right now.',
});

/** Whether `id` has the shape of a call id. */
export function isCallId(id) {
  return typeof id === 'string' && CALL_ID_RE.test(id);
}

/** The call id a message's tags carry, or null. */
export function callIdOf(tags) {
  const v = tags ? tags[CALL_TAG] : null;
  return isCallId(v) ? v : null;
}

/** The peer account of a call as seen by me (`conv` is `@peer`). */
export function peerOf(call) {
  if (!call) return '';
  if (typeof call.conv === 'string' && call.conv.startsWith('@')) return call.conv.slice(1);
  return call.direction === 'outgoing' ? call.callee || '' : call.caller || '';
}

/** "12 min", "45 s". */
export function formatDuration(secs) {
  const s = Math.max(0, Math.round(Number(secs) || 0));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const hr = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${hr} h ${rest} min` : `${hr} h`;
}

/** "0:42", "12:05", "1:02:03" for the call bar timer. */
export function formatClock(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** What the call bar says when a call ends, from my side. */
export function endedText(call) {
  if (!call) return 'Call ended.';
  const outgoing = call.direction === 'outgoing';
  const peer = peerOf(call) || 'They';
  switch (call.reason) {
    case 'missed':
      return outgoing ? 'No answer.' : 'Missed call.';
    case 'declined':
      return outgoing ? `${peer} declined.` : 'Declined.';
    case 'cancelled':
      return outgoing ? 'Call cancelled.' : 'Missed call.';
    case 'lost':
      return CALL_TEXT.lost;
    case 'failed':
      return CALL_TEXT.failed;
    case 'restart':
      return CALL_TEXT.restart;
    default:
      return call.duration_secs ? `Call ended · ${formatDuration(call.duration_secs)}.` : 'Call ended.';
  }
}

/** The DM line for a message tagged `+dsc/call`, from the sidecar's call record. */
export function callLineText(call) {
  if (!call) return CALL_LINE_TEXT;
  if (call.state === 'ringing') return 'Calling…';
  if (call.state === 'active') return 'Call in progress';
  switch (call.reason) {
    case 'missed':
    case 'cancelled':
      return 'Missed call';
    case 'declined':
      return 'Declined';
    case 'failed':
      return 'Call failed';
    default:
      return call.duration_secs ? `Call · ${formatDuration(call.duration_secs)}` : 'Call ended';
  }
}

/** Readable text for a getUserMedia failure. */
export function micErrorText(e) {
  const name = e && e.name;
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return CALL_TEXT.denied;
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return CALL_TEXT.noMic;
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return CALL_TEXT.micBusy;
  return CALL_TEXT.micFailed;
}

/** Readable text for a refused POST /v1/calls. */
export function startErrorText(e, peer) {
  const msg = String(e?.message || '');
  if (e?.status === 409 && /peer|other call|busy/i.test(msg) && !/already/i.test(msg)) return `${peer} is on another call.`;
  if (e?.status === 409 && /already/i.test(msg)) return CALL_TEXT.busySelf;
  if (e?.status === 404) return msg && msg !== 'not found' ? `Can't call ${peer}: ${msg}.` : CALL_TEXT.unavailable;
  if (e?.status === 0) return 'The call service could not be reached.';
  return msg ? `Couldn't start the call: ${msg}.` : "Couldn't start the call.";
}

function plainDescription(d) {
  if (!d) return null;
  return { type: d.type, sdp: d.sdp };
}

function plainCandidate(c) {
  if (!c) return null;
  if (typeof c.toJSON === 'function') return c.toJSON();
  return { candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null, usernameFragment: c.usernameFragment ?? null };
}

export function createCalls({
  api,
  getUserMedia = null,
  RTCPeerConnection: PC = null,
  sendLine = () => false,
  now = () => Date.now(),
  setTimeout: setT = globalThis.setTimeout?.bind(globalThis),
  clearTimeout: clearT = globalThis.clearTimeout?.bind(globalThis),
  AbortController: AC = globalThis.AbortController,
  onChange = () => {},
  onRemoteStream = () => {},
} = {}) {
  let available = null; // null: unknown, true / false after GET /v1/calls/config
  let config = null;
  let loading = null;
  let session = 0; // bumps on reset(): late answers from an old sign-in are dropped
  let current = null; // the call this tab holds (see newCurrent)
  let incoming = []; // ringing calls for me, not held here: [{id, peer, call}]
  let notice = null; // {text, until}: the last ended call or error
  let noticeTimer = null;
  let elsewhere = new Set(); // incoming ids answered on another device (noted once)
  const lined = new Set(); // call ids this tab already sent the DM line for
  const cache = new Map(); // id -> call object (for DM lines)
  const pendingLookups = new Map();

  const changed = () => onChange();

  function setNotice(text, ms = ENDED_SHOW_MS) {
    notice = text ? { text, until: now() + ms } : null;
    if (noticeTimer && clearT) clearT(noticeTimer);
    noticeTimer = null;
    if (text && setT) {
      noticeTimer = setT(() => {
        noticeTimer = null;
        notice = null;
        changed();
      }, ms);
    }
  }

  function remember(call) {
    if (call && isCallId(call.id)) cache.set(call.id, call);
  }

  // ------------------------------------------------------------ media

  function mediaSupported() {
    return typeof getUserMedia === 'function' && typeof PC === 'function';
  }

  async function openMic() {
    if (!mediaSupported()) throw Object.assign(new Error(CALL_TEXT.noMedia), { callText: CALL_TEXT.noMedia });
    try {
      return await getUserMedia({ audio: true, video: false });
    } catch (e) {
      throw Object.assign(new Error(micErrorText(e)), { callText: micErrorText(e) });
    }
  }

  function stopStream(stream) {
    if (!stream || typeof stream.getTracks !== 'function') return;
    for (const t of stream.getTracks()) {
      try {
        t.stop();
      } catch {
        // already stopped
      }
    }
  }

  // ------------------------------------------------------------ the held call

  function newCurrent(call, stream, iceServers) {
    return {
      id: call.id,
      call,
      peer: peerOf(call),
      direction: call.direction,
      stream,
      iceServers: Array.isArray(iceServers) ? iceServers : [],
      pc: null,
      phase: call.state === 'active' ? 'connecting' : 'calling',
      muted: false,
      connectedAt: null,
      everConnected: false,
      offered: false,
      remoteSet: false,
      queued: [], // candidates that arrived before the remote description
      cursor: 0,
      polling: false,
      abort: null,
      retry: 0,
      ending: false,
      session,
    };
  }

  function makePc(cur) {
    const pc = new PC({ iceServers: cur.iceServers });
    cur.pc = pc;
    for (const track of cur.stream?.getTracks?.() || []) pc.addTrack(track, cur.stream);
    pc.onicecandidate = (ev) => {
      if (!ev || !ev.candidate || current !== cur) return;
      signal(cur, 'candidate', plainCandidate(ev.candidate));
    };
    pc.ontrack = (ev) => {
      if (current !== cur) return;
      const stream = ev?.streams?.[0] || null;
      onRemoteStream(stream, ev?.track || null);
    };
    pc.oniceconnectionstatechange = () => onIceState(cur);
    return pc;
  }

  function onIceState(cur) {
    if (current !== cur || !cur.pc) return;
    const s = cur.pc.iceConnectionState;
    if (s === 'connected' || s === 'completed') {
      if (!cur.everConnected) cur.connectedAt = now();
      cur.everConnected = true;
      cur.phase = 'connected';
      changed();
    } else if (s === 'disconnected') {
      cur.phase = 'reconnecting';
      changed();
      // The caller restarts ICE with a fresh offer; the callee answers it.
      if (cur.direction === 'outgoing') restartIce(cur);
    } else if (s === 'failed') {
      if (cur.everConnected) {
        // Try once more before giving up: the sidecar ends the call if a leg stops polling.
        cur.phase = 'reconnecting';
        changed();
        if (cur.direction === 'outgoing') restartIce(cur);
        else leave(cur, null, CALL_TEXT.lost);
      } else {
        leave(cur, 'failed', CALL_TEXT.failed);
      }
    }
  }

  async function restartIce(cur) {
    try {
      if (typeof cur.pc.restartIce === 'function') cur.pc.restartIce();
      const offer = await cur.pc.createOffer({ iceRestart: true });
      if (current !== cur) return;
      await cur.pc.setLocalDescription(offer);
      await signal(cur, 'offer', plainDescription(cur.pc.localDescription || offer));
    } catch {
      // the next state change tries again, or the sidecar ends the call
    }
  }

  async function signal(cur, type, data) {
    try {
      await api.sendCallSignal(cur.id, type, data);
      return true;
    } catch (e) {
      if (current !== cur) return false;
      if (e?.status === 403) end(cur, CALL_TEXT.otherLeg);
      else if (e?.status === 404) end(cur, CALL_TEXT.unavailable);
      // 409 (not active yet / ended): the poll learns the state.
      return false;
    }
  }

  async function makeOffer(cur) {
    if (cur.offered || !cur.pc) return;
    cur.offered = true;
    try {
      const offer = await cur.pc.createOffer();
      if (current !== cur) return;
      await cur.pc.setLocalDescription(offer);
      await signal(cur, 'offer', plainDescription(cur.pc.localDescription || offer));
    } catch {
      if (current === cur) leave(cur, 'failed', CALL_TEXT.failed);
    }
  }

  async function onSignal(cur, s) {
    const pc = cur.pc;
    if (!pc || !s || typeof s.type !== 'string') return;
    try {
      if (s.type === 'offer' && s.data) {
        await pc.setRemoteDescription(s.data);
        cur.remoteSet = true;
        await flushCandidates(cur);
        const answer = await pc.createAnswer();
        if (current !== cur) return;
        await pc.setLocalDescription(answer);
        await signal(cur, 'answer', plainDescription(pc.localDescription || answer));
      } else if (s.type === 'answer' && s.data) {
        await pc.setRemoteDescription(s.data);
        cur.remoteSet = true;
        await flushCandidates(cur);
      } else if (s.type === 'candidate' && s.data) {
        if (cur.remoteSet) await pc.addIceCandidate(s.data);
        else cur.queued.push(s.data);
      }
    } catch {
      // A bad or stale message: ICE failure (if it comes to that) ends the call.
    }
  }

  async function flushCandidates(cur) {
    const list = cur.queued;
    cur.queued = [];
    for (const c of list) {
      try {
        await cur.pc.addIceCandidate(c);
      } catch {
        // ignore one bad candidate
      }
    }
  }

  /** Apply the sidecar's view of the held call. */
  function applyCall(cur, call) {
    if (!call || call.id !== cur.id) return;
    cur.call = call;
    remember(call);
    if (call.state === 'ended') {
      end(cur, endedText(call));
      return;
    }
    if (call.state === 'active') {
      if (!call.mine) {
        end(cur, CALL_TEXT.otherLeg);
        return;
      }
      if (cur.phase === 'calling') cur.phase = 'connecting';
      if (cur.direction === 'outgoing') makeOffer(cur);
    }
    changed();
  }

  async function pollLoop(cur) {
    if (cur.polling) return;
    cur.polling = true;
    while (current === cur && !cur.ending && cur.session === session) {
      cur.abort = AC ? new AC() : null;
      let res;
      try {
        res = await api.pollCallSignal(cur.id, {
          after: cur.cursor,
          v: cur.call?.version,
          wait: SIGNAL_WAIT_S,
          signal: cur.abort?.signal,
        });
        cur.retry = 0;
      } catch (e) {
        if (current !== cur || cur.ending) break;
        if (e?.status === 403) {
          end(cur, CALL_TEXT.otherLeg);
          break;
        }
        if (e?.status === 404) {
          end(cur, CALL_TEXT.unavailable);
          break;
        }
        const delay = SIGNAL_RETRY_MS[Math.min(cur.retry, SIGNAL_RETRY_MS.length - 1)];
        cur.retry += 1;
        await new Promise((r) => (setT ? setT(r, delay) : r()));
        continue;
      }
      if (current !== cur || cur.ending) break;
      if (res && Number.isSafeInteger(res.cursor) && res.cursor > cur.cursor) cur.cursor = res.cursor;
      for (const s of Array.isArray(res?.signals) ? res.signals : []) {
        if (Number.isSafeInteger(s.seq) && s.seq > cur.cursor) cur.cursor = s.seq;
        await onSignal(cur, s);
        if (current !== cur) break;
      }
      if (res?.call) applyCall(cur, res.call);
    }
    cur.polling = false;
  }

  /** Stop media and forget the held call (no network). */
  function end(cur, text) {
    if (current !== cur || cur.ending) return;
    cur.ending = true;
    try {
      cur.abort?.abort();
    } catch {
      // nothing to abort
    }
    stopStream(cur.stream);
    try {
      cur.pc?.close();
    } catch {
      // already closed
    }
    onRemoteStream(null, null);
    current = null;
    setNotice(text || endedText(cur.call));
    changed();
  }

  /** Hang up: tell the sidecar, then end locally whatever it says. */
  async function leave(cur, reason, text) {
    if (current !== cur || cur.ending) return;
    const id = cur.id;
    end(cur, text);
    try {
      const res = await api.leaveCall(id, reason ? { reason } : {});
      if (res?.call) {
        remember(res.call);
        if (!text) setNotice(endedText(res.call));
      }
    } catch {
      // the sidecar ends a leg that stopped polling anyway
    }
    changed();
  }

  // ------------------------------------------------------------ public

  function incomingFrom(calls) {
    const out = [];
    for (const c of calls) {
      if (!c || !isCallId(c.id)) continue;
      remember(c);
      if (current && current.id === c.id) continue;
      if (c.direction === 'incoming' && c.state === 'ringing' && !c.mine) out.push({ id: c.id, peer: peerOf(c), call: c });
    }
    return out;
  }

  async function refresh() {
    if (!available) return;
    const s = session;
    let res;
    try {
      res = await api.calls();
    } catch (e) {
      if (e?.status === 404 && s === session) {
        available = false;
        incoming = [];
        changed();
      }
      return;
    }
    if (s !== session) return;
    const calls = Array.isArray(res?.calls) ? res.calls : [];
    const before = new Set(incoming.map((x) => x.id));
    incoming = incomingFrom(calls);
    const live = new Set(calls.map((c) => c.id));
    // A call that stopped ringing here because another device of mine took it.
    for (const c of calls) {
      if (before.has(c.id) && c.state === 'active' && !c.mine && !elsewhere.has(c.id)) {
        elsewhere.add(c.id);
        setNotice(CALL_TEXT.elsewhere);
      }
    }
    // The held call: its own poll is authoritative; a refresh only notices
    // that it is gone (ended while the poll was between requests).
    if (current && !live.has(current.id) && current.call?.state !== 'ringing') {
      const cur = current;
      try {
        const call = await api.call(cur.id);
        if (current === cur) applyCall(cur, call);
      } catch {
        // the poll will tell
      }
    }
    changed();
  }

  async function ensureLoaded() {
    if (available !== null || loading || !api) return loading;
    const s = session;
    loading = (async () => {
      try {
        const cfg = await api.callsConfig();
        if (s !== session) return;
        config = cfg || {};
        available = cfg?.enabled !== false;
      } catch (e) {
        if (s !== session) return;
        // 404: no [calls] on the sidecar. Anything else: try again later.
        if (e?.status === 404 || e?.status === 401) available = false;
      } finally {
        if (s === session) loading = null;
      }
      changed();
      if (available) await refresh();
    })();
    return loading;
  }

  /** Call `peer` (an account) from our DM. Returns {ok, text?}. */
  async function start(peer) {
    if (!available) return { ok: false, text: CALL_TEXT.unavailable };
    if (current) return { ok: false, text: CALL_TEXT.busySelf };
    if (!mediaSupported()) {
      setNotice(CALL_TEXT.noMedia);
      changed();
      return { ok: false, text: CALL_TEXT.noMedia };
    }
    const s = session;
    let stream;
    try {
      stream = await openMic();
    } catch (e) {
      setNotice(e.callText || CALL_TEXT.micFailed);
      changed();
      return { ok: false, text: e.callText || CALL_TEXT.micFailed };
    }
    if (s !== session || current) {
      stopStream(stream);
      return { ok: false, text: CALL_TEXT.busySelf };
    }
    let res;
    try {
      res = await api.startCall(`@${peer}`);
    } catch (e) {
      stopStream(stream);
      const text = startErrorText(e, peer);
      setNotice(text);
      changed();
      return { ok: false, text };
    }
    if (s !== session || !res?.call || !isCallId(res.call.id)) {
      stopStream(stream);
      return { ok: false, text: CALL_TEXT.unavailable };
    }
    const call = res.call;
    remember(call);
    const cur = newCurrent(call, stream, res.ice_servers);
    current = cur;
    incoming = incoming.filter((x) => x.id !== call.id);
    setNotice(null);
    makePc(cur);
    // The caller's one DM line puts the call into history (only once per call).
    if (call.direction === 'outgoing' && call.state === 'ringing' && !lined.has(call.id)) {
      lined.add(call.id);
      sendLine(peerOf(call) || peer, call.id);
    }
    if (call.state === 'ended') {
      end(cur, endedText(call));
      return { ok: false, text: endedText(call) };
    }
    changed();
    pollLoop(cur);
    if (call.state === 'active' && call.direction === 'outgoing') makeOffer(cur);
    return { ok: true };
  }

  /** Answer ringing call `id` on this device. */
  async function answer(id) {
    if (!available || !isCallId(id)) return { ok: false, text: CALL_TEXT.unavailable };
    if (current) return { ok: false, text: CALL_TEXT.busySelf };
    const s = session;
    let stream;
    try {
      stream = await openMic();
    } catch (e) {
      setNotice(e.callText || CALL_TEXT.micFailed);
      changed();
      return { ok: false, text: e.callText || CALL_TEXT.micFailed };
    }
    if (s !== session || current) {
      stopStream(stream);
      return { ok: false, text: CALL_TEXT.busySelf };
    }
    let res;
    try {
      res = await api.answerCall(id);
    } catch (e) {
      stopStream(stream);
      incoming = incoming.filter((x) => x.id !== id);
      const text = e?.status === 409 && /another device/i.test(String(e.message)) ? CALL_TEXT.elsewhere : e?.status === 409 ? 'The call is over.' : CALL_TEXT.unavailable;
      setNotice(text);
      changed();
      refresh();
      return { ok: false, text };
    }
    if (s !== session || !res?.call) {
      stopStream(stream);
      return { ok: false, text: CALL_TEXT.unavailable };
    }
    remember(res.call);
    const cur = newCurrent(res.call, stream, res.ice_servers);
    cur.phase = 'connecting';
    current = cur;
    incoming = incoming.filter((x) => x.id !== id);
    setNotice(null);
    makePc(cur);
    changed();
    pollLoop(cur);
    return { ok: true };
  }

  /** Decline ringing call `id` (every device of mine stops ringing). */
  async function decline(id) {
    incoming = incoming.filter((x) => x.id !== id);
    changed();
    try {
      const res = await api.declineCall(id);
      if (res?.call) remember(res.call);
    } catch {
      // already over
    }
    changed();
  }

  /** Hang up (or cancel while ringing). */
  function hangUp() {
    if (!current) return Promise.resolve();
    return leave(current, null, null);
  }

  /** Mute or unmute the microphone (the track keeps running). */
  function toggleMute() {
    if (!current) return false;
    current.muted = !current.muted;
    for (const t of current.stream?.getAudioTracks?.() || current.stream?.getTracks?.() || []) t.enabled = !current.muted;
    changed();
    return current.muted;
  }

  /**
   * The call record for a DM line, cached; fetched once (null while
   * loading, false when it cannot be read: show the plain text).
   */
  function lookup(id) {
    if (!isCallId(id) || available === false) return false;
    if (cache.has(id)) return cache.get(id);
    if (!available || pendingLookups.has(id)) return null;
    const s = session;
    pendingLookups.set(
      id,
      api
        .call(id)
        .then((call) => {
          if (s === session && call && call.id === id) cache.set(id, call);
        })
        .catch(() => {
          if (s === session) cache.set(id, false);
        })
        .finally(() => {
          pendingLookups.delete(id);
          if (s === session) changed();
        }),
    );
    return null;
  }

  /** On a `calls` hint: live calls changed, and DM lines may need new text. */
  function onHint() {
    for (const [id, c] of cache) if (c && c.state !== 'ended') cache.delete(id);
    return refresh();
  }

  /** Sign-out: hang up and forget everything. */
  function reset() {
    if (current) {
      const cur = current;
      end(cur, null);
      api?.leaveCall(cur.id, {}).catch(() => {});
    }
    session += 1;
    available = null;
    config = null;
    loading = null;
    incoming = [];
    elsewhere = new Set();
    lined.clear();
    cache.clear();
    pendingLookups.clear();
    setNotice(null);
  }

  return {
    ensureLoaded,
    refresh,
    onHint,
    start,
    answer,
    decline,
    hangUp,
    toggleMute,
    lookup,
    reset,
    get available() {
      return available;
    },
    get ringSecs() {
      return Number(config?.ring_secs) || 45;
    },
    get supported() {
      return mediaSupported();
    },
    /** Snapshot for the UI: {current, incoming, notice}. */
    view() {
      const t = now();
      return {
        available,
        current: current
          ? {
              id: current.id,
              peer: current.peer,
              direction: current.direction,
              phase: current.phase,
              muted: current.muted,
              connectedAt: current.connectedAt,
              elapsedMs: current.connectedAt ? t - current.connectedAt : 0,
            }
          : null,
        incoming: incoming.map((x) => ({ id: x.id, peer: x.peer })),
        notice: notice && notice.until > t ? notice.text : null,
      };
    },
  };
}
