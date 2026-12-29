// Emoji picker: search, category tabs, a keyboard-navigable grid, recently
// used, and the sidecar's custom emoji (with upload and delete of your own).
// Used for composer insert and for reactions. DOM nodes only (no HTML
// strings); search and grid logic live in core/emoji.js.

import {
  CATEGORIES,
  CUSTOM_NAME_RE,
  itemValue,
  moveIndex,
  pickerItems,
  reactable,
} from '../core/emoji.js';
import { casefold } from '../core/irc.js';
import { clear, h } from './dom.js';

/** Grid width; keep in step with .emoji-grid in app.css. */
export const GRID_COLS = 8;
/** Client-side check before upload; the sidecar enforces the same cap. */
export const MAX_EMOJI_UPLOAD = 256 * 1024;
const UPLOAD_TYPES = 'image/png,image/jpeg,image/gif,image/webp';

let seq = 0;

/** A custom emoji glyph: the blob image, or a placeholder while it loads. */
export function customGlyph(custom, name, { className = 'custom-emoji' } = {}) {
  const url = custom ? custom.url(name) : null;
  if (url) return h('img', { class: className, src: url, alt: `:${name}:`, title: `:${name}:`, draggable: 'false' });
  return h('span', { class: `${className} pending`, role: 'img', 'aria-label': `:${name}:`, title: `:${name}:` });
}

/**
 * createEmojiPicker({onPick, recents, custom, forReaction, selfAccount, label})
 *   onPick(value, item)   value: the character or `:name:`
 *   recents               core/emoji.js createRecents()
 *   custom                core/emoji.js createCustomEmoji() or null
 *   forReaction           only offer values that fit a reaction
 * Returns {el, refresh(), focus()}.
 */
