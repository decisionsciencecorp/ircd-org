// Composer: Enter sends, Shift+Enter inserts a newline, '@' opens member
// suggestions (arrow keys move, Enter/Tab pick, Escape closes).

import { activeMentionQuery, applyMention, filterMentionCandidates } from '../core/text.js';
import { clear, h } from './dom.js';

export function createComposer({ form, input, list, getCandidates, onSend }) {
  let open = false;
  let options = [];
  let selected = 0;
  let query = null;

  function autosize() {
    input.style.setProperty('height', 'auto');
    input.style.setProperty('height', `${Math.min(input.scrollHeight, 200)}px`);
  }

  function close() {
    open = false;
    options = [];
    query = null;
    list.hidden = true;
    clear(list);
    input.removeAttribute('aria-activedescendant');
  }

  function renderOptions() {
    clear(list);
    options.forEach((nick, i) => {
      const li = h(
        'li',
        {
          id: `mention-opt-${i}`,
          class: i === selected ? 'mention-option selected' : 'mention-option',
          role: 'option',
          'aria-selected': String(i === selected),
          dataset: { testid: 'mention-option', nick },
        },
        `@${nick}`,
      );
      // mousedown keeps focus in the textarea.
      li.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pick(i);
      });
      list.appendChild(li);
    });
    list.hidden = options.length === 0;
    open = options.length > 0;
    if (open) input.setAttribute('aria-activedescendant', `mention-opt-${selected}`);
  }

  function update() {
    const q = activeMentionQuery(input.value, input.selectionStart ?? input.value.length);
    if (!q) {
      close();
      return;
    }
    query = q;
    const next = filterMentionCandidates(getCandidates(), q.query);
    if (next.join('\n') !== options.join('\n')) selected = 0;
    options = next;
    renderOptions();
  }

  function pick(i) {
    if (!query || !options[i]) return;
    const caret = input.selectionStart ?? input.value.length;
    const r = applyMention(input.value, caret, query.start, options[i]);
    input.value = r.text;
    input.setSelectionRange(r.caret, r.caret);
    close();
    autosize();
    input.focus();
  }

  function submit() {
    const text = input.value;
    if (!text.trim()) return;
    if (onSend(text) !== false) {
      input.value = '';
      autosize();
    }
    close();
  }

  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (open) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        selected = (selected + 1) % options.length;
        renderOptions();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        selected = (selected - 1 + options.length) % options.length;
        renderOptions();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pick(selected);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  });
  input.addEventListener('input', () => {
    autosize();
    update();
  });
  input.addEventListener('click', update);
  input.addEventListener('blur', () => setTimeout(close, 150));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });

  return {
    close,
    focus: () => input.focus(),
    setEnabled(on) {
      input.disabled = !on;
      form.classList.toggle('disabled', !on);
    },
    setPlaceholder(text) {
      if (input.placeholder !== text) input.placeholder = text;
    },
  };
}
