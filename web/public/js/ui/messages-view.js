// Message list rendering. Builds nodes with textContent only.
// Custom emoji: `:name:` in text and reactions renders as the sidecar image
// (a bearer-fetched blob: URL) when `customEmoji` knows the name; unknown
// names stay as typed. Code spans and blocks are never touched.

import { customReactionName, splitCustomEmoji } from '../core/emoji.js';
import { cannotReadText, reasonText as e2eReasonText } from '../core/e2ee-session.js';
import { formatSize, isInlineImage } from '../core/files.js';
import { quoteView, showsBody } from '../core/forward.js';
import { buildRows, formatFull, formatTime, initials, nickHue } from '../core/format.js';
import { parseFormatted, parseInlines } from '../core/format_text.js';
import { casefold } from '../core/irc.js';
import { keywordSegments } from '../core/notify-prefs.js';
import { previewsShown } from '../core/previews.js';
import { tokenize } from '../core/text.js';
import { h } from './dom.js';
import { icon } from './icons.js';
import { statusBadge } from './profile-ui.js';

/** `:name:` as an image, a sized placeholder while it loads, or text if it failed. */
export function customEmojiNode(name, customEmoji, { testid = 'custom-emoji' } = {}) {
  const label = `:${name}:`;
  const url = customEmoji.url(name);
  if (url) {
    return h('img', { class: 'custom-emoji', src: url, alt: label, title: label, draggable: 'false', dataset: { testid, name } });
  }
  if (customEmoji.failed && customEmoji.failed(name)) return document.createTextNode(label);
  return h('span', { class: 'custom-emoji pending', role: 'img', 'aria-label': label, title: label, dataset: { testid: `${testid}-pending`, name } });
}

function appendPlain(parent, text, state) {
  // The viewer's notification keywords (core/notify-prefs.js keywordSegments).
  const kw = state.mentionCtx?.keywords;
  if (kw && kw.length) {
    const parts = keywordSegments(text, kw);
    if (parts.some((p) => p.keyword)) {
      for (const p of parts) {
        if (!p.keyword) {
          appendEmoji(parent, p.text, state);
          continue;
        }
        state.keywordHit = true;
        const el = h('mark', { class: 'keyword-hit', title: 'One of your keywords', dataset: { testid: 'keyword-hit' } });
        appendEmoji(el, p.text, state);
        parent.appendChild(el);
      }
      return;
    }
  }
  appendEmoji(parent, text, state);
}

function appendEmoji(parent, text, state) {
  const custom = state.customEmoji;
  if (!custom || !text.includes(':')) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  for (const part of splitCustomEmoji(text, (name) => custom.has(name))) {
    if (part.type === 'emoji') parent.appendChild(customEmojiNode(part.name, custom));
    else parent.appendChild(document.createTextNode(part.text));
  }
}

function appendTokenized(parent, text, selfNick, state) {
  for (const seg of tokenize(text, selfNick, state.mentionCtx)) {
    if (seg.type === 'link') {
      parent.appendChild(
        h('a', { href: seg.href, target: '_blank', rel: 'noopener noreferrer', dataset: { testid: 'message-link' } }, seg.text),
      );
    } else if (seg.type === 'mention') {
      if (seg.self) state.mentionsSelf = true;
      const classes = ['mention'];
      if (seg.self) classes.push('mention-self');
      if (seg.broadcast) classes.push('mention-broadcast');
      if (seg.group) classes.push('mention-group');
      const dataset = { testid: seg.self ? 'mention-self' : 'mention', nick: seg.nick };
      if (seg.broadcast) dataset.broadcast = seg.broadcast;
      if (seg.group) dataset.group = seg.group;
      const title = seg.broadcast === 'here'
        ? 'Notifies everyone here'
        : seg.broadcast
          ? 'Notifies everyone in the channel'
          : seg.group
            ? `Group @${seg.group}`
            : null;
      parent.appendChild(h('span', title ? { class: classes.join(' '), dataset, title } : { class: classes.join(' '), dataset }, seg.text));
    } else {
      appendPlain(parent, seg.text, state);
    }
  }
}

