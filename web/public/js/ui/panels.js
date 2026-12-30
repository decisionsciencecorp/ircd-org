// Lists for the sidecar views: Activity, Later, Drafts & sent, search
// results, and the Files and Pins tabs. Text only via text nodes.

import { formatSize } from '../core/files.js';
import { dayLabel, formatFull, formatTime } from '../core/format.js';
import { describeSendAt } from '../core/scheduled.js';
import { reminderLabel, reminderWhen } from '../core/reminders.js';
import { casefold } from '../core/irc.js';
import { lineText, nickFromPrefix } from '../core/meta.js';
import { flattenText } from '../core/multiline.js';
import { convDisplay, highlightSegments } from '../core/search.js';
import { h } from './dom.js';
import { icon } from './icons.js';

function when(ts, now) {
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return h('time', { class: 'muted' }, '');
  return h('time', { class: 'list-time muted', datetime: new Date(t).toISOString(), title: formatFull(t) }, `${dayLabel(t, now)} ${formatTime(t)}`);
}

function author(m) {
  return nickFromPrefix(m?.prefix) || m?.account || 'someone';
}

function preview(m) {
  if (!m) return '';
  if (m.deleted) return 'This message was deleted.';
  if (m.file) return `${m.file.name}`;
  // A list row is one line: a multi-line message reads with spaces.
  return flattenText(lineText(m.text).text);
}

/** Loading / error / empty line for a list. */
function status(list, { empty, testid }) {
  if (list.error) return h('p', { class: 'list-status error', role: 'alert', dataset: { testid: `${testid}-error` } }, list.error);
  if (list.loading && !list.items.length) return h('p', { class: 'list-status muted', dataset: { testid: `${testid}-loading` } }, 'Loading…');
  if (list.loaded && !list.items.length) return h('p', { class: 'list-status muted', dataset: { testid: `${testid}-empty` } }, empty);
  return null;
}

function moreButton(list, testid, onMore) {
  if (!list.hasMore) return null;
  return h(
    'div',
    { class: 'list-more' },
    h('button', { type: 'button', class: 'btn btn-small', disabled: list.loading, dataset: { testid }, onclick: onMore }, list.loading ? 'Loading…' : 'Load more'),
  );
}

const ACTIVITY_TEXT = {
  mention: (it, title) => [`${it.actor} mentioned you in `, h('strong', {}, title(it.conv))],
  reply: (it, title) => [`${it.actor} replied in a thread in `, h('strong', {}, title(it.conv))],
  reaction: (it, title) => [`${it.actor} reacted `, h('span', { class: 'activity-emoji' }, it.reaction || ''), ' to your message in ', h('strong', {}, title(it.conv))],
  // @channel / @everyone: every member of the channel.
  broadcast: (it, title) => [`${it.actor} notified everyone in `, h('strong', {}, title(it.conv))],
  // @here: every member for now (presence is not tracked yet).
  here: (it, title) => [`${it.actor} notified everyone here in `, h('strong', {}, title(it.conv))],
  // One of your notification keywords (Notification settings).
  keyword: (it, title) => [`${it.actor} used one of your keywords in `, h('strong', {}, title(it.conv))],
};
const ACTIVITY_ICON = { mention: 'at', reply: 'thread', reaction: 'smile', broadcast: 'megaphone', here: 'megaphone', keyword: 'search' };
/** Short tag shown on broadcast and keyword items, so they stand apart from direct mentions. */
const ACTIVITY_TAG = { broadcast: '@channel', here: '@here', keyword: 'Keyword' };

// `title(label)` names a conversation (group DMs by their label, never `#gdm-…`).
export function renderActivity(container, list, { now, onJump, onMore, title = convDisplay }) {
  const ul = h('ul', { class: 'view-list', dataset: { testid: 'activity-list' } });
  for (const it of list.items) {
    const text = (ACTIVITY_TEXT[it.kind] || ACTIVITY_TEXT.mention)(it, title);
    ul.appendChild(
      h(
        'li',
        {},
        h(
          'button',
          {
            type: 'button',
            class: it.read ? 'view-item activity-item' : 'view-item activity-item unread',
            dataset: { testid: 'activity-item', kind: it.kind, msgid: it.msgid, conv: it.conv, read: String(Boolean(it.read)) },
            onclick: () => onJump(it),
          },
          h('span', { class: 'view-item-icon' }, icon(ACTIVITY_ICON[it.kind] || 'bell', { size: 18 })),
          h(
            'span',
            { class: 'view-item-main' },
            h(
              'span',
              { class: 'view-item-title' },
              text,
              ACTIVITY_TAG[it.kind]
                ? h('span', { class: 'activity-tag', dataset: { testid: 'activity-tag' } }, ACTIVITY_TAG[it.kind])
                : null,
            ),
            h('span', { class: 'view-item-text', dataset: { testid: 'activity-text' } }, flattenText(it.text || '')),
          ),
          when(it.ts, now),
        ),
      ),
    );
  }
  container.replaceChildren(
    status(list, { empty: 'Nothing new. Mentions, @channel and @here, keywords, thread replies, and reactions show up here.', testid: 'activity' }) || '',
    ul,
    moreButton(list, 'activity-more', onMore) || '',
  );
}

