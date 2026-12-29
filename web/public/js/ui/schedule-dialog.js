// The "Schedule message" picker: quick presets, a date-time input, and (when
// editing a scheduled message) its text. Built from the static
// #schedule-dialog markup; presets are made with h(), text only.
//
// open({mode, toLabel, text, sendAt, onSubmit}) shows it and resolves true
// once onSubmit({sendAt, text}) answered {ok: true}, false if closed first.
// onSubmit's {ok: false, error} shows inline and keeps the dialog open.

import {
  defaultSendAt,
  describeSendAt,
  parseLocalInput,
  schedulePresets,
  toLocalInput,
  validateSendAt,
  MIN_LEAD_MS,
} from '../core/scheduled.js';
import { h } from './dom.js';

export function createScheduleDialog({
  dialog,
  form,
  title,
  to,
  textInput,
  textLabel = null,
  presets,
  when,
  errorEl,
  submit,
  now = () => Date.now(),
}) {
  let current = null; // {resolve, onSubmit, mode}
  let busy = false;

  function setError(text) {
    const msg = text || '';
    if (errorEl.textContent !== msg) errorEl.textContent = msg;
    errorEl.hidden = !msg;
  }

  function finish(ok) {
    const c = current;
    current = null;
    if (dialog.open) dialog.close();
    if (c) c.resolve(ok);
  }

  async function confirm(at) {
    if (!current || busy) return;
    const t = now();
    const sendAt = at ?? parseLocalInput(when.value);
    const bad = validateSendAt(sendAt, t);
    if (bad) {
      setError(bad);
      return;
    }
    let text;
    if (current.mode === 'edit') {
      text = textInput.value;
      if (!text.trim()) {
        setError('Write a message to schedule.');
        return;
      }
    }
    setError('');
    busy = true;
    submit.disabled = true;
    let r;
    try {
      r = await current.onSubmit({ sendAt, text });
    } catch {
      r = { ok: false };
    } finally {
      busy = false;
      submit.disabled = false;
    }
    if (!current) return;
    if (r && r.ok) finish(true);
    else setError((r && r.error) || 'That message could not be scheduled.');
  }

  function renderPresets(t) {
    const buttons = schedulePresets(t).map((p) =>
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn-small schedule-preset',
          title: describeSendAt(p.at, t),
          dataset: { testid: 'schedule-preset', preset: p.id },
          onclick: () => {
            when.value = toLocalInput(p.at);
            confirm(p.at);
          },
        },
        p.label,
      ),
    );
    presets.replaceChildren(...buttons);
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    confirm();
  });
  when.addEventListener('input', () => setError(''));
  // Escape or the close button: nothing scheduled.
  dialog.addEventListener('close', () => {
    if (current) finish(false);
  });

  return {
    /** Open the picker. Resolves true when scheduled (or saved), false when closed. */
    open({ mode = 'new', toLabel = '', text = '', sendAt = null, onSubmit }) {
      if (current) finish(false);
      const t = now();
      const edit = mode === 'edit';
      title.textContent = edit ? 'Edit scheduled message' : 'Schedule message';
      to.textContent = toLabel ? `To ${toLabel}` : '';
      textInput.hidden = !edit;
      if (textLabel) textLabel.hidden = !edit;
      textInput.value = edit ? String(text ?? '') : '';
      presets.hidden = edit;
      if (!edit) renderPresets(t);
      else presets.replaceChildren();
      const start = sendAt !== null && sendAt >= t + MIN_LEAD_MS ? sendAt : defaultSendAt(t);
      when.value = toLocalInput(start);
      when.min = toLocalInput(t + MIN_LEAD_MS);
      submit.textContent = edit ? 'Save' : 'Schedule';
      setError('');
      return new Promise((resolve) => {
        current = { resolve, onSubmit, mode };
        dialog.showModal();
        (edit ? textInput : when).focus();
      });
    },
    /** Confirm with the date-time field (as the submit button does). */
    confirm: () => confirm(),
    isOpen: () => current !== null,
  };
}