export function createEmojiPicker({ onPick, recents, custom = null, forReaction = false, selfAccount = null, label = 'Emoji' }) {
  const id = `emoji-picker-${++seq}`;
  let query = '';
  let tab = recents.list().length ? 'recent' : CATEGORIES[0].id;
  let items = [];
  let active = 0;
  let status = '';

  const search = h('input', {
    type: 'search',
    class: 'emoji-search',
    placeholder: 'Search emoji',
    'aria-label': 'Search emoji',
    'aria-controls': `${id}-grid`,
    autocomplete: 'off',
    spellcheck: 'false',
    dataset: { testid: 'emoji-search' },
  });
  const tabs = h('div', { class: 'emoji-tabs', role: 'tablist', 'aria-label': 'Emoji categories' });
  const grid = h('div', {
    id: `${id}-grid`,
    class: 'emoji-grid',
    role: 'grid',
    'aria-label': label,
    dataset: { testid: 'emoji-grid' },
  });
  const preview = h('div', { class: 'emoji-preview muted', 'aria-live': 'polite', dataset: { testid: 'emoji-preview' } });
  const manage = h('div', { class: 'emoji-manage', dataset: { testid: 'emoji-manage' } });
  const el = h(
    'div',
    { class: 'emoji-picker', role: 'dialog', 'aria-label': label, dataset: { testid: 'emoji-picker' } },
    search,
    tabs,
    grid,
    preview,
    manage,
  );

  function tabList() {
    const out = [{ id: 'recent', label: 'Recently used', icon: '🕘' }, ...CATEGORIES];
    if (custom) out.push({ id: 'custom', label: 'Custom', icon: '✨' });
    return out;
  }

  function customNames() {
    return custom ? custom.names() : [];
  }

  function compute() {
    let next = pickerItems({ query, tab, recent: recents.list(), custom: customNames() });
    if (forReaction) next = next.filter(reactable);
    items = next;
    if (active >= items.length) active = Math.max(0, items.length - 1);
  }

  function describe(item) {
    if (!item) return '';
    return item.type === 'custom' ? `:${item.name}: (custom)` : `${item.char}  :${item.code}:`;
  }

  function pick(item) {
    const value = itemValue(item);
    recents.add(value);
    onPick(value, item);
  }

  function cell(item, i) {
    const value = itemValue(item);
    const glyph =
      item.type === 'custom'
        ? customGlyph(custom, item.name)
        : h('span', { class: 'emoji-char', 'aria-hidden': 'true' }, item.char);
    const btn = h(
      'button',
      {
        type: 'button',
        role: 'gridcell',
        class: i === active ? 'emoji-cell active' : 'emoji-cell',
        tabindex: i === active ? '0' : '-1',
        title: item.type === 'custom' ? `:${item.name}:` : `${item.name} :${item.code}:`,
        'aria-label': item.type === 'custom' ? `:${item.name}:` : item.name,
        dataset: { testid: 'emoji-option', emoji: value, index: String(i) },
        onclick: () => pick(item),
        onfocus: () => {
          active = i;
          for (const b of grid.children) {
            const on = b === btn;
            b.classList.toggle('active', on);
            b.setAttribute('tabindex', on ? '0' : '-1');
          }
          preview.textContent = describe(item);
        },
      },
      glyph,
    );
    return btn;
  }

  function drawTabs() {
    clear(tabs);
    for (const t of tabList()) {
      const selected = !query && tab === t.id;
      tabs.appendChild(
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            class: selected ? 'emoji-tab selected' : 'emoji-tab',
            'aria-selected': String(selected),
            tabindex: selected || (query && t.id === 'recent') ? '0' : '-1',
            title: t.label,
            'aria-label': t.label,
            dataset: { testid: 'emoji-tab', tab: t.id },
            onclick: () => {
              tab = t.id;
              query = '';
              search.value = '';
              active = 0;
              status = '';
              draw();
            },
          },
          t.icon,
        ),
      );
    }
  }

  function drawManage() {
    clear(manage);
    if (!custom || query || tab !== 'custom' || forReaction) return;
    const nameInput = h('input', {
      type: 'text',
      class: 'emoji-upload-name',
      placeholder: 'name',
      'aria-label': 'Emoji name',
      maxlength: '32',
      pattern: '[a-z0-9_\\-]{2,32}',
      autocomplete: 'off',
      spellcheck: 'false',
      dataset: { testid: 'emoji-upload-name' },
    });
    const fileInput = h('input', {
      type: 'file',
      class: 'emoji-upload-file',
      accept: UPLOAD_TYPES,
      'aria-label': 'Emoji image',
      dataset: { testid: 'emoji-upload-file' },
    });
    const msg = h('div', { class: 'emoji-upload-status', role: 'status', dataset: { testid: 'emoji-upload-status' } }, status);
    const form = h(
      'form',
      { class: 'emoji-upload', dataset: { testid: 'emoji-upload' } },
      h('span', { class: 'emoji-upload-colon', 'aria-hidden': 'true' }, ':'),
      nameInput,
      h('span', { class: 'emoji-upload-colon', 'aria-hidden': 'true' }, ':'),
      fileInput,
      h('button', { type: 'submit', class: 'btn btn-small', dataset: { testid: 'emoji-upload-submit' } }, 'Add'),
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = nameInput.value.trim();
      const file = fileInput.files && fileInput.files[0];
      if (!CUSTOM_NAME_RE.test(name)) {
        status = 'Names use 2-32 of a-z, 0-9, _ and -.';
      } else if (!file) {
        status = 'Choose a PNG, JPEG, GIF, or WebP image.';
      } else if (file.size > MAX_EMOJI_UPLOAD) {
        status = 'Emoji images must be 256 KB or smaller.';
      } else {
        status = 'Uploading…';
        msg.textContent = status;
        try {
          await custom.upload(name, file);
          status = `Added :${name}:`;
        } catch (err) {
          status = err?.status === 409 ? `:${name}: is already taken.` : err?.message || 'Upload failed.';
        }
      }
      draw();
    });
    manage.appendChild(form);
    manage.appendChild(msg);

    const me = selfAccount ? casefold(selfAccount) : null;
    const mine = me ? customNames().filter((n) => casefold(custom.entry(n)?.uploader || '') === me) : [];
    if (!mine.length) return;
    manage.appendChild(
      h(
        'ul',
        { class: 'emoji-mine', 'aria-label': 'Your custom emoji', dataset: { testid: 'emoji-mine' } },
        mine.map((name) =>
          h(
            'li',
            { dataset: { name } },
            customGlyph(custom, name),
            h('span', { class: 'emoji-code' }, `:${name}:`),
            h(
              'button',
              {
                type: 'button',
                class: 'tool-btn',
                title: `Delete :${name}:`,
                'aria-label': `Delete :${name}:`,
                dataset: { testid: 'emoji-delete', name },
                onclick: async () => {
                  try {
                    await custom.remove(name);
                    status = `Deleted :${name}:`;
                  } catch (err) {
                    status = err?.message || 'Delete failed.';
                  }
                  draw();
                },
              },
              '×',
            ),
          ),
        ),
      ),
    );
  }

  function draw() {
    compute();
    drawTabs();
    const focusedIndex = grid.contains(document.activeElement) ? active : null;
    clear(grid);
    items.forEach((item, i) => grid.appendChild(cell(item, i)));
    if (!items.length) {
      let empty = 'No emoji found.';
      if (!query && tab === 'recent') empty = 'Emoji you use show up here.';
      else if (!query && tab === 'custom') empty = custom?.loaded ? 'No custom emoji yet.' : 'Loading custom emoji…';
      grid.appendChild(h('div', { class: 'emoji-empty muted', dataset: { testid: 'emoji-empty' } }, empty));
    }
    preview.textContent = describe(items[active]);
    drawManage();
    if (focusedIndex !== null) grid.children[active]?.focus();
  }

  function focusCell(i) {
    active = i;
    grid.children[i]?.focus();
  }

  search.addEventListener('input', () => {
    query = search.value;
    active = 0;
    draw();
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && items.length) {
      e.preventDefault();
      focusCell(0);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (items[active]) pick(items[active]);
    }
  });
  const NAV_KEYS = new Set(['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'PageUp', 'PageDown']);
  grid.addEventListener('keydown', (e) => {
    if (!items.length || !NAV_KEYS.has(e.key)) return;
    e.preventDefault();
    if (e.key === 'ArrowUp' && active < GRID_COLS) {
      search.focus();
      return;
    }
    focusCell(moveIndex(active, e.key, items.length, GRID_COLS));
  });
  tabs.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const buttons = [...tabs.children];
    const at = buttons.indexOf(document.activeElement);
    const next = buttons[(at + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length];
    next?.click();
    tabs.querySelector('[aria-selected="true"]')?.focus();
  });

  draw();
  return {
    el,
    /** Redraw (custom emoji list or images changed). Keeps the query and focus. */
    refresh() {
      if (el.isConnected) draw();
    },
    focus: () => search.focus(),
  };
}
