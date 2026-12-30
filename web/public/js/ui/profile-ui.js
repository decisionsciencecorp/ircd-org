// Profile UI: avatars, status badges, the profile card (in the popover),
// and the "Edit profile" and "Set a status" dialogs. Logic lives in
// core/profiles.js; this file only builds nodes (textContent / h() only).
//
// `view` everywhere is the core/profiles.js store, or null without the
// sidecar (then: initials, nicks, no statuses).

import { formatTime, initials, nickHue } from '../core/format.js';
import {
  APP_NOTE,
  avatarFileError,
  customStatusName,
  localTimeIn,
  PRESENCE_LABEL,
  STATUS_EXPIRY,
  statusGlyph,
  statusTitle,
  timezoneList,
  untilText,
} from '../core/profiles.js';
import { h, setText } from './dom.js';
import { createEmojiPicker } from './emoji-picker.js';
import { icon } from './icons.js';

/**
 * An avatar for `nick`: the bearer-fetched image when there is one, else
 * the colored initial. Initials are drawn from `data-initials` by CSS so a
 * row's text stays the name alone. With `onOpen` it is a button.
 */
export function avatarNode(view, nick, { where, onOpen = null, className = '', label = null } = {}) {
  const url = view ? view.avatarUrl(nick) : null;
  const classes = ['avatar', className, url ? 'has-image' : ''].filter(Boolean).join(' ');
  const attrs = {
    class: classes,
    style: { '--hue': String(nickHue(nick)) },
    dataset: { testid: 'avatar', where, account: String(nick || ''), image: String(Boolean(url)), initials: initials(nick) },
  };
  const img = url ? h('img', { src: url, alt: '', draggable: 'false' }) : null;
  if (!onOpen) return h('span', { ...attrs, 'aria-hidden': 'true' }, img);
  const text = label || `View profile of ${view ? view.name(nick) : nick}`;
  return h(
    'button',
    {
      ...attrs,
      type: 'button',
      title: text,
      'aria-label': text,
      onclick: (e) => {
        e.stopPropagation();
        onOpen(e.currentTarget);
      },
    },
    img,
  );
}

/** `:name:` from the custom emoji registry, or null when it does not know the name. */
function customGlyph(name, customEmoji) {
  if (!customEmoji || !customEmoji.has(name)) return null;
  const url = customEmoji.url(name);
  const label = `:${name}:`;
  if (url) return h('img', { class: 'custom-emoji', src: url, alt: label, draggable: 'false' });
  return h('span', { class: 'custom-emoji pending', 'aria-hidden': 'true' });
}

/** The glyph of a status: its emoji, a custom emoji image, or the generic icon. */
export function statusGlyphNode(status, customEmoji, size = 14) {
  const g = statusGlyph(status);
  if (g.kind === 'unicode') return h('span', { class: 'status-emoji' }, g.text);
  if (g.kind === 'custom') {
    const node = customGlyph(g.name, customEmoji);
    if (node) return node;
  }
  return icon('status', { size });
}

/** A status badge next to a name (null without a live status). */
export function statusBadge(view, nick, { where, customEmoji = null, now = Date.now() } = {}) {
  const st = view ? view.status(nick) : null;
  if (!st) return null;
  const title = statusTitle(st, now, formatTime);
  return h(
    'span',
    {
      class: 'status-badge',
      title,
      role: 'img',
      'aria-label': `Status: ${title}`,
      dataset: { testid: 'status-badge', where, account: String(nick || ''), emoji: st.emoji, text: st.text },
    },
    statusGlyphNode(st, customEmoji),
  );
}

/**
 * The **App** label next to an integration's bot account (an outside tool
 * posting through a webhook), or null for people and without the sidecar.
 * The flag comes from the sidecar config, never from a message.
 */
export function appBadge(view, nick, { where } = {}) {
  if (!view || typeof view.isApp !== 'function' || !view.isApp(nick)) return null;
  return h(
    'span',
    {
      class: 'app-badge',
      title: APP_NOTE,
      dataset: { testid: 'app-badge', where, account: String(nick || '') },
    },
    'App',
  );
}

/**
 * The profile card. `presence` is core/profiles.js presenceOf(); actions:
 * onMessage() (others), onEdit() and onStatus() (yourself).
 */
