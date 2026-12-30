// Encryption UI: the DM header button, the banner above the composer, the
// DM encryption dialog (turn on/off, security code), "Encryption and
// devices" (this device, linking, removing, reset), and the sign-out choice.
// core/e2ee-session.js holds the state and does the work; nothing here
// touches keys. Every control stays hidden when the sidecar has no [e2ee].

import { TEXT } from '../core/e2ee-session.js';
import { casefold } from '../core/irc.js';
import { clear, h, setText } from './dom.js';

const LINK_POLL_MS = 3_000;

/** The other person of a 1:1 DM conversation, or null. */
export function dmPeer(conv, selfAccount) {
  if (!conv || conv.type !== 'dm' || !conv.name) return null;
  if (selfAccount && casefold(conv.name) === casefold(selfAccount)) return null;
  return conv.name;
}

/**
 * What the header and banner show for a DM (no DOM):
 * {button: null | {on, label, title}, banner: null | {text, action, actionLabel}}.
 */
export function dmView(e2ee, peer) {
  if (!e2ee || !peer || !e2ee.available()) return { button: null, banner: null };
  const on = e2ee.dmOn(peer);
  const button = on
    ? { on: true, label: 'Encrypted', title: 'End-to-end encryption is on. Click for details.' }
    : { on: false, label: 'Not encrypted', title: 'The server can read this conversation. Click to turn on encryption.' };
  if (!on) return { button, banner: null };
  const mode = e2ee.modeFor(peer);
  const entry = e2ee.state.peers.get(casefold(peer));
  if (entry && entry.state === 'changed') {
    return { button, banner: { text: TEXT.keyChanged(peer), action: 'accept', actionLabel: 'Review and continue' } };
  }
  if (mode && typeof mode === 'object') {
    const setup = !e2ee.ready();
    return { button, banner: { text: mode.blocked, action: setup ? 'settings' : null, actionLabel: setup ? 'Set up' : '' } };
  }
  // No device can read it: sending stays paused. Sending plain needs an
  // explicit choice (turning encryption off in the DM dialog).
  if (entry && entry.state === 'none') return { button, banner: { text: TEXT.noDevices(peer), action: 'dm', actionLabel: 'Send unencrypted…' } };
  return { button, banner: null };
}

