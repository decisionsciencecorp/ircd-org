// Quick switcher dialog (Cmd/Ctrl+K, the sidebar's "Jump to") and the
// keyboard shortcuts dialog (Cmd/Ctrl+/). Matching and ranking live in
// core/switcher.js; this file renders and forwards picks.

import { moveSelection } from '../core/switcher.js';
import { clear, h, setText } from './dom.js';

const KIND_TEXT = { channel: 'Channel', group: 'Group message', dm: 'Direct message', person: 'Start a direct message' };

/**
 * dialog, input, list, empty: elements from index.html.
 * getRows(query) -> ranked rows (core/switcher.js rankCandidates).
 * presence(nick) -> class for the presence dot.
 * onPick(row) is called after the dialog closes; focus is then the caller's.
 */
export function createSwitcher({ dialog, input, list, empty, getRows, presence = () => 'presence', onPick }) {
  let rows = [];
  let selected = 0;
  let returnFocus = null;
  let picked = null;

  function optionId(i) {
    return `switcher-opt-${i}`;
  }

  function render() {
    clear(list);
    rows.forEach((r, i) => {
      const on = i === selected;
      const glyph =
        r.kind === 'channel'
          ? h('span', { class: 'switcher-glyph hash', 'aria-hidden': 'true' }, '#')
          : r.kind === 'group'
            ? h('span', { class: 'switcher-glyph group-count', 'aria-hidden': 'true' }, String(r.count))
            : h('span', { class: `switcher-glyph ${presence(r.nick)}`, 'aria-hidden': 'true' });
      list.appendChild(
        h(
          'li',
          {
            id: optionId(i),
            role: 'option',
            class: `switcher-item${on ? ' selected' : ''}${r.unread ? ' unread' : ''}${r.muted ? ' is-muted' : ''}`,
            'aria-selected': String(on),
            dataset: { testid: 'switcher-item', conv: r.label, kind: r.kind, unread: String(r.unread) },
            // Keep focus in the input; the click picks.
            onmousedown: (e) => e.preventDefault(),
            onclick: () => pick(i),
            onmousemove: () => {
              if (selected !== i) select(i);
            },
          },
          glyph,
          h('span', { class: 'switcher-title' }, r.kind === 'channel' ? r.title.replace(/^#/, '') : r.title),
          r.sub ? h('span', { class: 'switcher-sub muted' }, r.sub) : null,
          h('span', { class: 'switcher-kind muted' }, KIND_TEXT[r.kind]),
          r.unread ? h('span', { class: r.mention ? 'switcher-dot mention' : 'switcher-dot', 'aria-label': 'unread' }) : null,
        ),
      );
    });
    empty.hidden = rows.length > 0;
    setText(empty, rows.length ? '' : input.value.trim() ? 'No conversations or people match.' : 'Nothing to jump to yet.');
    if (rows.length) input.setAttribute('aria-activedescendant', optionId(selected));
    else input.removeAttribute('aria-activedescendant');
  }

  function select(i) {
    selected = i;
    for (const [n, el] of [...list.children].entries()) {
      el.classList.toggle('selected', n === i);
      el.setAttribute('aria-selected', String(n === i));
    }
    if (rows.length) input.setAttribute('aria-activedescendant', optionId(i));
    list.children[i]?.scrollIntoView?.({ block: 'nearest' });
  }

  /** Recompute the rows; keep the selected row when it is still there. */
  function refresh({ reset = false } = {}) {
    const keep = !reset && rows[selected] ? rows[selected].id : null;
    rows = getRows(input.value);
    const at = keep ? rows.findIndex((r) => r.id === keep) : -1;
    selected = at >= 0 ? at : 0;
    render();
  }

  function pick(i) {
    const row = rows[i];
    if (!row) return;
    picked = row;
    dialog.close();
  }

  input.addEventListener('input', () => refresh({ reset: true }));
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      select(moveSelection(selected, e.key === 'ArrowDown' ? 1 : -1, rows.length));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(selected);
    }
  });
  // Escape (the dialog's cancel) and picks both end here.
  dialog.addEventListener('close', () => {
    const row = picked;
    picked = null;
    const back = returnFocus;
    returnFocus = null;
    rows = [];
    clear(list);
    if (row) {
      onPick(row);
      return;
    }
    if (back && back.isConnected && typeof back.focus === 'function') back.focus();
  });

  return {
    open() {
      if (dialog.open) return;
      returnFocus = document.activeElement;
      picked = null;
      input.value = '';
      selected = 0;
      dialog.showModal();
      refresh({ reset: true });
      input.focus();
    },
    close() {
      if (dialog.open) dialog.close();
    },
    toggle() {
      if (dialog.open) this.close();
      else this.open();
    },
    isOpen: () => dialog.open,
    /** Live state changed (unread, new conversation): redraw while open. */
    refresh() {
      if (dialog.open) refresh();
    },
  };
}

/** The keyboard shortcuts dialog: sections from core/switcher.js shortcutList(). */
export function createShortcutsDialog({ dialog, body, closeButton, sections }) {
  let returnFocus = null;
  body.replaceChildren(
    ...sections.map((s) =>
      h(
        'section',
        { class: 'shortcuts-section' },
        h('h3', {}, s.section),
        h(
          'dl',
          { class: 'shortcuts-list' },
          s.items.map((it) => [
            h(
              'dt',
              { dataset: { testid: 'shortcut-keys', shortcut: it.id } },
              it.keys.map((combo, ci) => [
                ci ? h('span', { class: 'muted' }, ' ') : null,
                combo.map((k, ki) => [ki ? h('span', { class: 'kbd-plus', 'aria-hidden': 'true' }, '+') : null, h('kbd', {}, k)]),
              ]),
            ),
            h('dd', {}, it.text),
          ]),
        ),
      ),
    ),
  );
  closeButton.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    const back = returnFocus;
    returnFocus = null;
    if (back && back.isConnected && typeof back.focus === 'function') back.focus();
  });
  return {
    open() {
      if (dialog.open) return;
      returnFocus = document.activeElement;
      dialog.showModal();
      closeButton.focus();
    },
    close() {
      if (dialog.open) dialog.close();
    },
    toggle() {
      if (dialog.open) this.close();
      else this.open();
    },
    isOpen: () => dialog.open,
  };
}