export function profileCard({ view, nick, isSelf, presence, paused = false, customEmoji = null, now = Date.now(), onMessage, onEdit, onStatus }) {
  const p = view ? view.get(nick) : null;
  const st = view ? view.status(nick) : null;
  const shown = (p && p.displayName) || nick;
  const tz = p && p.timezone;
  const local = tz ? localTimeIn(tz, now) : '';
  const until = st ? untilText(st.expiresAt, now, formatTime) : '';
  const app = appBadge(view, nick, { where: 'card' });
  return h(
    'div',
    { class: 'profile-card', role: 'dialog', 'aria-label': `Profile of ${shown}`, dataset: { testid: 'profile-card', account: nick } },
    h(
      'div',
      { class: 'profile-card-head' },
      avatarNode(view, nick, { where: 'card', className: 'avatar-lg' }),
      h(
        'div',
        { class: 'profile-card-names' },
        h('h3', { class: 'profile-card-name', dataset: { testid: 'profile-card-name' } }, shown, app ? [' ', app] : null),
        h('div', { class: 'profile-card-account muted', dataset: { testid: 'profile-card-account' } }, `@${nick}`),
        p && p.title ? h('div', { class: 'profile-card-title', dataset: { testid: 'profile-card-title' } }, p.title) : null,
      ),
    ),
    h(
      'div',
      { class: 'profile-card-row', dataset: { testid: 'profile-card-presence', presence } },
      h('span', { class: `presence ${presence === 'online' ? '' : presence}`.trim(), 'aria-hidden': 'true' }),
      h('span', {}, PRESENCE_LABEL[presence] || presence),
    ),
    // Someone else in do-not-disturb or quiet hours (yourself: the presence says so).
    paused && presence !== 'dnd'
      ? h(
          'div',
          { class: 'profile-card-row profile-card-paused', dataset: { testid: 'profile-card-paused' } },
          h('span', { class: 'paused-glyph', 'aria-hidden': 'true' }, icon('moon', { size: 14 })),
          h('span', {}, 'Notifications paused'),
        )
      : null,
    st
      ? h(
          'div',
          { class: 'profile-card-row profile-card-status', dataset: { testid: 'profile-card-status', emoji: st.emoji } },
          statusGlyphNode(st, customEmoji, 16),
          h('span', { class: 'profile-card-status-text' }, st.text || (customStatusName(st.emoji) ? st.emoji : '')),
          until ? h('span', { class: 'muted', dataset: { testid: 'profile-card-status-until' } }, until) : null,
        )
      : null,
    tz
      ? h(
          'div',
          { class: 'profile-card-row', dataset: { testid: 'profile-card-timezone', tz } },
          icon('clock', { size: 14 }),
          h('span', {}, local ? `${local} local time` : tz),
          local ? h('span', { class: 'muted' }, tz.replace(/_/g, ' ')) : null,
        )
      : null,
    p && p.bio ? h('p', { class: 'profile-card-bio', dataset: { testid: 'profile-card-bio' } }, p.bio) : null,
    // An integration's bot account: what it is, and that replies stay here.
    app
      ? h('p', { class: 'profile-card-app-note muted', dataset: { testid: 'profile-card-app-note' } }, APP_NOTE)
      : null,
    h(
      'div',
      { class: 'profile-card-actions' },
      isSelf
        ? [
            h('button', { type: 'button', class: 'btn btn-small', dataset: { testid: 'profile-card-edit' }, onclick: () => onEdit() }, 'Edit profile'),
            h('button', { type: 'button', class: 'btn btn-small', dataset: { testid: 'profile-card-set-status' }, onclick: () => onStatus() }, 'Set a status'),
          ]
        : h('button', { type: 'button', class: 'btn btn-small btn-primary', dataset: { testid: 'profile-card-message' }, onclick: () => onMessage() }, 'Message'),
    ),
  );
}

function showError(el, text) {
  setText(el, text || '');
  el.hidden = !text;
}

/**
 * "Edit profile". Elements come from #profile-dialog in index.html. The
 * avatar is uploaded (or removed) on Save, after the text fields.
 */