/**
 * The Reminders section of the Later view (core/reminders.js store), or null
 * when the sidecar has no reminders. Due first, then pending, then done.
 */
export function renderReminders(rem, { now, title = convDisplay, onNew, onOpen, onComplete, onReschedule, onDelete }) {
  if (!rem || rem.available === false) return null;
  const items = rem.items || [];
  const head = h(
    'div',
    { class: 'later-section-head' },
    h('h3', { class: 'later-section-title' }, 'Reminders'),
    rem.dueCount ? h('span', { class: 'badge reminders-due', dataset: { testid: 'reminders-due-count' } }, String(rem.dueCount)) : null,
    smallButton('reminder-new', 'New reminder', () => onNew()),
  );
  let body;
  if (!items.length) {
    if (rem.error) body = h('p', { class: 'list-status error', role: 'alert', dataset: { testid: 'reminders-error' } }, rem.error);
    else if (!rem.loaded) body = h('p', { class: 'list-status muted', dataset: { testid: 'reminders-loading' } }, 'Loading…');
    else body = h('p', { class: 'list-status muted', dataset: { testid: 'reminders-empty' } }, 'No reminders. Use "Remind me about this" on a message, or /remind.');
  } else {
    body = h('ul', { class: 'view-list', dataset: { testid: 'reminders-list' } });
    for (const it of items) {
      const about = it.message ? h('span', { class: 'view-item-title' }, h('strong', {}, it.message.from || 'someone'), ` in ${title(it.conv)}`) : null;
      const actions = [];
      if (it.conv && it.msgid) actions.push(smallButton('reminder-open', 'View', () => onOpen(it)));
      if (it.state !== 'done') actions.push(smallButton('reminder-complete', 'Done', () => onComplete(it), { title: 'Mark as done' }));
      actions.push(smallButton('reminder-reschedule', it.state === 'done' ? 'Remind again' : 'Reschedule', () => onReschedule(it)));
      actions.push(
        h(
          'button',
          { type: 'button', class: 'icon-btn', title: 'Delete reminder', 'aria-label': 'Delete reminder', dataset: { testid: 'reminder-delete' }, onclick: () => onDelete(it) },
          icon('trash', { size: 16 }),
        ),
      );
      body.appendChild(
        h(
          'li',
          { class: `view-item reminder-item state-${it.state}`, dataset: { testid: 'reminder-item', id: String(it.id), state: it.state, msgid: it.msgid || '' } },
          h('span', { class: 'view-item-icon' }, icon('clock', { size: 18 })),
          h(
            'span',
            { class: 'view-item-main' },
            about,
            h('span', { class: 'view-item-text', dataset: { testid: 'reminder-text' } }, reminderLabel(it.text || !it.message ? it : { ...it, message: { ...it.message, from: '' } })),
            h('span', { class: 'scheduled-when muted', dataset: { testid: 'reminder-when' } }, reminderWhen(it, now)),
          ),
          h('span', { class: 'scheduled-actions' }, actions),
        ),
      );
    }
  }
  return h('section', { class: 'later-section reminders-section', dataset: { testid: 'reminders-section' } }, head, body);
}

/**
 * In-app notices for reminders that came due: the text, View, Done, and
 * dismiss. `text(it)` is core/reminders.js noticeText.
 */
export function renderReminderNotices(box, notices, { text, onOpen, onDone, onDismiss }) {
  box.replaceChildren(
    ...notices.map((it) =>
      h(
        'div',
        { class: 'reminder-notice', role: 'status', dataset: { testid: 'reminder-notice', id: String(it.id) } },
        h('span', { class: 'reminder-notice-icon', 'aria-hidden': 'true' }, icon('clock', { size: 16 })),
        h('span', { class: 'reminder-notice-text', dataset: { testid: 'reminder-notice-text' } }, text(it)),
        smallButton('reminder-notice-open', 'View', () => onOpen(it)),
        smallButton('reminder-notice-done', 'Done', () => onDone(it), { title: 'Mark as done' }),
        h(
          'button',
          { type: 'button', class: 'icon-btn', title: 'Dismiss', 'aria-label': 'Dismiss', dataset: { testid: 'reminder-notice-dismiss' }, onclick: () => onDismiss(it) },
          icon('close', { size: 14 }),
        ),
      ),
    ),
  );
  box.hidden = notices.length === 0;
}

/**
 * The Later view: saved messages, after the Reminders section when
 * `reminders` (renderReminders' node) is given.
 */