function appendInlines(parent, nodes, selfNick, state) {
  for (const node of nodes) {
    if (node.type === 'code') {
      parent.appendChild(h('code', { class: 'msg-code', dataset: { testid: 'message-code' } }, node.text));
    } else if (node.type === 'bold') {
      const el = h('strong', { dataset: { testid: 'message-bold' } });
      appendInlines(el, node.children, selfNick, state);
      parent.appendChild(el);
    } else if (node.type === 'italic') {
      const el = h('em', { dataset: { testid: 'message-italic' } });
      appendInlines(el, node.children, selfNick, state);
      parent.appendChild(el);
    } else if (node.type === 'strike') {
      const el = h('del', { dataset: { testid: 'message-strike' } });
      appendInlines(el, node.children, selfNick, state);
      parent.appendChild(el);
    } else {
      appendTokenized(parent, node.text, selfNick, state);
    }
  }
}

/**
 * Render formatted message text with DOM nodes only. Links, mentions, and
 * custom emoji (`customEmoji`: {has(name), url(name), failed(name)}) stay in
 * non-code text. `mentionCtx` (optional) is passed to tokenize(): {channel,
 * groups, selfAccount, fromSelf} for broadcast and group mentions; its
 * `keywords` (the viewer's notification keywords) are highlighted in plain
 * text (`keywordHit` in the result).
 */
export function renderText(text, selfNick, customEmoji = null, mentionCtx = null) {
  const frag = document.createDocumentFragment();
  const state = { mentionsSelf: false, keywordHit: false, customEmoji, mentionCtx };
  const blocks = parseFormatted(text);
  if (!blocks.length) return { frag, mentionsSelf: false, keywordHit: false };
  for (const block of blocks) {
    if (block.type === 'pre') {
      frag.appendChild(
        h('pre', { class: 'msg-pre', dataset: { testid: 'message-pre' } }, h('code', {}, block.text)),
      );
    } else if (block.type === 'quote') {
      const el = h('blockquote', { class: 'msg-quote', dataset: { testid: 'message-quote' } });
      appendInlines(el, parseInlines(block.text), selfNick, state);
      frag.appendChild(el);
    } else if (block.type === 'ul' || block.type === 'ol') {
      const el = h(block.type, { class: 'msg-list', dataset: { testid: 'message-list' } });
      for (const item of block.items) {
        const li = h('li', {});
        appendInlines(li, parseInlines(item), selfNick, state);
        el.appendChild(li);
      }
      frag.appendChild(el);
    } else {
      const el = h('div', { class: 'msg-para' });
      appendInlines(el, parseInlines(block.text), selfNick, state);
      frag.appendChild(el);
    }
  }
  return { frag, mentionsSelf: state.mentionsSelf, keywordHit: state.keywordHit };
}

function toolButton(name, label, testid, onclick) {
  return h(
    'button',
    { type: 'button', class: 'tool-btn', title: label, 'aria-label': label, dataset: { testid }, onclick },
    icon(name, { size: 16 }),
  );
}

