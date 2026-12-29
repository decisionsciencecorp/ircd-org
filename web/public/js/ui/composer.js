// Composer: Enter sends, Shift+Enter inserts a newline, '@' opens member
// suggestions (arrow keys move, Enter/Tab pick, Escape closes). Besides
// nicks, getCandidates() may return {value, type: 'group'|'broadcast', hint}
// (see core/text.js mentionOptions) for user groups and @channel / @here /
// @everyone.
// onInput(text) sees every edit (and '' after a send) so the caller can
// drive typing notifications.
// Formatting: toolbar buttons and Ctrl/Cmd shortcuts wrap the selection.
// Emoji: ':' plus two characters opens shortcode suggestions in the same
// list (built-in and custom); insert(value) puts a picked emoji at the caret.
// Slash commands: '/' as the first character opens the command palette in the
// same list. Text that parses as a command goes to onCommand(parsed), never to
// onSend; its error (if any) shows inline in `errorEl`. '//' sends a literal '/'.
// Schedule for later: `scheduleButton` (beside Send) hands the text to
// onSchedule(text), which resolves true once it is queued; the composer then
// clears like a send. Commands cannot be scheduled.
// onSend / onSchedule may return {ok: false, error}: the text stays and the
// error shows inline (e.g. a message over the server's length limit).

import { activeShortcodeQuery, applyShortcode, insertAt, itemValue } from '../core/emoji.js';
import { activeSlashQuery, completeCommand, filterCommands, parseSlash } from '../core/slash.js';
import { activeMentionQuery, applyMention, filterMentionOptions } from '../core/text.js';
import { clear, h } from './dom.js';

const FORMAT = {
  bold: { before: '*', after: '*' },
  italic: { before: '_', after: '_' },
  strike: { before: '~', after: '~' },
  code: { before: '`', after: '`' },
};

/**
 * `emoji` (optional): {search(query) -> items, imageFor(name) -> url|null,
 * used(value)} for `:shortcode:` suggestions.
 * `onCommand(parsed)` (optional): runs a slash command (see core/slash.js) and
 * returns {ok, error}. Without it every command is refused inline.
 * `errorEl` (optional): element for inline command errors.
 * `scheduleButton` / `onSchedule(text)` (optional): Schedule for later.
 * `onSchedule` returns (a promise of) true when the message was queued.
 * The button stays hidden until setScheduleAvailable(true).
 */