export function renderSaves(container, list, { now, onJump, onDone, onRemove, onMore, title = convDisplay, reminders = null }) {
  const ul = h('ul', { class: 'view-list', dataset: { testid: 'saves-list' } });
  for (const it of list.items) {
    const m = it.message || {};
    ul.appendChild(
      h(
        'li',
        { class: it.done ? 'view-item save-item done' : 'view-item save-item', dataset: { testid: 'save-item', msgid: m.msgid || '', done: String(Boolean(it.done)) } },
        h(
          'label',
          { class: 'save-check', title: it.done ? 'Mark as not done' : 'Mark as done' },
          h('input', {
            type: 'checkbox',
            checked: Boolean(it.done),
            'aria-label': 'Done',
            dataset: { testid: 'save-done' },
            onchange: (e) => onDone(it, e.currentTarget.checked),
          }),
        ),
        h(
          'span',
          { class: 'view-item-main' },
          h('span', { class: 'view-item-title' }, h('strong', {}, author(m)), ` in ${title(it.conv)}`),
          h('span', { class: 'view-item-text', dataset: { testid: 'save-text' } }, preview(m)),
        ),
        when(m.ts || it.ts, now),
        h('button', { type: 'button', class: 'btn btn-small', dataset: { testid: 'save-jump' }, onclick: () => onJump(it) }, 'View'),
        h(
          'button',
          { type: 'button', class: 'icon-btn', title: 'Remove from Later', 'aria-label': 'Remove from Later', dataset: { testid: 'save-remove' }, onclick: () => onRemove(it) },
          icon('trash', { size: 16 }),
        ),
      ),
    );
  }
  container.replaceChildren(
    reminders || '',
    reminders ? h('h3', { class: 'later-section-title later-saved-title' }, 'Saved') : '',
    status(list, { empty: 'Nothing saved. Use "Save for later" on a message.', testid: 'saves' }) || '',
    ul,
    moreButton(list, 'saves-more', onMore) || '',
  );
}

// ---------------------------------------------------------------- drafts & sent

/** Sub-tabs of the Drafts & sent view, in order. */
export const DRAFTS_TABS = Object.freeze([
  Object.freeze({ id: 'drafts', label: 'Drafts' }),
  Object.freeze({ id: 'scheduled', label: 'Scheduled' }),
  Object.freeze({ id: 'sent', label: 'Sent' }),
]);

const DRAFT_PREVIEW = 200;

/** The sidebar's "has a draft" pencil, or null. */
/**
 * The sidebar unread badge for `c` ({unread, mentions}) given its
 * core/notify-prefs.js sidebarFlags(): the mention count, the unread count,
 * or nothing (read, or muted with nothing breaking through).
 */
export function unreadBadge(c, flags) {
  if (flags.badge === 'mention') {
    return h('span', { class: 'count-badge mention', dataset: { testid: 'unread-mentions' }, title: `${c.mentions} mention${c.mentions === 1 ? '' : 's'}` }, String(c.mentions));
  }
  if (flags.badge === 'count') {
    return h('span', { class: 'count-badge', dataset: { testid: 'unread-count' }, title: `${c.unread} unread` }, String(c.unread));
  }
  return null;
}

/** The bell-off glyph of a muted sidebar item, or null. */
export function mutedGlyph(flags) {
  if (!flags?.dim) return null;
  return h('span', { class: 'muted-glyph', title: 'Muted', 'aria-label': 'Muted', role: 'img', dataset: { testid: 'muted-glyph' } }, icon('bellOff', { size: 12 }));
}

export function draftPencil(on) {
  if (!on) return null;
  return h('span', { class: 'draft-pencil', title: 'Draft', 'aria-label': 'Draft', role: 'img', dataset: { testid: 'draft-pencil' } }, icon('edit', { size: 14 }));
}

function draftPreview(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > DRAFT_PREVIEW ? `${t.slice(0, DRAFT_PREVIEW - 1)}…` : t;
}

function renderDraftItems(drafts, { now, title, onOpen, onDelete }) {
  if (!drafts.length) {
    return h('p', { class: 'list-status muted', dataset: { testid: 'drafts-empty' } }, 'No drafts. Anything you leave unsent in a composer is kept here.');
  }
  const ul = h('ul', { class: 'view-list', dataset: { testid: 'drafts-list' } });
  for (const d of drafts) {
    ul.appendChild(
      h(
        'li',
        { class: 'view-item draft-item', dataset: { testid: 'draft-item', conv: d.conv, replyTo: d.replyTo || '' } },
        h(
          'button',
          { type: 'button', class: 'view-item-main draft-open', dataset: { testid: 'draft-open' }, onclick: () => onOpen(d) },
          h('span', { class: 'view-item-title' }, 'To ', h('strong', {}, title(d.conv)), d.replyTo ? ' (thread reply)' : ''),
          h('span', { class: 'view-item-text', dataset: { testid: 'draft-text' } }, draftPreview(d.text)),
        ),
        when(d.ts, now),
        h(
          'button',
          { type: 'button', class: 'icon-btn', title: 'Delete draft', 'aria-label': 'Delete draft', dataset: { testid: 'draft-delete' }, onclick: () => onDelete(d) },
          icon('trash', { size: 16 }),
        ),
      ),
    );
  }
  return ul;
}

