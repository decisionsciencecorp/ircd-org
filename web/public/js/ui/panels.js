// Lists for the sidecar views: Activity, Later, search results, and the
// Files and Pins tabs. Text only via text nodes.

import { formatSize } from '../core/files.js';
import { dayLabel, formatFull, formatTime } from '../core/format.js';
import { casefold } from '../core/irc.js';
import { lineText, nickFromPrefix } from '../core/meta.js';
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
  return lineText(m.text).text;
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
};
const ACTIVITY_ICON = { mention: 'at', reply: 'thread', reaction: 'smile' };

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
            h('span', { class: 'view-item-title' }, text),
            h('span', { class: 'view-item-text', dataset: { testid: 'activity-text' } }, it.text || ''),
          ),
          when(it.ts, now),
        ),
      ),
    );
  }
  container.replaceChildren(
    status(list, { empty: 'Nothing new. Mentions, thread replies, and reactions show up here.', testid: 'activity' }) || '',
    ul,
    moreButton(list, 'activity-more', onMore) || '',
  );
}

export function renderSaves(container, list, { now, onJump, onDone, onRemove, onMore, title = convDisplay }) {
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
    status(list, { empty: 'Nothing saved. Use "Save for later" on a message.', testid: 'saves' }) || '',
    ul,
    moreButton(list, 'saves-more', onMore) || '',
  );
}

/** Text with matched terms wrapped in <mark> (text nodes only). */
export function highlighted(text, terms) {
  const span = h('span', { class: 'view-item-text', dataset: { testid: 'search-result-text' } });
  for (const seg of highlightSegments(text, terms)) {
    span.appendChild(seg.match ? h('mark', { dataset: { testid: 'search-match' } }, seg.text) : document.createTextNode(seg.text));
  }
  return span;
}

export function renderSearch(container, search, { now, terms, onJump, onMore, title = convDisplay }) {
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
  container.replaceChildren(head || '', ul, moreButton({ hasMore: search.hasMore, loading: search.loading }, 'search-more', onMore) || '');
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
        mine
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
        h(
          'button',
          { type: 'button', class: 'icon-btn', title: 'Unpin', 'aria-label': 'Unpin', dataset: { testid: 'pin-remove' }, onclick: () => onUnpin(p) },
          icon('close', { size: 16 }),
        ),
      ),
    );
  }
  container.replaceChildren(status(list, { empty: 'Nothing is pinned here yet.', testid: 'pins' }) || '', ul);
}