export function createComposer({
  form,
  input,
  list,
  getCandidates,
  onSend,
  onInput = null,
  toolbar = null,
  emoji = null,
  onCommand = null,
  errorEl = null,
  scheduleButton = null,
  onSchedule = null,
}) {
  let open = false;
  let options = []; // {kind: 'mention', nick, type, hint} | {kind: 'emoji', item} | {kind: 'command', cmd}
  let selected = 0;
  let query = null; // {kind, start, query}

  function setError(text) {
    if (!errorEl) return;
    const msg = text || '';
    if (errorEl.textContent !== msg) errorEl.textContent = msg;
    errorEl.hidden = !msg;
    if (msg) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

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

  function emojiOption(item, i) {
    let glyph;
    if (item.type === 'custom') {
      const url = emoji?.imageFor?.(item.name) || null;
      glyph = url
        ? h('img', { class: 'custom-emoji', src: url, alt: '', draggable: 'false' })
        : h('span', { class: 'custom-emoji pending', 'aria-hidden': 'true' });
    } else {
      glyph = h('span', { class: 'emoji-char', 'aria-hidden': 'true' }, item.char);
    }
    return h(
      'li',
      {
        id: `mention-opt-${i}`,
        class: i === selected ? 'mention-option emoji-suggestion selected' : 'mention-option emoji-suggestion',
        role: 'option',
        'aria-selected': String(i === selected),
        'aria-label': `:${item.code}:`,
        dataset: { testid: 'emoji-suggestion', code: item.code, value: itemValue(item) },
      },
      glyph,
      h('span', { class: 'emoji-code' }, `:${item.code}:`),
    );
  }

  function commandOption(cmd, i) {
    return h(
      'li',
      {
        id: `mention-opt-${i}`,
        class: [
          'mention-option slash-option',
          i === selected ? 'selected' : '',
          cmd.pending ? 'pending' : '',
        ].filter(Boolean).join(' '),
        role: 'option',
        'aria-selected': String(i === selected),
        dataset: { testid: 'slash-option', command: cmd.name },
      },
      h('span', { class: 'slash-name' }, `/${cmd.name}`),
      cmd.args ? h('span', { class: 'slash-args' }, cmd.args) : null,
      h('span', { class: 'slash-desc' }, cmd.description),
    );
  }

  function mentionOption(opt, i) {
    const type = opt.type || 'nick';
    return h(
      'li',
      {
        id: `mention-opt-${i}`,
        class: [
          'mention-option',
          type !== 'nick' ? `mention-option-${type}` : '',
          i === selected ? 'selected' : '',
        ].filter(Boolean).join(' '),
        role: 'option',
        'aria-selected': String(i === selected),
        dataset: { testid: 'mention-option', nick: opt.nick, type },
      },
      h('span', { class: 'mention-option-name' }, `@${opt.nick}`),
      opt.hint ? h('span', { class: 'mention-option-hint' }, opt.hint) : null,
    );
  }

  function renderOptions() {
    clear(list);
    options.forEach((opt, i) => {
      const li =
        opt.kind === 'command'
          ? commandOption(opt.cmd, i)
          : opt.kind === 'emoji'
          ? emojiOption(opt.item, i)
          : mentionOption(opt, i);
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

  const optionKey = (o) =>
    o.kind === 'command' ? `/${o.cmd.name}` : o.kind === 'emoji' ? `:${itemValue(o.item)}` : `@${o.nick}`;

  function update() {
    const caret = input.selectionStart ?? input.value.length;
    const sq = activeSlashQuery(input.value, caret);
    const mq = sq ? null : activeMentionQuery(input.value, caret);
    let next = [];
    if (sq) {
      query = { kind: 'command', ...sq };
      next = filterCommands(sq.query).map((cmd) => ({ kind: 'command', cmd }));
    } else if (mq) {
      query = { kind: 'mention', ...mq };
      const candidates = (getCandidates() || []).map((c) =>
        typeof c === 'string' ? { value: c, type: 'nick', hint: '' } : c,
      );
      next = filterMentionOptions(candidates, mq.query).map((o) => ({
        kind: 'mention',
        nick: o.value,
        type: o.type || 'nick',
        hint: o.hint || '',
      }));
    } else {
      const eq = emoji ? activeShortcodeQuery(input.value, caret) : null;
      if (!eq) {
        close();
        return;
      }
      query = { kind: 'emoji', ...eq };
      next = emoji.search(eq.query).map((item) => ({ kind: 'emoji', item }));
    }
    if (next.map(optionKey).join('\n') !== options.map(optionKey).join('\n')) selected = 0;
    options = next;
    renderOptions();
  }

  function pick(i) {
    const opt = options[i];
    if (!query || !opt) return;
    const caret = input.selectionStart ?? input.value.length;
    let r;
    if (opt.kind === 'command') {
      // Replace the command word, keep anything typed after it.
      const rest = input.value.slice(caret).replace(/^\s+/, '');
      const head = completeCommand(opt.cmd);
      const text = rest ? `${head.trimEnd()} ${rest}` : head;
      r = { text, caret: rest ? head.trimEnd().length + 1 : head.length };
    } else if (opt.kind === 'emoji') {
      const value = itemValue(opt.item);
      r = applyShortcode(input.value, caret, query.start, value);
      emoji?.used?.(value);
    } else {
      r = applyMention(input.value, caret, query.start, opt.nick);
    }
    input.value = r.text;
    input.setSelectionRange(r.caret, r.caret);
    close();
    autosize();
    onInput?.(input.value);
    input.focus();
  }

  /** Insert `value` (an emoji) over the current selection and keep focus. */
  function insert(value) {
    const r = insertAt(input.value, input.selectionStart, input.selectionEnd, value);
    input.value = r.text;
    input.setSelectionRange(r.caret, r.caret);
    close();
    autosize();
    onInput?.(input.value);
    input.focus();
  }

  function cleared() {
    input.value = '';
    autosize();
    onInput?.('');
  }

  function submit() {
    const text = input.value;
    if (!text.trim()) return;
    const parsed = parseSlash(text);
    close();
    if (parsed && parsed.escaped === undefined) {
      // A command: never falls through to onSend, whatever happens.
      const r = onCommand ? onCommand(parsed) : { ok: false, error: 'Commands are not available here.' };
      if (r && r.ok) {
        setError('');
        cleared();
      } else {
        setError((r && r.error) || 'That command could not be run.');
      }
      return;
    }
    setError('');
    const r = onSend(parsed ? parsed.escaped : text);
    if (r && typeof r === 'object') {
      if (r.ok) cleared();
      else setError(r.error || '');
      return;
    }
    if (r !== false) cleared();
  }

  let scheduling = false;
  /** Schedule for later: the text goes to onSchedule, never to onSend. */
  async function scheduleText() {
    if (!onSchedule || scheduling) return false;
    const text = input.value;
    if (!text.trim()) {
      input.focus();
      return false;
    }
    const parsed = parseSlash(text);
    close();
    if (parsed && parsed.escaped === undefined) {
      setError('Commands cannot be scheduled. Send them now instead.');
      return false;
    }
    setError('');
    scheduling = true;
    let ok = false;
    try {
      const r = await onSchedule(parsed ? parsed.escaped : text);
      if (r && typeof r === 'object') {
        ok = Boolean(r.ok);
        if (!ok && r.error) setError(r.error);
      } else {
        ok = Boolean(r);
      }
    } catch {
      ok = false;
    } finally {
      scheduling = false;
    }
    // Clear only if nothing was typed meanwhile.
    if (ok && input.value === text) cleared();
    return ok;
  }

  function applyWrap(before, after) {
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const value = input.value;
    const selected = value.slice(start, end);
    const inner = selected || 'text';
    input.value = value.slice(0, start) + before + inner + after + value.slice(end);
    const innerStart = start + before.length;
    if (selected) input.setSelectionRange(innerStart + inner.length + after.length, innerStart + inner.length + after.length);
    else input.setSelectionRange(innerStart, innerStart + inner.length);
    autosize();
    onInput?.(input.value);
    input.focus();
  }

  function applyQuote() {
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? start;
    const value = input.value;
    const lineStart = value.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = value.indexOf('\n', end);
    const stop = lineEnd < 0 ? value.length : lineEnd;
    const block = value.slice(lineStart, stop);
    const next = block
      .split('\n')
      .map((line) => (line.startsWith('> ') ? line : `> ${line}`))
      .join('\n');
    input.value = value.slice(0, lineStart) + next + value.slice(stop);
    autosize();
    onInput?.(input.value);
    input.focus();
  }

  function applyCode() {
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? start;
    const selected = input.value.slice(start, end);
    if (selected.includes('\n')) applyWrap('```\n', '\n```');
    else applyWrap('`', '`');
  }

  if (toolbar) {
    toolbar.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) e.preventDefault();
    });
    toolbar.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-format]');
      if (!btn) return;
      const kind = btn.dataset.format;
      if (kind === 'quote') applyQuote();
      else if (kind === 'code') applyCode();
      else if (FORMAT[kind]) applyWrap(FORMAT[kind].before, FORMAT[kind].after);
    });
  }

  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey) {
      const key = e.key.toLowerCase();
      if (key === 'b' && !e.shiftKey) {
        e.preventDefault();
        applyWrap('*', '*');
        return;
      }
      if (key === 'i' && !e.shiftKey) {
        e.preventDefault();
        applyWrap('_', '_');
        return;
      }
      if (e.shiftKey && key === 'x') {
        e.preventDefault();
        applyWrap('~', '~');
        return;
      }
      if (key === 'e' && !e.shiftKey) {
        e.preventDefault();
        applyCode();
        return;
      }
      if (e.shiftKey && (e.key === '9' || e.code === 'Digit9')) {
        e.preventDefault();
        applyQuote();
        return;
      }
    }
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
        const opt = options[selected];
        // Enter on a fully typed command runs it rather than completing it again.
        if (e.key === 'Enter' && !e.shiftKey && opt?.kind === 'command' && query?.kind === 'command' &&
            query.query.toLowerCase() === opt.cmd.name) {
          submit();
          return;
        }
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
    if (errorEl && !errorEl.hidden) setError('');
    update();
    onInput?.(input.value);
  });
  input.addEventListener('click', update);
  input.addEventListener('blur', () => setTimeout(close, 150));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });
  if (scheduleButton) {
    scheduleButton.hidden = true;
    scheduleButton.addEventListener('click', (e) => {
      e.preventDefault();
      scheduleText();
    });
  }

  return {
    close,
    insert,
    /** Show (or with '' clear) the inline command error. */
    setError,
    /** Re-render open suggestions (custom emoji images arrived). */
    refresh() {
      if (open) renderOptions();
    },
    focus: () => input.focus(),
    /** The current text. */
    value: () => input.value,
    /**
     * Replace the text (restoring a conversation's draft). Does not call
     * onInput: no typing notification and no draft save for a restore.
     */
    setValue(text) {
      const v = String(text ?? '');
      if (input.value === v) return;
      input.value = v;
      close();
      setError('');
      autosize();
    },
    setEnabled(on) {
      input.disabled = !on;
      form.classList.toggle('disabled', !on);
      if (scheduleButton) scheduleButton.disabled = !on;
    },
    /** Show Schedule for later (the sidecar has scheduled send). */
    setScheduleAvailable(on) {
      if (!scheduleButton) return;
      const hide = !(on && onSchedule);
      if (scheduleButton.hidden !== hide) scheduleButton.hidden = hide;
    },
    /** Schedule the current text (as the button does). Resolves true when queued. */
    schedule: () => scheduleText(),
    setPlaceholder(text) {
      if (input.placeholder !== text) input.placeholder = text;
    },
  };
}