function renderSentItems(sent, { now, title, onJump, onMore }) {
  const ul = h('ul', { class: 'view-list', dataset: { testid: 'sent-list' } });
  for (const it of sent.items) {
    const m = it.message || {};
    ul.appendChild(
      h(
        'li',
        {},
        h(
          'button',
          { type: 'button', class: 'view-item sent-item', dataset: { testid: 'sent-item', msgid: m.msgid || '', conv: it.conv }, onclick: () => onJump(it) },
          h(
            'span',
            { class: 'view-item-main' },
            h('span', { class: 'view-item-title' }, 'To ', h('strong', {}, title(it.conv)), m.reply_to ? ' (thread reply)' : ''),
            h('span', { class: 'view-item-text', dataset: { testid: 'sent-text' } }, preview(m)),
          ),
          when(m.ts, now),
        ),
      ),
    );
  }
  const frag = document.createDocumentFragment();
  for (const n of [status(sent, { empty: 'Nothing sent yet.', testid: 'sent' }), ul, moreButton(sent, 'sent-more', onMore)]) {
    if (n) frag.appendChild(n);
  }
  return frag;
}

const SCHEDULED_STATUS = {
  pending: 'Scheduled',
  sent: 'Sent',
  failed: 'Not sent',
  canceled: 'Canceled',
};

function scheduledWhen(it, now) {
  if (it.status === 'pending') {
    if (it.sending) return 'Sending now…';
    return it.sendAt !== null ? `Sends ${describeSendAt(it.sendAt, now)}` : 'Scheduled';
  }
  if (it.status === 'sent') {
    const at = it.sentAt ?? it.sendAt;
    return at !== null ? `Sent ${describeSendAt(at, now)}` : 'Sent';
  }
  if (it.status === 'failed') return 'Not sent';
  return 'Canceled';
}

function smallButton(testid, label, onclick, { danger = false, title = null } = {}) {
  return h(
    'button',
    { type: 'button', class: danger ? 'btn btn-small btn-danger' : 'btn btn-small', title: title || label, dataset: { testid }, onclick },
    label,
  );
}

/**
 * The Scheduled tab. `sched` is the core/scheduled.js store (or a plain
 * {available, loaded, loading, error, items}). Pending rows can be edited,
 * sent now, or canceled; failed rows rescheduled, sent now, or removed;
 * sent and canceled rows removed.
 */
export function renderScheduledItems(sched, { now, title = convDisplay, onEdit, onSendNow, onCancel, onRemove }) {
  // No store (no sidecar): the plain empty state.
  const s = sched || { available: null, loaded: true, loading: false, error: null, items: [] };
  if (s.available === false) {
    return h(
      'div',
      { class: 'list-status muted', dataset: { testid: 'scheduled-off' } },
      h('p', {}, 'Scheduled send is not set up on this server.'),
    );
  }
  const items = s.items || [];
  if (!items.length) {
    if (s.error) return h('p', { class: 'list-status error', role: 'alert', dataset: { testid: 'scheduled-error' } }, s.error);
    if (!s.loaded) return h('p', { class: 'list-status muted', dataset: { testid: 'scheduled-loading' } }, 'Loading…');
    return h(
      'div',
      { class: 'list-status muted', dataset: { testid: 'scheduled-empty' } },
      h('p', {}, 'No scheduled messages.'),
      h('p', {}, 'Use the clock beside Send to schedule a message for later.'),
    );
  }
  const ul = h('ul', { class: 'view-list', dataset: { testid: 'scheduled-list' } });
  for (const it of items) {
    const actions = [];
    if (it.status === 'pending' && !it.sending) {
      actions.push(
        smallButton('scheduled-edit', 'Edit', () => onEdit(it), { title: 'Edit text or time' }),
        smallButton('scheduled-send-now', 'Send now', () => onSendNow(it)),
        smallButton('scheduled-cancel', 'Cancel', () => onCancel(it), { title: 'Cancel this message' }),
      );
    } else if (it.status === 'failed') {
      actions.push(
        smallButton('scheduled-edit', 'Reschedule', () => onEdit(it)),
        smallButton('scheduled-send-now', 'Send now', () => onSendNow(it)),
        smallButton('scheduled-remove', 'Remove', () => onRemove(it)),
      );
    } else if (it.status === 'sent' || it.status === 'canceled') {
      actions.push(smallButton('scheduled-remove', 'Remove', () => onRemove(it)));
    }
    ul.appendChild(
      h(
        'li',
        {
          class: `view-item scheduled-item status-${it.status}`,
          dataset: { testid: 'scheduled-item', id: String(it.id), status: it.status, conv: it.conv },
        },
        h('span', { class: 'view-item-icon', title: SCHEDULED_STATUS[it.status] || '' }, icon('clock', { size: 18 })),
        h(
          'span',
          { class: 'view-item-main' },
          h('span', { class: 'view-item-title' }, 'To ', h('strong', {}, title(it.conv)), it.replyTo ? ' (thread reply)' : ''),
          h('span', { class: 'view-item-text', dataset: { testid: 'scheduled-text' } }, draftPreview(it.text)),
          h('span', { class: 'scheduled-when muted', dataset: { testid: 'scheduled-when' } }, scheduledWhen(it, now)),
          it.status === 'failed' && it.error
            ? h('span', { class: 'scheduled-error error', role: 'note', dataset: { testid: 'scheduled-reason' } }, it.error)
            : null,
        ),
        h('span', { class: 'scheduled-actions' }, actions),
      ),
    );
  }
  const frag = document.createDocumentFragment();
  if (s.error) frag.appendChild(h('p', { class: 'list-status error', role: 'alert', dataset: { testid: 'scheduled-error' } }, s.error));
  frag.appendChild(ul);
  return frag;
}

