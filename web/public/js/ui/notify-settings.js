// The Notification settings dialog (user menu): default level, thread
// replies, keywords, quiet hours, per-conversation exceptions, and, inside
// the Android app only, the notification delivery choice. Validation and
// the request body live in core/notify-prefs.js (settingsForm,
// settingsBody); this file only reads and writes the form. DOM through h()
// and textContent only.

import {
  DELIVERY_LABELS,
  deliveryErrorText,
  exceptionText,
  MAX_KEYWORDS,
  parseKeywords,
  settingsBody,
  settingsForm,
} from '../core/notify-prefs.js';
import { h } from './dom.js';

/**
 * `features`: core/features.js. `$`: id lookup. `now()`: the clock.
 * Returns {open({quiet}), refresh(), isOpen()}.
 */
export function createNotifySettings({ dialog, features, $, now = () => Date.now() }) {
  const form = $('notify-settings-form');
  const threads = $('notify-threads');
  const kwInput = $('keyword-input');
  const kwList = $('keyword-list');
  const quietOn = $('quiet-enabled');
  const quietStart = $('quiet-start');
  const quietEnd = $('quiet-end');
  const errorEl = $('notify-settings-error');
  const saveBtn = $('notify-settings-save');
  const exceptions = $('notify-exceptions');
  const exceptionsEmpty = $('notify-exceptions-empty');
  const delivery = $('push-delivery');
  const deliveryError = $('push-delivery-error');
  const deliveryStatus = $('push-delivery-status');
  let words = [];
  let lastSig = null;
  let saving = false;

  const levelInputs = () => [...form.querySelectorAll('input[name="notify-level"]')];
  const deliveryInputs = () => [...form.querySelectorAll('input[name="push-delivery"]')];

  function showError(text) {
    errorEl.textContent = text || '';
    errorEl.hidden = !text;
  }

  function renderKeywords() {
    kwList.replaceChildren(
      ...words.map((w) =>
        h(
          'li',
          { class: 'keyword-chip', dataset: { testid: 'keyword-item', keyword: w } },
          h('span', { class: 'keyword-text' }, w),
          h(
            'button',
            {
              type: 'button',
              class: 'icon-btn keyword-remove',
              title: `Remove ${w}`,
              'aria-label': `Remove keyword ${w}`,
              dataset: { testid: 'keyword-remove', keyword: w },
              onclick: () => {
                words = words.filter((x) => x !== w);
                renderKeywords();
              },
            },
            '×',
          ),
        ),
      ),
    );
    kwInput.disabled = words.length >= MAX_KEYWORDS;
    $('keyword-add').disabled = words.length >= MAX_KEYWORDS;
  }

  function addKeyword() {
    const raw = kwInput.value;
    if (!raw.trim()) return;
    const r = parseKeywords([...words, raw]);
    if (r.error) {
      showError(r.error);
      return;
    }
    showError('');
    words = r.keywords;
    kwInput.value = '';
    renderKeywords();
  }
  $('keyword-add').addEventListener('click', addKeyword);
  kwInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault(); // Enter adds the keyword; it never submits the form
      addKeyword();
    }
  });

  function syncQuiet() {
    quietStart.disabled = !quietOn.checked;
    quietEnd.disabled = !quietOn.checked;
  }
  quietOn.addEventListener('change', syncQuiet);

  function renderExceptions() {
    const rows = features.notifyExceptions();
    exceptionsEmpty.hidden = rows.length > 0;
    exceptions.replaceChildren(
      ...rows.map((row) =>
        h(
          'li',
          { class: 'notify-exception', dataset: { testid: 'notify-exception', conv: row.conv } },
          h('span', { class: 'notify-exception-name' }, row.title),
          h('span', { class: 'muted notify-exception-what', dataset: { testid: 'notify-exception-what' } }, exceptionText(row)),
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-small',
              dataset: { testid: 'notify-exception-reset', conv: row.conv },
              onclick: () => features.resetException(row),
            },
            'Reset',
          ),
        ),
      ),
    );
  }

  function renderDelivery() {
    const d = features.pushDelivery();
    delivery.hidden = !d;
    if (!d) return;
    for (const input of deliveryInputs()) {
      input.checked = input.value === d.mode;
      input.disabled = Boolean(d.busy) || (input.value === 'standard' && !d.standard && d.mode !== 'standard');
      input.closest('label')?.setAttribute('data-unavailable', String(input.value === 'standard' ? !d.standard : false));
    }
    $('push-delivery-standard-unavailable').hidden = d.standard;
    delivery.dataset.mode = d.mode;
    delivery.dataset.busy = String(Boolean(d.busy));
    const err = d.busy ? '' : deliveryErrorText(d.error);
    deliveryError.textContent = err;
    deliveryError.hidden = !err;
    const status = d.busy ? 'Switching…' : features.pushStatus() === 'on' ? `Notifications on: ${DELIVERY_LABELS[d.mode]}` : '';
    deliveryStatus.textContent = status;
    deliveryStatus.hidden = !status;
  }
  for (const input of deliveryInputs()) {
    input.addEventListener('change', () => {
      if (input.checked) features.setPushDelivery(input.value);
    });
  }

  function fill({ quiet = false } = {}) {
    const f = settingsForm(features.notificationPrefs());
    for (const input of levelInputs()) input.checked = input.value === f.level;
    threads.checked = f.threads;
    words = f.keywords;
    kwInput.value = '';
    renderKeywords();
    quietOn.checked = f.quietOn || quiet;
    quietStart.value = f.quietStart;
    quietEnd.value = f.quietEnd;
    syncQuiet();
    showError('');
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (saving) return;
    showError('');
    // Text still in the keyword box counts as added.
    if (kwInput.value.trim()) addKeyword();
    if (!errorEl.hidden) return;
    const level = levelInputs().find((x) => x.checked)?.value;
    const r = settingsBody(
      { level, threads: threads.checked, keywords: words, quietOn: quietOn.checked, quietStart: quietStart.value, quietEnd: quietEnd.value },
      now(),
    );
    if (r.error) {
      showError(r.error);
      return;
    }
    saving = true;
    saveBtn.disabled = true;
    const res = await features.saveNotificationSettings(r.body);
    saving = false;
    saveBtn.disabled = false;
    if (res.ok) dialog.close();
    else showError(res.error);
  });
  for (const b of dialog.querySelectorAll('[data-close]')) b.addEventListener('click', () => dialog.close());

  return {
    /** Open with the stored values; `quiet` turns the quiet-hours box on and focuses it. */
    open({ quiet = false } = {}) {
      fill({ quiet });
      lastSig = null;
      renderExceptions();
      renderDelivery();
      if (!dialog.open) dialog.showModal();
      (quiet ? quietStart : levelInputs().find((x) => x.checked) || threads).focus();
      features.refreshNotifySettings();
      features.loadPushDelivery();
    },
    /** Redraw what can change while open (exceptions, delivery). */
    refresh() {
      if (!dialog.open) return;
      const d = features.pushDelivery();
      const sig = [
        features.state.side.notifyLevelsRev,
        [...features.state.side.mutes].map(([k, v]) => `${k}:${v.muteMentions}`).join(','),
        d ? `${d.mode}|${d.standard}|${d.private}|${d.error}|${d.busy}` : '',
        features.pushStatus(),
      ].join('|');
      if (sig === lastSig) return;
      lastSig = sig;
      renderExceptions();
      renderDelivery();
    },
    isOpen: () => dialog.open,
  };
}
