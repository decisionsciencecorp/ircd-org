// The "Remind me" picker: quick presets (20 minutes, 1 hour, 3 hours,
// tomorrow 9:00, next Monday 9:00), a date-time input, and a note. Built
// from the static #remind-dialog markup; presets are made with h(), text
// only.
//
// open({mode, about, text, dueAt, onSubmit}) shows it and resolves true
// once onSubmit({at, text}) answered {ok: true}, false if closed first.
// mode: 'message' (about a message; the note is optional), 'new' (a note
// is required), or 'reschedule' (an existing reminder). onSubmit's
// {ok: false, error} shows inline and keeps the dialog open.

import { describeSendAt, parseLocalInput, toLocalInput } from '../core/scheduled.js';
import { MAX_TEXT, MIN_CUSTOM_LEAD_MS, remindPresets, validateDueAt } from '../core/reminders.js';
import { h } from './dom.js';

const TITLES = { message: 'Remind me about this', new: 'New reminder', reschedule: 'Reschedule reminder' };
const SUBMITS = { message: 'Remind me', new: 'Add reminder', reschedule: 'Save' };

export function createRemindDialog({ dialog, form, title, about, hintEl = null, textInput, presets, when, errorEl, submit, now = () => Date.now() }) {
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
    const custom = at === undefined;
    const dueAt = custom ? parseLocalInput(when.value) : at;
    const bad = validateDueAt(dueAt, t, { minLead: custom ? MIN_CUSTOM_LEAD_MS : 0 });
    if (bad) {
      setError(bad);
      return;
    }
    const text = textInput.value.trim();
    if (current.mode === 'new' && !text) {
      setError('Write what to be reminded about.');
      return;
    }
    if ([...text].length > MAX_TEXT) {
      setError(`A reminder can be at most ${MAX_TEXT} characters.`);
      return;
    }
    setError('');
    busy = true;
    submit.disabled = true;
    let r;
    try {
      r = await current.onSubmit({ at: dueAt, text });
    } catch {
      r = { ok: false };
    } finally {
      busy = false;
      submit.disabled = false;
    }
    if (!current) return;
    if (r && r.ok) finish(true);
    else setError((r && r.error) || 'That reminder could not be saved.');
  }

  function renderPresets(t) {
    presets.replaceChildren(
      ...remindPresets(t).map((p) =>
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-small schedule-preset',
            title: describeSendAt(p.at, t),
            dataset: { testid: 'remind-preset', preset: p.id },
            onclick: () => {
              when.value = toLocalInput(p.at);
              confirm(p.at);
            },
          },
          p.label,
        ),
      ),
    );
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    confirm();
  });
  when.addEventListener('input', () => setError(''));
  dialog.addEventListener('close', () => {
    if (current) finish(false);
  });

  return {
    /** Open the picker. Resolves true when saved, false when closed. */
    open({ mode = 'new', about: aboutText = '', hint = '', text = '', dueAt = null, onSubmit }) {
      if (current) finish(false);
      const m = TITLES[mode] ? mode : 'new';
      const t = now();
      title.textContent = TITLES[m];
      about.textContent = aboutText;
      about.hidden = !aboutText;
      if (hintEl) {
        hintEl.textContent = hint;
        hintEl.hidden = !hint;
      }
      textInput.value = String(text ?? '');
      textInput.placeholder = m === 'message' ? 'Add a note (optional)' : 'What to be reminded about';
      renderPresets(t);
      const start = dueAt !== null && dueAt >= t + MIN_CUSTOM_LEAD_MS ? dueAt : t + 60 * 60_000;
      when.value = toLocalInput(start);
      when.min = toLocalInput(t + MIN_CUSTOM_LEAD_MS);
      submit.textContent = SUBMITS[m];
      setError('');
      return new Promise((resolve) => {
        current = { resolve, onSubmit, mode: m };
        dialog.showModal();
        (m === 'new' ? textInput : when).focus();
      });
    },
    isOpen: () => current !== null,
  };
}