/**
 * The Drafts & sent view. `tab` is 'drafts' | 'scheduled' | 'sent';
 * `drafts` come from features.draftList(), `sent` is state.side.sent,
 * `scheduled` is the core/scheduled.js store.
 */
export function renderDraftsSent(
  container,
  { tab = 'drafts', drafts = [], sent, scheduled = null },
  { now, title = convDisplay, onTab, onOpen, onDelete, onJump, onMore, onScheduledEdit, onScheduledSendNow, onScheduledCancel, onScheduledRemove },
) {
  const current = DRAFTS_TABS.some((t) => t.id === tab) ? tab : 'drafts';
  const pending = scheduled && scheduled.available !== false ? (scheduled.items || []).filter((it) => it.status === 'pending').length : 0;
  const label = (t) => {
    if (t.id === 'drafts' && drafts.length) return `${t.label} (${drafts.length})`;
    if (t.id === 'scheduled' && pending) return `${t.label} (${pending})`;
    return t.label;
  };
  const tabs = h(
    'nav',
    { class: 'conv-tabs drafts-tabs', 'aria-label': 'Drafts and sent', dataset: { testid: 'drafts-tabs' } },
    DRAFTS_TABS.map((t) =>
      h(
        'button',
        {
          type: 'button',
          class: t.id === current ? 'conv-tab active' : 'conv-tab',
          'aria-pressed': String(t.id === current),
          dataset: { testid: `drafts-tab-${t.id}`, tab: t.id },
          onclick: () => onTab(t.id),
        },
        label(t),
      ),
    ),
  );
  let body;
  if (current === 'drafts') body = renderDraftItems(drafts, { now, title, onOpen, onDelete });
  else if (current === 'scheduled') {
    body = renderScheduledItems(scheduled, {
      now,
      title,
      onEdit: onScheduledEdit || (() => {}),
      onSendNow: onScheduledSendNow || (() => {}),
      onCancel: onScheduledCancel || (() => {}),
      onRemove: onScheduledRemove || (() => {}),
    });
  } else body = renderSentItems(sent, { now, title, onJump, onMore });
  container.replaceChildren(tabs, h('div', { class: 'drafts-body', dataset: { testid: `drafts-pane-${current}` } }, body));
}

/** Text with matched terms wrapped in <mark> (text nodes only). */
export function highlighted(text, terms) {
  const span = h('span', { class: 'view-item-text', dataset: { testid: 'search-result-text' } });
  for (const seg of highlightSegments(text, terms)) {
    span.appendChild(seg.match ? h('mark', { dataset: { testid: 'search-match' } }, seg.text) : document.createTextNode(seg.text));
  }
  return span;
}

export function renderSearch(container, search, { now, terms, onJump, onMore, title = convDisplay, note = null }) {
  const ul = h('ul', { class: 'view-list', dataset: { testid: 'search-results' } });
  for (const r of search.results) {
    const m = r.message || {};
    ul.appendChild(
      h(
        'li',
        {},
        h(
          'button',
          {
            type: 'button',
            class: 'view-item search-result',
            dataset: { testid: 'search-result', msgid: m.msgid || '', conv: r.conv },
            onclick: () => onJump(r),
          },
          h(
            'span',
            { class: 'view-item-main' },
            h(
              'span',
              { class: 'view-item-title' },
              h('strong', { dataset: { testid: 'search-result-author' } }, author(m)),
              ' in ',
              h('span', { dataset: { testid: 'search-result-conv' } }, title(r.conv)),
              m.reply_to ? h('span', { class: 'muted' }, ' (thread reply)') : null,
            ),
            highlighted(preview(m), terms),
          ),
          when(m.ts, now),
        ),
      ),
    );
  }
  let head = null;
  if (search.error) head = h('p', { class: 'list-status error', role: 'alert', dataset: { testid: 'search-error' } }, search.error);
  else if (search.loading && !search.results.length) head = h('p', { class: 'list-status muted', dataset: { testid: 'search-loading' } }, 'Searching…');
  else if (search.query && !search.results.length) head = h('p', { class: 'list-status muted', dataset: { testid: 'search-empty' } }, `No results for “${search.query}”.`);
  else if (search.query) {
    head = h('p', { class: 'list-status muted', dataset: { testid: 'search-count' } }, `${search.results.length}${search.hasMore ? '+' : ''} result${search.results.length === 1 ? '' : 's'} for “${search.query}”`);
  }
  // `note`: a standing remark, e.g. that encrypted messages are not searched.
  const noteEl = note && search.query ? h('p', { class: 'list-status muted search-note', dataset: { testid: 'search-note' } }, note) : null;
  container.replaceChildren(head || '', noteEl || '', ul, moreButton({ hasMore: search.hasMore, loading: search.loading }, 'search-more', onMore) || '');
}