export function createE2eeUi({ e2ee, client, $, confirmDialog, onChange = () => {} }) {
  const dialog = $('e2ee-dialog');
  const body = $('e2ee-body');
  let view = null; // {kind: 'dm', peer} | {kind: 'devices'}
  let pollTimer = null;
  let busy = false;

  for (const b of dialog.querySelectorAll('[data-close]')) b.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    view = null;
    stopPoll();
  });

  function error(text) {
    setText($('e2ee-error'), text || '');
    $('e2ee-error').hidden = !text;
  }

  function stopPoll() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  /** Run `fn` with the dialog's buttons off; errors show in the dialog. */
  async function run(fn) {
    if (busy) return;
    busy = true;
    error('');
    for (const b of body.querySelectorAll('button')) b.disabled = true;
    try {
      await fn();
    } catch (e) {
      error((e && e.message) || TEXT.tryLater);
    } finally {
      busy = false;
      render();
      onChange();
    }
  }

  const button = (testid, label, onclick, cls = 'btn') => h('button', { type: 'button', class: cls, dataset: { testid }, onclick }, label);
  const para = (text, cls = '', testid = null) => h('p', { class: cls || null, dataset: testid ? { testid } : null }, text);

  // ------------------------------------------------------------ header and banner

  function renderHeader(conv) {
    const btn = $('e2ee-button');
    const v = dmView(e2ee, dmPeer(conv, client.state.self.account));
    btn.hidden = !v.button;
    if (!v.button) return;
    setText($('e2ee-button-label'), v.button.label);
    btn.title = v.button.title;
    btn.setAttribute('aria-pressed', String(v.button.on));
    btn.classList.toggle('on', v.button.on);
  }

  function renderBanner(conv, shown = true) {
    const peer = dmPeer(conv, client.state.self.account);
    const v = shown ? dmView(e2ee, peer) : { banner: null };
    const el = $('e2ee-banner');
    el.hidden = !v.banner;
    if (!v.banner) return;
    setText($('e2ee-banner-text'), v.banner.text);
    const act = $('e2ee-banner-action');
    act.hidden = !v.banner.action;
    setText(act, v.banner.actionLabel || '');
    act.onclick = () => {
      if (v.banner.action === 'accept' || v.banner.action === 'dm') openDm(peer);
      else if (v.banner.action === 'settings') openDevices();
    };
  }

  /** Placeholder for the composer of an encrypted DM, else null. */
  function placeholder(conv) {
    const peer = dmPeer(conv, client.state.self.account);
    return peer && e2ee.available() && e2ee.dmOn(peer) ? `Encrypted message to ${peer}` : null;
  }

  /** A DM was opened: load its state and the peer's keys. */
  function opened(conv) {
    const peer = dmPeer(conv, client.state.self.account);
    if (!peer || !e2ee.available()) return;
    e2ee.loadDm(peer).catch(() => {});
    e2ee.peer(peer).catch(() => {});
  }

  // ------------------------------------------------------------ DM dialog

  function openDm(peer) {
    view = { kind: 'dm', peer };
    error('');
    render();
    if (!dialog.open) dialog.showModal();
    e2ee
      .peer(peer, { force: true })
      .catch(() => {})
      .then(() => view && render());
  }

  function renderDm(peer) {
    setText($('e2ee-title'), `Encryption with ${peer}`);
    const on = e2ee.dmOn(peer);
    const entry = e2ee.state.peers.get(casefold(peer));
    const out = [];
    out.push(
      para(
        on
          ? `Encryption is on. New messages in this conversation can be read only on your devices and ${peer}'s devices.`
          : 'Encryption is off. The server can read messages in this conversation.',
        'e2ee-status',
        'e2ee-dm-status',
      ),
    );
    out.push(para(TEXT.honest, 'muted dialog-hint', 'e2ee-honest'));
    if (on) out.push(para('Files, forwarding, and scheduled messages are not available while encryption is on.', 'muted dialog-hint'));
    if (entry && entry.state === 'changed') {
      out.push(
        h(
          'div',
          { class: 'e2ee-warning', role: 'alert', dataset: { testid: 'e2ee-key-changed' } },
          para(TEXT.keyChanged(peer)),
          para('If you are not sure, ask them in person or on a call before you continue.', 'muted'),
          button('e2ee-accept-key', 'Continue with the new key', () => run(() => e2ee.acceptChange(peer)), 'btn btn-primary'),
        ),
      );
    }
    const code = h('p', { class: 'e2ee-code', dataset: { testid: 'e2ee-security-code' } }, '…');
    if (e2ee.ready() && entry && entry.state === 'ok') {
      const verified = Boolean(entry.pin && entry.pin.verified);
      out.push(
        h(
          'section',
          { class: 'e2ee-section' },
          h('h3', {}, 'Security code'),
          para(`Compare this code with ${peer}, in person or on a call. If it is the same on both screens, no one is interfering.`, 'muted'),
          code,
          button(
            'e2ee-verify',
            verified ? 'Verified. Mark as not verified' : 'Mark as verified',
            () => run(() => e2ee.setVerified(peer, !verified)),
            'btn btn-small',
          ),
        ),
      );
      e2ee.securityCodeFor(peer).then((c) => setText(code, c || 'Not available')).catch(() => setText(code, 'Not available'));
    }
    const toggle = on
      ? button('e2ee-turn-off', 'Turn off encryption', () => toggleDm(peer, false), 'btn')
      : button('e2ee-turn-on', 'Turn on encryption', () => toggleDm(peer, true), 'btn btn-primary');
    out.push(h('footer', { class: 'dialog-foot' }, toggle));
    if (!e2ee.ready()) out.push(para(TEXT.notSetUp, 'muted dialog-hint'));
    return out;
  }

  async function toggleDm(peer, on) {
    if (!on && !(await confirmDialog(`Turn off encryption with ${peer}? New messages can then be read by the server.`, 'Turn off'))) return;
    if (!view) return;
    await run(async () => {
      const r = await client.setDmEncryption(peer, on);
      if (!r.ok) throw new Error(r.error);
    });
  }

  // ------------------------------------------------------------ devices dialog

  function openDevices() {
    view = { kind: 'devices' };
    error('');
    render();
    if (!dialog.open) dialog.showModal();
    if (e2ee.ready()) e2ee.refreshLinks().then(() => view && render());
  }

  function startPoll() {
    if (pollTimer) return;
    pollTimer = setInterval(async () => {
      const lr = e2ee.state.linkRequest;
      if (!lr || lr.state !== 'pending' || !view) {
        stopPoll();
        return;
      }
      await e2ee.checkLink();
      if (lr.state !== 'pending') stopPoll();
      if (view) render();
      onChange();
    }, LINK_POLL_MS);
  }

  function resetButton() {
    return button(
      'e2ee-reset',
      'Reset encryption',
      async () => {
        const ok = await confirmDialog(
          'Resetting makes a new security key with this device only. Your other devices stop working for encrypted messages until you link them again, and the people you talk to see that your key changed. Encrypted messages you cannot read now stay unreadable.',
          'Reset',
        );
        if (ok && view) await run(() => e2ee.reset());
      },
      'btn btn-danger',
    );
  }

  function renderDevices() {
    setText($('e2ee-title'), 'Encryption and devices');
    const s = e2ee.state;
    const out = [para(TEXT.honest, 'muted dialog-hint', 'e2ee-honest')];
    switch (s.status) {
      case 'off':
      case 'unavailable':
        out.push(para('This server does not offer encrypted messages.', '', 'e2ee-unavailable'));
        return out;
      case 'checking':
        out.push(para('Checking your encryption keys…', 'muted'));
        return out;
      case 'error':
        out.push(para(s.error || TEXT.tryLater, 'error', 'e2ee-start-error'));
        out.push(button('e2ee-retry', 'Try again', () => run(() => e2ee.start(client.state.self.account))));
        return out;
      case 'needs-link':
      case 'removed': {
        const lr = s.linkRequest;
        out.push(
          para(
            s.status === 'removed'
              ? 'This device was removed from your encrypted devices. It cannot read or send new encrypted messages.'
              : 'Your account already uses encryption on another device. To read and send encrypted messages here, link this device from a device you already use.',
            '',
            'e2ee-needs-link',
          ),
        );
        if (lr && lr.state === 'pending') {
          out.push(
            h(
              'section',
              { class: 'e2ee-section', dataset: { testid: 'e2ee-link-pending' } },
              para('On a device you already use, open Encryption and devices and approve this device. Check that it shows this code:'),
              h('p', { class: 'e2ee-code', dataset: { testid: 'e2ee-link-code' } }, lr.code),
              para('Waiting for approval…', 'muted'),
            ),
          );
          startPoll();
        } else {
          if (lr && lr.state === 'expired') out.push(para('The request expired. Ask again.', 'error'));
          if (lr && lr.state === 'failed') out.push(para(lr.error || 'Linking failed.', 'error'));
          out.push(button('e2ee-request-link', 'Link this device', () => run(() => e2ee.requestLink()), 'btn btn-primary'));
          if (s.status === 'removed' && s.id && s.id.accountPriv) {
            out.push(button('e2ee-rejoin', 'Add this device again', () => run(() => e2ee.rejoin())));
          }
        }
        out.push(
          h(
            'section',
            { class: 'e2ee-section' },
            para('No other device? Reset encryption to start again with this device.', 'muted'),
            resetButton(),
          ),
        );
        return out;
      }
      default:
        break;
    }
    // Ready.
    const mine = s.id?.device?.id;
    const devices = s.own?.devices || [];
    out.push(h('h3', {}, `Your devices (${devices.length})`));
    out.push(
      h(
        'ul',
        { class: 'e2ee-devices', dataset: { testid: 'e2ee-devices' } },
        devices.map((d) =>
          h(
            'li',
            { class: 'e2ee-device', dataset: { testid: 'e2ee-device', id: d.id, self: String(d.id === mine) } },
            h('span', { class: 'e2ee-device-name' }, d.label || 'Unnamed device', d.id === mine ? ' (this device)' : ''),
            d.id === mine
              ? null
              : button(
                  'e2ee-revoke',
                  'Remove',
                  async () => {
                    const ok = await confirmDialog(
                      `Remove ${d.label || 'this device'}? It stops getting new encrypted messages. Messages it already has stay on it.`,
                      'Remove',
                    );
                    if (ok && view) await run(() => e2ee.revoke(d.id));
                  },
                  'btn btn-small',
                ),
          ),
        ),
      ),
    );
    if (s.links.length) {
      out.push(h('h3', {}, 'Devices asking to be linked'));
      out.push(
        h(
          'ul',
          { class: 'e2ee-links', dataset: { testid: 'e2ee-links' } },
          s.links.map((l) =>
            h(
              'li',
              { class: 'e2ee-link', dataset: { testid: 'e2ee-link', id: l.id } },
              para(`${l.label || 'A new device'} asks to be linked. Approve only if the new device shows this code:`),
              h('p', { class: 'e2ee-code', dataset: { testid: 'e2ee-link-code' } }, l.code),
              button('e2ee-approve', 'The codes match. Approve', () => run(() => e2ee.approve(l)), 'btn btn-primary btn-small'),
            ),
          ),
        ),
      );
    } else {
      out.push(para('To add a device, sign in there and choose Link this device. Its request shows up here.', 'muted dialog-hint'));
    }
    out.push(h('section', { class: 'e2ee-section' }, para('Lost a device, or something looks wrong?', 'muted'), resetButton()));
    return out;
  }

  function render() {
    if (!view) return;
    clear(body);
    const nodes = view.kind === 'dm' ? renderDm(view.peer) : renderDevices();
    for (const n of nodes) if (n) body.appendChild(n);
    if (busy) for (const b of body.querySelectorAll('button')) b.disabled = true;
  }

  // ------------------------------------------------------------ sign-out

  /** Ask whether to keep this device's keys: resolves 'keep' | 'remove' | 'cancel'. */
  function askSignOut() {
    const s = e2ee.state;
    const hasKeys = Boolean(s.id && s.id.device) && !['off', 'unavailable'].includes(s.status);
    if (!hasKeys) return Promise.resolve('keep');
    const d = $('signout-dialog');
    return new Promise((resolve) => {
      d.returnValue = '';
      d.addEventListener('close', () => resolve(['keep', 'remove'].includes(d.returnValue) ? d.returnValue : 'cancel'), { once: true });
      d.showModal();
    });
  }

  return {
    renderHeader,
    renderBanner,
    placeholder,
    opened,
    openDm,
    openDevices,
    askSignOut,
    /** Re-render the open dialog (state changed elsewhere). */
    refresh: () => {
      if (view && !busy) render();
    },
    get open() {
      return Boolean(view);
    },
  };
}