export function createProfileEditor({ dialog, profiles, self, createObjectURL, revokeObjectURL, $ }) {
  const form = $('profile-form');
  const preview = $('profile-avatar-preview');
  const fileInput = $('profile-avatar-input');
  const removeBtn = $('profile-avatar-remove');
  const errorEl = $('profile-error');
  const saveBtn = $('profile-save');
  const fields = {
    displayName: $('profile-display-name'),
    title: $('profile-title'),
    bio: $('profile-bio'),
    timezone: $('profile-timezone'),
  };
  let pendingFile = null;
  let dropAvatar = false;
  let previewUrl = null;
  let lastSig = null;
  let seq = 0; // bumps on every open: a late save result for an older opening is ignored

  function freePreview() {
    if (previewUrl) revokeObjectURL(previewUrl);
    previewUrl = null;
  }

  function renderPreview() {
    const me = self();
    const p = profiles.get(me);
    let node;
    if (pendingFile && previewUrl) {
      node = h('span', { class: 'avatar avatar-lg has-image', dataset: { testid: 'avatar', where: 'editor', image: 'true' } }, h('img', { src: previewUrl, alt: '' }));
    } else if (dropAvatar) {
      node = avatarNode(null, me, { where: 'editor', className: 'avatar-lg' });
    } else {
      node = avatarNode(profiles, me, { where: 'editor', className: 'avatar-lg' });
    }
    preview.replaceChildren(node);
    removeBtn.hidden = !(pendingFile || (p && p.avatarId && !dropAvatar));
  }

  function fillTimezones(current) {
    const opts = [h('option', { value: '' }, 'Not set')];
    for (const tz of timezoneList(globalThis.Intl, current)) opts.push(h('option', { value: tz }, tz.replace(/_/g, ' ')));
    fields.timezone.replaceChildren(...opts);
    fields.timezone.value = current || '';
  }

  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    const err = avatarFileError(file);
    fileInput.value = '';
    if (err) {
      showError(errorEl, err);
      return;
    }
    showError(errorEl, '');
    freePreview();
    pendingFile = file;
    dropAvatar = false;
    previewUrl = createObjectURL(file);
    renderPreview();
  });
  $('profile-avatar-upload').addEventListener('click', () => fileInput.click());
  removeBtn.addEventListener('click', () => {
    freePreview();
    pendingFile = null;
    dropAvatar = Boolean(profiles.get(self())?.avatarId);
    renderPreview();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const mine = seq;
    showError(errorEl, '');
    saveBtn.disabled = true;
    let res = await profiles.save({
      displayName: fields.displayName.value,
      title: fields.title.value,
      bio: fields.bio.value,
      timezone: fields.timezone.value,
    });
    if (res.ok && pendingFile) res = await profiles.uploadAvatar(pendingFile);
    else if (res.ok && dropAvatar) res = await profiles.removeAvatar();
    if (mine !== seq) return; // closed and reopened meanwhile
    saveBtn.disabled = false;
    if (!res.ok) {
      showError(errorEl, res.error);
      if (res.field === 'display_name') fields.displayName.focus();
      return;
    }
    dialog.close();
  });

  dialog.addEventListener('close', () => {
    if (dialog.open) return; // reopened before this queued event ran
    freePreview();
    pendingFile = null;
    dropAvatar = false;
    fileInput.value = '';
  });

  return {
    open() {
      seq += 1;
      const p = profiles.get(self());
      freePreview();
      pendingFile = null;
      dropAvatar = false;
      fields.displayName.value = p?.displayName || '';
      fields.title.value = p?.title || '';
      fields.bio.value = p?.bio || '';
      fillTimezones(p?.timezone || '');
      showError(errorEl, '');
      saveBtn.disabled = false;
      renderPreview();
      if (!dialog.open) dialog.showModal();
      fields.displayName.focus();
    },
    /** Profiles changed (an avatar loaded): redraw the preview when `sig` moved. */
    refresh(sig) {
      if (!dialog.open || sig === lastSig) return;
      lastSig = sig;
      renderPreview();
    },
    isOpen: () => dialog.open,
  };
}

/**
 * "Set a status". The emoji picker is embedded in the dialog (the shared
 * popover would sit under the modal). Elements from #status-dialog.
 */