export function renderFiles(container, list, { now, selfAccount, onDownload, onDelete }) {
  const me = selfAccount ? casefold(selfAccount) : null;
  const ul = h('ul', { class: 'view-list', dataset: { testid: 'files-list' } });
  for (const f of list.items) {
    const mine = me !== null && casefold(f.uploader || '') === me;
    ul.appendChild(
      h(
        'li',
        { class: 'view-item file-row', dataset: { testid: 'file-row', fileId: f.id, mime: f.mime } },
        h('span', { class: 'view-item-icon' }, icon('file', { size: 20 })),
        h(
          'span',
          { class: 'view-item-main' },
          h('span', { class: 'view-item-title', dataset: { testid: 'file-row-name' } }, f.name),
          h('span', { class: 'view-item-text muted' }, `${f.uploader} · ${formatSize(f.size)}`),
        ),
        when(f.ts, now),
        h(
          'button',
          { type: 'button', class: 'icon-btn', title: `Download ${f.name}`, 'aria-label': `Download ${f.name}`, dataset: { testid: 'file-row-download' }, onclick: () => onDownload(f) },
          icon('download', { size: 16 }),
        ),
        mine && onDelete
          ? h(
              'button',
              { type: 'button', class: 'icon-btn', title: `Delete ${f.name}`, 'aria-label': `Delete ${f.name}`, dataset: { testid: 'file-row-delete' }, onclick: () => onDelete(f) },
              icon('trash', { size: 16 }),
            )
          : null,
      ),
    );
  }
  container.replaceChildren(status(list, { empty: 'No files have been shared here yet.', testid: 'files' }) || '', ul);
}

export function renderPins(container, list, { now, onJump, onUnpin }) {
  const ul = h('ul', { class: 'view-list', dataset: { testid: 'pins-list' } });
  for (const p of list.items) {
    const m = p.message || {};
    ul.appendChild(
      h(
        'li',
        { class: 'view-item pin-row', dataset: { testid: 'pin-row', msgid: m.msgid || '' } },
        h('span', { class: 'view-item-icon' }, icon('pin', { size: 18 })),
        h(
          'button',
          { type: 'button', class: 'view-item-main linkish', dataset: { testid: 'pin-jump' }, onclick: () => onJump(p) },
          h('span', { class: 'view-item-title' }, h('strong', {}, author(m)), p.pinned_by ? h('span', { class: 'muted' }, ` · pinned by ${p.pinned_by}`) : null),
          h('span', { class: 'view-item-text', dataset: { testid: 'pin-text' } }, preview(m)),
        ),
        when(m.ts, now),
        // No Unpin in an archived channel (the sidecar refuses it).
        onUnpin
          ? h(
              'button',
              { type: 'button', class: 'icon-btn', title: 'Unpin', 'aria-label': 'Unpin', dataset: { testid: 'pin-remove' }, onclick: () => onUnpin(p) },
              icon('close', { size: 16 }),
            )
          : null,
      ),
    );
  }
  container.replaceChildren(status(list, { empty: 'Nothing is pinned here yet.', testid: 'pins' }) || '', ul);
}

// ---------------------------------------------------------------- Unreads and Threads (core/triage.js)

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

/** "#lab", "bob" (a DM), or a group DM's label; never `#gdm-…`. */
function convHeading(label, title) {
  const kind = label.startsWith('@') ? 'dm' : label.toLowerCase().startsWith('#gdm-') ? 'group' : 'channel';
  const hint = kind === 'dm' ? 'Direct message' : kind === 'group' ? 'Group message' : null;
  return h(
    'span',
    { class: 'triage-conv', dataset: { kind } },
    h('strong', { class: 'triage-conv-name', dataset: { testid: 'triage-conv-name' } }, title(label)),
    hint ? h('span', { class: 'muted triage-conv-kind' }, ` · ${hint}`) : null,
  );
}