/** Attachment: an inline image (via a blob URL) or a card with a download button. */
export function fileNode(file, actions) {
  if (isInlineImage(file)) {
    const url = actions.blobUrl ? actions.blobUrl(file) : null;
    let body;
    if (url) {
      body = h('img', { class: 'file-image', src: url, alt: file.name, dataset: { testid: 'file-image', fileId: file.id } });
    } else if (actions.blobFailed && actions.blobFailed(file)) {
      body = h('div', { class: 'file-image-loading', dataset: { testid: 'file-image-failed' } }, 'Image unavailable');
    } else {
      body = h('div', { class: 'file-image-loading', dataset: { testid: 'file-image-loading' } }, 'Loading image…');
    }
    return h(
      'div',
      { class: 'file-image-wrap', dataset: { testid: 'file-attachment', fileId: file.id, mime: file.mime } },
      body,
      h(
        'div',
        { class: 'file-caption' },
        h('span', { class: 'file-name', dataset: { testid: 'file-name' } }, file.name),
        h(
          'button',
          { type: 'button', class: 'tool-btn', title: `Download ${file.name}`, 'aria-label': `Download ${file.name}`, dataset: { testid: 'file-download' }, onclick: () => actions.download(file) },
          icon('download', { size: 16 }),
        ),
      ),
    );
  }
  return h(
    'div',
    { class: 'file-card', dataset: { testid: 'file-card', fileId: file.id, mime: file.mime } },
    h('span', { class: 'file-icon' }, icon('file', { size: 28 })),
    h(
      'div',
      { class: 'file-info' },
      h('div', { class: 'file-name', dataset: { testid: 'file-name' } }, file.name),
      h('div', { class: 'file-size muted', dataset: { testid: 'file-size' } }, formatSize(file.size)),
    ),
    h(
      'button',
      { type: 'button', class: 'btn btn-small', dataset: { testid: 'file-download' }, onclick: () => actions.download(file) },
      icon('download', { size: 14 }),
      ' Download',
    ),
  );
}

function reactionGlyph(reaction, customEmoji) {
  const name = customReactionName(reaction);
  if (name && customEmoji && customEmoji.has(name)) {
    return h('span', { class: 'reaction-emoji' }, customEmojiNode(name, customEmoji, { testid: 'reaction-custom-emoji' }));
  }
  return h('span', { class: 'reaction-emoji' }, reaction);
}

function reactionsNode(msg, opts) {
  const { actions, selfAccount, toolsOn, customEmoji = null } = opts;
  if (!msg.reactions.length) return null;
  const me = selfAccount ? casefold(selfAccount) : null;
  const chips = msg.reactions.map((r) => {
    const mine = me !== null && r.accounts.some((a) => casefold(a) === me);
    return h(
      'button',
      {
        type: 'button',
        class: mine ? 'reaction-chip mine' : 'reaction-chip',
        title: `${r.accounts.join(', ')} reacted with ${r.reaction}`,
        'aria-pressed': String(mine),
        disabled: !toolsOn,
        dataset: { testid: 'reaction-chip', emoji: r.reaction, count: String(r.count), mine: String(mine) },
        onclick: () => actions.toggleReaction(msg, r.reaction),
      },
      reactionGlyph(r.reaction, customEmoji),
      h('span', { class: 'reaction-count' }, String(r.count)),
    );
  });
  return h(
    'div',
    { class: 'reactions', dataset: { testid: 'reactions' } },
    chips,
    toolsOn
      ? h(
          'button',
          { type: 'button', class: 'reaction-chip reaction-add', title: 'Add reaction', 'aria-label': 'Add reaction', dataset: { testid: 'reaction-add' }, onclick: (e) => actions.react(msg, e.currentTarget) },
          icon('smile', { size: 14 }),
          h('span', { class: 'reaction-count' }, '+'),
        )
      : null,
  );
}

/**
 * The quote card of a forward (core/forward.js quoteView): author, source
 * conversation, time, and text, which opens the source; or a neutral
 * loading or "Private message unavailable" box that does nothing.
 */