export function createStatusEditor({ dialog, profiles, self, recents, customEmoji, now = () => Date.now(), $ }) {
  const emojiBtn = $('status-emoji-button');
  const emojiRemove = $('status-emoji-remove');
  const pickerBox = $('status-picker');
  const textInput = $('status-text');
  const expirySel = $('status-expiry');
  const awayBox = $('status-away');
  const errorEl = $('status-error');
  const saveBtn = $('status-save');
  const clearBtn = $('status-clear');
  let emoji = '';
  let keepExpiry = null; // the current status's expiry, offered as "Keep"
  let picker = null;
  let lastSig = null;
  let seq = 0;

  function renderEmoji() {
    emojiBtn.replaceChildren(emoji ? statusGlyphNode({ emoji, text: '' }, customEmoji(), 20) : icon('smile', { size: 20 }));
    emojiBtn.dataset.emoji = emoji;
    emojiBtn.setAttribute('aria-label', emoji ? `Status emoji ${emoji}. Change it` : 'Choose a status emoji');
    emojiRemove.hidden = !emoji;
  }

  function closePicker() {
    pickerBox.hidden = true;
    pickerBox.replaceChildren();
    picker = null;
    emojiBtn.setAttribute('aria-expanded', 'false');
  }

  function openPicker() {
    picker = createEmojiPicker({
      onPick: (value) => {
        emoji = value;
        recents.add(value);
        closePicker();
        renderEmoji();
        textInput.focus();
      },
      recents,
      custom: customEmoji(),
      forReaction: true, // status emoji share the reaction byte cap (32)
      label: 'Status emoji',
    });
    pickerBox.replaceChildren(picker.el);
    pickerBox.hidden = false;
    emojiBtn.setAttribute('aria-expanded', 'true');
    picker.focus();
  }

  emojiBtn.addEventListener('click', () => (picker ? closePicker() : openPicker()));
  emojiRemove.addEventListener('click', () => {
    emoji = '';
    renderEmoji();
  });
  // Escape in the picker closes the picker, not the dialog.
  pickerBox.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePicker();
      emojiBtn.focus();
    }
  });
  dialog.addEventListener('cancel', (e) => {
    if (picker) {
      e.preventDefault();
      closePicker();
      emojiBtn.focus();
    }
  });

  async function save() {
    const mine = seq;
    showError(errorEl, '');
    saveBtn.disabled = true;
    const expiry = expirySel.value;
    const res = await profiles.setStatus({
      emoji,
      text: textInput.value,
      expiry,
      expiresAt: expiry === 'keep' ? keepExpiry : null,
      away: awayBox.checked,
    });
    if (mine !== seq) return;
    saveBtn.disabled = false;
    if (!res.ok) {
      showError(errorEl, res.error);
      return;
    }
    dialog.close();
  }

  saveBtn.addEventListener('click', () => save());
  textInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      save();
    }
  });
  clearBtn.addEventListener('click', async () => {
    const mine = seq;
    showError(errorEl, '');
    clearBtn.disabled = true;
    const res = await profiles.clearStatus();
    if (mine !== seq) return;
    clearBtn.disabled = false;
    if (!res.ok) {
      showError(errorEl, res.error);
      return;
    }
    dialog.close();
  });

  dialog.addEventListener('close', () => {
    if (dialog.open) return; // reopened before this queued event ran
    closePicker();
  });

  return {
    open() {
      seq += 1;
      const st = profiles.status(self());
      emoji = st?.emoji || '';
      textInput.value = st?.text || '';
      keepExpiry = st && st.expiresAt !== null ? st.expiresAt : null;
      const opts = [];
      if (keepExpiry !== null) {
        opts.push(h('option', { value: 'keep' }, `Keep current · ${untilText(keepExpiry, now(), formatTime)}`));
      }
      for (const c of STATUS_EXPIRY) opts.push(h('option', { value: c.id }, c.label));
      expirySel.replaceChildren(...opts);
      expirySel.value = keepExpiry !== null ? 'keep' : st ? 'never' : 'today';
      awayBox.checked = profiles.awaySetByStatus !== null;
      clearBtn.hidden = !st;
      clearBtn.disabled = false;
      saveBtn.disabled = false;
      showError(errorEl, '');
      closePicker();
      renderEmoji();
      if (!dialog.open) dialog.showModal();
      textInput.focus();
    },
    /** Custom emoji or profiles changed (`sig` moved): redraw the picker and the emoji button. */
    refresh(sig) {
      if (!dialog.open || sig === lastSig) return;
      lastSig = sig;
      picker?.refresh();
      renderEmoji();
    },
    isOpen: () => dialog.open,
  };
}