function countsText(g) {
  const parts = [];
  if (g.unread) parts.push(plural(g.unread, 'new message'));
  if (g.mentions) parts.push(plural(g.mentions, 'mention'));
  return parts.join(' · ');
}

/** One Unreads group: heading, actions, and its messages (drawn by `renderMsgs`). */
function unreadsGroup(g, { title, collapsed = false, collapsible = true, renderMsgs, onMarkRead, onToggle, onJump, extra = null }) {
  const body = h('div', { class: 'triage-messages', dataset: { testid: 'unreads-messages' }, hidden: collapsed });
  if (!collapsed) {
    if (g.messages.length) renderMsgs(body, g.messages, g.conv);
    else body.appendChild(h('p', { class: 'list-status muted' }, 'Open the conversation to read these messages.'));
    if (g.hasMore) body.appendChild(h('p', { class: 'list-status muted triage-older' }, 'Older unread messages are in the conversation.'));
  }
  return h(
    'li',
    { class: collapsed ? 'triage-group collapsed' : 'triage-group', dataset: { testid: 'unreads-group', conv: g.conv, collapsed: String(collapsed) } },
    h(
      'div',
      { class: 'triage-head' },
      collapsible
        ? h(
            'button',
            {
              type: 'button',
              class: 'icon-btn triage-collapse',
              'aria-expanded': String(!collapsed),
              'aria-label': collapsed ? `Expand ${title(g.conv)}` : `Collapse ${title(g.conv)}`,
              title: collapsed ? 'Expand' : 'Collapse',
              dataset: { testid: 'unreads-collapse' },
              onclick: () => onToggle(g),
            },
            icon(collapsed ? 'chevronRight' : 'chevronDown', { size: 14 }),
          )
        : null,
      h('span', { class: 'triage-title' }, convHeading(g.conv, title), h('span', { class: 'muted triage-counts', dataset: { testid: 'unreads-counts' } }, countsText(g))),
      h(
        'span',
        { class: 'triage-actions' },
        h('button', { type: 'button', class: 'btn btn-small', dataset: { testid: 'unreads-jump' }, onclick: () => onJump(g) }, 'Open'),
        h('button', { type: 'button', class: 'btn btn-small btn-primary', dataset: { testid: 'unreads-mark-read' }, onclick: () => onMarkRead(g) }, 'Mark as read'),
        extra,
      ),
    ),
    body,
  );
}

/**
 * The Unreads view. `u` is the triage store's `unreads`, `groups` what to
 * show (mutes applied). With `catchup` (narrow screens, core/triage.js
 * catchupView()) one conversation shows at a time.
 */
export function renderUnreads(
  container,
  { u, groups, totals, catchup = null, isCollapsed = () => false },
  { title = convDisplay, renderMsgs, onMarkRead, onToggle, onJump, onMarkAll, onNext, onRestart },
) {
  const view = h('div', { class: 'triage-view unreads-view', dataset: { testid: 'unreads-view', mode: catchup ? 'catchup' : 'list' } });
  const head = h(
    'div',
    { class: 'triage-bar' },
    h(
      'span',
      { class: 'muted triage-summary', dataset: { testid: 'unreads-summary' } },
      groups.length ? `${plural(totals.unread, 'new message')} in ${plural(groups.length, 'conversation')}` : '',
    ),
    groups.length
      ? h('button', { type: 'button', class: 'btn btn-small', dataset: { testid: 'unreads-mark-all' }, onclick: onMarkAll }, 'Mark all read')
      : null,
  );
  view.appendChild(head);
  if (u.fallback && groups.length) {
    view.appendChild(h('p', { class: 'list-status muted', dataset: { testid: 'unreads-fallback' } }, 'Message previews need a newer history service.'));
  }
  const status = u.error
    ? h('p', { class: 'list-status error', role: 'alert', dataset: { testid: 'unreads-error' } }, u.error)
    : u.loading && !groups.length && !u.loaded
      ? h('p', { class: 'list-status muted', dataset: { testid: 'unreads-loading' } }, 'Loading…')
      : null;
  if (status) view.appendChild(status);
  const caughtUp = () =>
    h('div', { class: 'triage-empty', dataset: { testid: 'unreads-empty' } }, icon('check', { size: 28 }), h('p', {}, "You're all caught up"));
  if (u.loaded && !groups.length && !u.error) {
    view.appendChild(caughtUp());
  } else if (catchup && groups.length) {
    if (catchup.finished) {
      view.appendChild(
        h(
          'div',
          { class: 'triage-empty', dataset: { testid: 'catchup-done' } },
          h('p', {}, `That's everything. You kept ${plural(catchup.kept, 'conversation')} unread.`),
          h('button', { type: 'button', class: 'btn btn-small', dataset: { testid: 'catchup-restart' }, onclick: onRestart }, 'Start over'),
        ),
      );
    } else {
      view.appendChild(h('p', { class: 'catchup-progress', dataset: { testid: 'catchup-progress', n: String(catchup.n), m: String(catchup.m) } }, `${catchup.n} of ${catchup.m}`));
      const ul = h('ul', { class: 'view-list triage-list', dataset: { testid: 'unreads-list' } });
      ul.appendChild(
        unreadsGroup(catchup.current, {
          title,
          collapsible: false,
          renderMsgs,
          onMarkRead,
          onToggle,
          onJump,
          extra: h('button', { type: 'button', class: 'btn btn-small', dataset: { testid: 'catchup-next' }, onclick: () => onNext(catchup.current) }, 'Keep unread'),
        }),
      );
      view.appendChild(ul);
    }
  } else if (groups.length) {
    const ul = h('ul', { class: 'view-list triage-list', dataset: { testid: 'unreads-list' } });
    for (const g of groups) {
      ul.appendChild(unreadsGroup(g, { title, collapsed: isCollapsed(g.key), renderMsgs, onMarkRead, onToggle, onJump }));
    }
    view.appendChild(ul);
  }
  container.replaceChildren(view);
}