export function quoteCardNode(v, actions = {}) {
  if (v.state === 'loading') {
    return h('div', { class: 'quote-card quote-loading', 'aria-busy': 'true', dataset: { testid: 'quote-loading', quote: v.msgid } }, v.text);
  }
  if (v.state === 'unavailable') {
    return h(
      'div',
      { class: 'quote-card quote-unavailable', dataset: { testid: 'quote-unavailable', quote: v.msgid } },
      icon('lock', { size: 14 }),
      h('span', {}, v.text),
    );
  }
  const when = Number.isFinite(v.time) && v.time > 0 ? v.time : null;
  return h(
    'button',
    {
      type: 'button',
      class: v.state === 'deleted' ? 'quote-card quote-deleted' : 'quote-card',
      title: `Open in ${v.convTitle}`,
      'aria-label': `Forwarded message from ${v.author} in ${v.convTitle}. Open it.`,
      dataset: { testid: 'quote-card', quote: v.msgid, conv: v.conv, state: v.state },
      // The message's own tap handler ignores clicks inside buttons.
      onclick: () => {
        if (actions.openQuote) actions.openQuote(v);
      },
    },
    h(
      'span',
      { class: 'quote-meta' },
      icon('forward', { size: 12 }),
      h('span', { class: 'quote-author', dataset: { testid: 'quote-author' } }, v.author),
      h('span', { class: 'quote-conv', dataset: { testid: 'quote-conv' } }, v.convTitle),
      when ? h('time', { class: 'quote-time', datetime: new Date(when).toISOString(), title: formatFull(when), dataset: { testid: 'quote-time' } }, formatTime(when)) : null,
    ),
    h('span', { class: 'quote-text', dataset: { testid: 'quote-text' } }, v.action ? `${v.author} ${v.text}` : v.text),
  );
}

/**
 * Compact link preview cards (core/previews.js view entries) under a
 * message. Text only via h(); the image is a blob: URL of the sidecar's copy
 * (`actions.previewImageUrl`), so the linked site is never contacted.
 */
export function previewCardsNode(previews, actions = {}) {
  if (!previews || !previews.length) return null;
  return h(
    'div',
    { class: 'link-previews', dataset: { testid: 'link-previews' } },
    previews.map((p) => {
      const url = p.imageId && actions.previewImageUrl ? actions.previewImageUrl(p) : null;
      const failed = !url && p.imageId && actions.previewImageFailed ? actions.previewImageFailed(p) : false;
      const image = p.imageId && !failed
        ? h(
            'div',
            { class: url ? 'link-preview-thumb' : 'link-preview-thumb loading', dataset: { testid: url ? 'link-preview-image' : 'link-preview-image-loading' } },
            url ? h('img', { src: url, alt: '', draggable: 'false', loading: 'lazy' }) : null,
          )
        : null;
      return h(
        'div',
        { class: image ? 'link-preview has-image' : 'link-preview', dataset: { testid: 'link-preview', url: p.url } },
        h(
          'div',
          { class: 'link-preview-text' },
          h('div', { class: 'link-preview-site muted', dataset: { testid: 'link-preview-site' } }, p.siteName || p.host),
          p.title
            ? h('a', { class: 'link-preview-title', href: p.url, target: '_blank', rel: 'noopener noreferrer', dataset: { testid: 'link-preview-title' } }, p.title)
            : null,
          p.description ? h('div', { class: 'link-preview-desc', dataset: { testid: 'link-preview-description' } }, p.description) : null,
        ),
        image,
      );
    }),
  );
}

/** True when the text of a file message is just its URL (shown as the attachment instead). */
function textIsFileUrl(msg) {
  return Boolean(msg.fileId && /^https?:\/\/\S+$/.test(msg.text) && msg.text.endsWith(msg.fileId));
}