/**
 * The Threads view. `t` is the triage store's `threads`. `replyBox(item)`
 * returns the (cached) inline reply form, so typed text and focus survive
 * re-renders.
 */
export function renderThreads(container, t, { title = convDisplay, isUnread, renderMsgs, replyBox, onOpen, onMore, onFollow = null }) {
  const view = h('div', { class: 'triage-view threads-view', dataset: { testid: 'threads-view' } });
  if (t.unavailable) {
    view.appendChild(h('p', { class: 'list-status muted', dataset: { testid: 'threads-unavailable' } }, 'Threads need a newer version of the history service.'));
  } else if (t.error) {
    view.appendChild(h('p', { class: 'list-status error', role: 'alert', dataset: { testid: 'threads-error' } }, t.error));
  } else if (t.loading && !t.items.length) {
    view.appendChild(h('p', { class: 'list-status muted', dataset: { testid: 'threads-loading' } }, 'Loading…'));
  } else if (t.loaded && !t.items.length) {
    view.appendChild(
      h('div', { class: 'triage-empty', dataset: { testid: 'threads-empty' } }, icon('thread', { size: 28 }), h('p', {}, 'No threads yet. Threads you start or reply to show up here.')),
    );
  }
  const ul = h('ul', { class: 'view-list triage-list', dataset: { testid: 'threads-list' } });
  for (const it of t.items) {
    const unread = isUnread(it);
    const msgs = h('div', { class: 'triage-messages' });
    const earlier = it.replyCount - it.replies.length;
    renderMsgs(msgs, [it.root, ...it.replies], it.conv);
    if (earlier > 0) {
      const rootEl = msgs.querySelector('[data-testid="message"]');
      const more = h(
        'button',
        { type: 'button', class: 'thread-link threads-earlier', dataset: { testid: 'threads-earlier', count: String(earlier) }, onclick: () => onOpen(it) },
        `${plural(earlier, 'earlier reply', 'earlier replies')}`,
      );
      if (rootEl) rootEl.after(more);
      else msgs.appendChild(more);
    }
    ul.appendChild(
      h(
        'li',
        { class: unread ? 'triage-group thread-item unread' : 'triage-group thread-item', dataset: { testid: 'threads-item', root: it.rootId, conv: it.conv, unread: String(unread) } },
        h(
          'div',
          { class: 'triage-head' },
          h(
            'span',
            { class: 'triage-title' },
            unread ? h('span', { class: 'thread-dot', role: 'img', 'aria-label': 'New replies', title: 'New replies', dataset: { testid: 'threads-unread' } }) : null,
            convHeading(it.conv, title),
            h('span', { class: 'muted triage-counts', dataset: { testid: 'threads-count', count: String(it.replyCount) } }, plural(it.replyCount, 'reply', 'replies')),
          ),
          h(
            'span',
            { class: 'triage-actions' },
            onFollow
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-small btn-quiet',
                    'aria-pressed': String(it.following !== false),
                    dataset: { testid: 'threads-follow', following: String(it.following !== false) },
                    onclick: () => onFollow(it),
                  },
                  it.following !== false ? 'Unfollow' : 'Follow',
                )
              : null,
            h('button', { type: 'button', class: 'btn btn-small', dataset: { testid: 'threads-open' }, onclick: () => onOpen(it) }, 'Open thread'),
          ),
        ),
        msgs,
        replyBox(it),
      ),
    );
  }
  view.appendChild(ul);
  if (t.hasMore && !t.unavailable) {
    view.appendChild(
      h(
        'div',
        { class: 'list-more' },
        h('button', { type: 'button', class: 'btn btn-small', disabled: t.loading, dataset: { testid: 'threads-more' }, onclick: onMore }, t.loading ? 'Loading…' : 'Load more'),
      ),
    );
  }
  container.replaceChildren(view);
}