export function messageNode(msg, header, opts) {
  const { selfNick, actions = {}, inThread = false } = opts;
  const kind = msg.kind || 'privmsg';
  const classes = ['msg', kind];
  if (header) classes.push('header');
  if (msg.pending) classes.push('pending');
  if (msg.failed) classes.push('failed');
  if (msg.deleted) classes.push('deleted');
  if (msg.pinned) classes.push('pinned');
  const highlighted = Boolean(msg.msgid && opts.highlightMsgid === msg.msgid);
  if (highlighted) classes.push('highlight');
  if (opts.toolsFor === msg.id) classes.push('tools-open');

  const actionable = Boolean(
    opts.toolsOn && msg.msgid && !msg.pending && !msg.failed && !msg.deleted && (kind === 'privmsg' || kind === 'action'),
  );
  const editing = actionable && opts.editingId === msg.id && opts.editor;
  // An archived channel (opts.readOnly) refuses reactions: no picker, chips read-only.
  const reactOn = actionable && !opts.readOnly;

  let textNode = null;
  let mentionsSelf = false;
  if (kind === 'system') {
    textNode = h('div', { class: 'msg-text', dataset: { testid: 'message-text' } }, msg.text);
  } else if (msg.deleted) {
    textNode = h('div', { class: 'msg-text msg-deleted', dataset: { testid: 'message-deleted' } }, 'This message was deleted.');
  } else if (msg.e2e === 'fail') {
    // An encrypted message this device cannot open: never any other text.
    textNode = h(
      'div',
      { class: 'msg-text msg-e2e-fail', title: e2eReasonText(msg.e2eReason), dataset: { testid: 'message-e2e-fail', reason: msg.e2eReason || 'damaged' } },
      cannotReadText(msg.e2eReason),
    );
  } else if (editing) {
    textNode = opts.editor;
  } else if (!showsBody(msg)) {
    // A forward without a note: the quote card is the whole message.
    textNode = msg.edited ? h('span', { class: 'msg-edited', dataset: { testid: 'message-edited' } }, '(edited)') : null;
  } else if (!(textIsFileUrl(msg) && (msg.file || msg.pending))) {
    const fromSelf = Boolean(selfNick && msg.author && casefold(msg.author) === casefold(selfNick));
    const mentionCtx = {
      // Broadcasts count in channel PRIVMSGs only (not NOTICEs, not DMs).
      channel: opts.isChannel !== false && kind !== 'notice',
      groups: opts.groups || null,
      selfAccount: opts.selfAccount || null,
      fromSelf,
      // Keywords alert in channels and group DMs only, and never for your own lines.
      keywords: !fromSelf && opts.isChannel !== false && kind !== 'notice' ? opts.keywords || null : null,
    };
    const r = renderText(kind === 'action' ? `${msg.author} ${msg.text}` : msg.text, selfNick, opts.customEmoji || null, mentionCtx);
    mentionsSelf = (r.mentionsSelf || r.keywordHit) && msg.author !== selfNick;
    textNode = h(
      'div',
      { class: 'msg-text', dataset: { testid: 'message-text' } },
      r.frag,
      msg.edited ? h('span', { class: 'msg-edited', dataset: { testid: 'message-edited' } }, ' (edited)') : null,
    );
  } else if (msg.edited) {
    textNode = h('span', { class: 'msg-edited', dataset: { testid: 'message-edited' } }, '(edited)');
  }
  if (mentionsSelf) classes.push('mentions-self');

  let attachment = null;
  if (!msg.deleted && msg.file) attachment = fileNode(msg.file, actions);
  else if (!msg.deleted && msg.fileId && !msg.pending) {
    attachment = h('div', { class: 'file-pending muted', dataset: { testid: 'file-pending' } }, 'Loading attachment…');
  }

  // Link previews: hidden while the account has them off (opts.previewsOn false).
  const previews = kind === 'system' ? null : previewCardsNode(previewsShown(msg, { enabled: opts.previewsOn !== false }), actions);

  const qv = kind === 'system' ? null : quoteView(msg, { live: opts.quotesLive !== false, title: opts.convTitle || ((label) => label) });
  const quote = qv ? quoteCardNode(qv, actions) : null;

  const time = h('time', { class: 'msg-time', datetime: new Date(msg.time).toISOString(), title: formatFull(msg.time) }, formatTime(msg.time));
  const state = msg.pending
    ? h('span', { class: 'msg-state', dataset: { testid: 'message-state' } }, 'Sending…')
    : msg.failed
      ? h('span', { class: 'msg-state', dataset: { testid: 'message-state' } }, 'Not delivered')
      : null;

  // End-to-end encryption: a lock on encrypted messages; in a DM with
  // encryption on (opts.e2eDm), "Not encrypted" on plain ones.
  let e2eNote = null;
  if (msg.e2e === 'ok' && !msg.deleted) {
    e2eNote = h(
      'span',
      { class: 'msg-e2e', title: 'End-to-end encrypted', 'aria-label': 'End-to-end encrypted', dataset: { testid: 'message-e2e' } },
      icon('lock', { size: 11 }),
    );
  } else if (!msg.e2e && opts.e2eDm && !msg.deleted && (kind === 'privmsg' || kind === 'action')) {
    e2eNote = h('span', { class: 'msg-e2e-plain muted', title: 'The server can read this message', dataset: { testid: 'message-plain' } }, 'Not encrypted');
  }

  const showHeader = header && kind !== 'system';
  // Profiles (opts.profiles: {view, open(msg, anchor), now}): the avatar
  // image, the display name, and the status. The nick stays in data-author
  // and is what mentions and replies use.
  const prof = opts.profiles || null;
  const who = msg.account || msg.author;
  const avatarUrl = showHeader && prof && prof.view && msg.author ? prof.view.avatarUrl(who) : null;
  const shown = prof && prof.view && msg.author ? prof.view.name(who) : msg.author || '';
  const openProfile = prof && prof.open && msg.author ? (e) => prof.open(msg, e.currentTarget) : null;
  let left;
  if (!showHeader) {
    left = h('div', { class: 'msg-gutter' }, kind === 'system' ? '' : formatTime(msg.time));
  } else if (openProfile) {
    left = h(
      'button',
      {
        type: 'button',
        class: avatarUrl ? 'msg-avatar has-image' : 'msg-avatar',
        tabindex: '-1',
        title: `View profile of ${shown}`,
        'aria-label': `View profile of ${shown}`,
        style: { '--hue': String(nickHue(msg.author)) },
        dataset: { testid: 'avatar', where: 'message', account: who, image: String(Boolean(avatarUrl)) },
        onclick: openProfile,
      },
      avatarUrl ? h('img', { src: avatarUrl, alt: '', draggable: 'false' }) : initials(msg.author),
    );
  } else {
    left = h(
      'div',
      { class: avatarUrl ? 'msg-avatar has-image' : 'msg-avatar', 'aria-hidden': 'true', style: { '--hue': String(nickHue(msg.author)) } },
      avatarUrl ? h('img', { src: avatarUrl, alt: '', draggable: 'false' }) : initials(msg.author),
    );
  }

  const pinned = msg.pinned
    ? h('div', { class: 'msg-pinned', dataset: { testid: 'pinned-marker' } }, icon('pin', { size: 12 }), ' Pinned')
    : null;

  // A thread reply also sent to the conversation (`+dsc/broadcast`): in the
  // timeline it says so and links to its thread; in the thread it notes it.
  const wide = Boolean(msg.replyTo && msg.broadcast);
  let broadcastNote = null;
  if (wide && !inThread) {
    broadcastNote = h(
      'div',
      { class: 'msg-broadcast', dataset: { testid: 'broadcast-marker', root: msg.replyTo } },
      icon('thread', { size: 12 }),
      ' replied to a thread',
      opts.threadsOn && actions.openThreadRoot
        ? h(
            'button',
            { type: 'button', class: 'linkish broadcast-root-link', dataset: { testid: 'broadcast-root-link', root: msg.replyTo }, onclick: () => actions.openThreadRoot(msg.replyTo) },
            'View thread',
          )
        : null,
    );
  } else if (wide) {
    broadcastNote = h('div', { class: 'msg-broadcast muted', dataset: { testid: 'broadcast-marker', root: msg.replyTo } }, 'Also sent to the conversation');
  }

  const threadLink =
    !inThread && opts.threadsOn && msg.replyCount > 0 && msg.msgid
      ? h(
          'button',
          { type: 'button', class: 'thread-link', dataset: { testid: 'thread-link', count: String(msg.replyCount) }, onclick: () => actions.openThread(msg) },
          icon('thread', { size: 14 }),
          ` ${msg.replyCount} ${msg.replyCount === 1 ? 'reply' : 'replies'}`,
        )
      : null;

  const tools = actionable && !editing
    ? h(
        'div',
        { class: 'msg-tools', role: 'toolbar', 'aria-label': 'Message actions', dataset: { testid: 'message-tools' } },
        reactOn ? toolButton('smile', 'Add reaction', 'msg-react', (e) => actions.react(msg, e.currentTarget)) : null,
        inThread ? null : toolButton('thread', 'Reply in thread', 'msg-reply', () => actions.reply(msg)),
        toolButton('more', 'More actions', 'msg-more', (e) => actions.more(msg, e.currentTarget)),
      )
    : null;

  const body = h(
    'div',
    { class: 'msg-body' },
    pinned,
    broadcastNote,
    showHeader
      ? h(
          'div',
          { class: 'msg-meta' },
          openProfile
            ? h('button', { type: 'button', class: 'msg-author', title: msg.author, dataset: { testid: 'message-author', nick: msg.author }, onclick: openProfile }, shown)
            : h('span', { class: 'msg-author', dataset: { testid: 'message-author' } }, shown),
          prof && prof.view && msg.author ? statusBadge(prof.view, who, { where: 'message', customEmoji: opts.customEmoji || null, now: prof.now || Date.now() }) : null,
          time,
          e2eNote,
          state,
        )
      : null,
    textNode,
    !showHeader && e2eNote ? e2eNote : null,
    quote,
    attachment,
    previews,
    !showHeader && state ? state : null,
    reactionsNode(msg, { ...opts, toolsOn: reactOn }),
    threadLink,
  );

  const el = h(
    'div',
    {
      class: classes.join(' '),
      dataset: {
        testid: 'message',
        id: msg.id,
        msgid: msg.msgid || '',
        author: msg.author || '',
        kind,
        pending: String(msg.pending),
        failed: String(msg.failed),
        edited: String(msg.edited),
        deleted: String(msg.deleted),
        pinned: String(msg.pinned),
        broadcast: String(wide),
        replyCount: String(msg.replyCount),
        forward: msg.quoteId && !msg.deleted ? 'true' : 'false',
        highlighted: String(highlighted),
        e2e: msg.e2e || 'none',
      },
    },
    left,
    body,
    tools,
  );
  if (actionable && actions.tap) {
    // Touch screens have no hover: a tap on the message opens its action
    // sheet (or, with a mouse, toggles the toolbar).
    el.addEventListener('click', (e) => {
      if (e.target.closest('a, button, textarea, input, form')) return;
      if (window.getSelection && String(window.getSelection()).length) return; // selecting text
      actions.tap(msg, el);
    });
  }
  return el;
}

/**
 * Render rows for `items` (time-ordered messages) into `container`,
 * replacing its content. `dividerId` draws "New messages" before that message.
 */
export function renderMessages(container, items, opts) {
  const frag = document.createDocumentFragment();
  if (opts.top) frag.appendChild(opts.top);
  for (const row of buildRows(items, opts.now)) {
    if (row.type === 'day') {
      frag.appendChild(h('div', { class: 'day-sep', role: 'separator', dataset: { testid: 'day-separator', day: row.key } }, h('span', {}, row.label)));
      continue;
    }
    const startsUnread = opts.dividerId && row.msg.id === opts.dividerId;
    if (startsUnread) {
      frag.appendChild(h('div', { class: 'new-divider', role: 'separator', dataset: { testid: 'new-messages-divider' } }, h('span', {}, 'New messages')));
    }
    frag.appendChild(messageNode(row.msg, row.header || startsUnread, opts));
  }
  container.replaceChildren(frag);
}
